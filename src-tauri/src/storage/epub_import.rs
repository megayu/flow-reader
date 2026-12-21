use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{BufReader, BufWriter, Cursor, Read, Seek, Write},
    path::{Path, PathBuf},
};

use regex::Regex;
use serde_json::Value;
use sha1::Sha1;
use sha2::{Digest, Sha256};
use zip::ZipArchive;

use super::*;

pub(super) mod access;
mod metadata_cover;
mod normalize;
mod pipeline;
mod publication_date;

use metadata_cover::*;
use normalize::*;

#[cfg(test)]
pub(super) use access::read_bounded_bytes;
pub(super) use access::{
    EPUB_MAX_SEARCH_TEXT_BYTES, find_unpacked_opf_path, inspect_epub_access, read_epub_xml_file, unpack_epub,
    validate_epub_archive_limits,
};
pub(super) use metadata_cover::clean_xml_text;
#[cfg(test)]
pub(super) use metadata_cover::{normalize_epub_creator, normalize_non_square_pixel_png};
#[cfg(test)]
pub(super) use normalize::relative_zip_path;
pub(super) use normalize::{deobfuscate_unpacked_idpf_fonts, normalize_unpacked_epub_structure};
#[cfg(test)]
pub(super) use pipeline::open_external_epub_path_impl;
pub(super) use pipeline::{
    commit_prepared_epub_import, materialize_epub_package, materialize_with_splits,
    open_external_epub_path_unflushed_impl, prepare_epub_import,
};

pub(super) use publication_date::normalize_publication_date;

const EPUB_SECTION_SPLIT_MIN_BYTES: u64 = 512 * 1024;
const EPUB_SECTION_SPLIT_MIN_NAV_POINTS: usize = 2;
const EPUB_MISSING_SPINE_MIN_NAV_TARGETS: usize = 2;
const EPUB_MISSING_SPINE_MAX_SMALL_READABLE_SPINE: usize = 2;
struct ParsedEpubInfo {
    archive_fingerprint: String,
    metadata: Value,
    cover: Option<ParsedEpubCover>,
    generated_cover: bool,
}

struct ParsedEpubCover {
    input: CoverInput,
    archive_path: Option<String>,
}

#[derive(Debug, Clone)]
struct OpfManifestItem {
    id: String,
    href: String,
    media_type: String,
    properties: String,
}

#[derive(Debug, Clone)]
struct OpfSpineItem {
    id: Option<String>,
    idref: String,
    linear: Option<String>,
}

#[derive(Debug, Clone)]
struct NavigationReference {
    path: String,
    fragment: String,
}

#[derive(Debug, Clone)]
struct SplitSection {
    original_id: String,
    original_abs_path: String,
    link_targets: Vec<(String, String)>,
    split_items: Vec<SplitItem>,
}

#[derive(Debug, Clone)]
struct SplitItem {
    start: Vec<usize>,
    id: String,
    href: String,
    abs_path: String,
    content: String,
}

#[derive(Debug, Clone)]
struct OpenElement {
    children: usize,
    name: String,
    open_tag: String,
    start: usize,
}

#[derive(Debug, Clone)]
struct AnchorSplitPoint {
    path: Vec<usize>,
    anchor_position: usize,
    split_start_position: usize,
    open_ancestors: Vec<OpenElement>,
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    #[test]
    fn split_preserves_containers_with_direct_text_positions() {
        let root = split_test_root("direct-text");
        write_split_fixture(&root, 3);
        let path = root.join("OEBPS/Text/part0000.xhtml");
        let html = fs::read_to_string(&path).unwrap().replace(
            r#"<h1 id="nav_point_1">Section 1</h1>"#,
            r#"<section>Plain text<div id="nav_point_1">Section 1</div></section>"#,
        );
        fs::write(&path, &html).unwrap();
        let mut splits = Vec::new();
        let protect = |parent: Vec<usize>| Some(HashMap::from([(0, vec![(parent.clone(), parent)])]));
        normalize_with_splits(&root, &mut splits, protect(vec![])).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), html);
        normalize_with_splits(&root, &mut splits, protect(vec![4])).unwrap();
        assert_eq!(splits[0]["starts"], serde_json::json!([[], [6]]));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn normalize_prefers_epub3_toc_and_preserves_navigation_targets() {
        for with_ncx in [false, true] {
            let root = split_test_root(if with_ncx { "nav-with-ncx" } else { "nav-only" });
            write_split_fixture(&root, 3);
            let content_path = root.join("OEBPS/Text/part0000.xhtml");
            let content = fs::read_to_string(&content_path)
                .unwrap()
                .replace(r#"id="nav_point_2""#, r#"id="nav_point_%32""#)
                .replace("#nav_point_2", "#nav_point_%2532");
            fs::write(content_path, content).unwrap();
            let ncx_path = root.join("OEBPS/toc.ncx");
            let ncx = fs::read_to_string(&ncx_path)
                .unwrap()
                .replace("#nav_point_2", "#nav_point_%2532");
            fs::write(ncx_path, ncx).unwrap();
            let opf_path = root.join("OEBPS/content.opf");
            let mut opf = fs::read_to_string(&opf_path).unwrap().replace(
                "<manifest>",
                r#"<manifest><item id="nav" href="Navigation/toc.nav" media-type="application/xhtml+xml" properties="nav"/>"#,
            );
            if !with_ncx {
                opf = opf.replace(
                    r#"<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>"#,
                    "",
                );
                fs::remove_file(root.join("OEBPS/toc.ncx")).unwrap();
            }
            if with_ncx {
                fs::create_dir_all(root.join("OEBPS/Other")).unwrap();
                fs::write(
                    root.join("OEBPS/Other/part0000.xhtml"),
                    r#"<html><body><p id="nav_point_1">Unrelated</p></body></html>"#,
                )
                .unwrap();
                let ncx = fs::read_to_string(root.join("OEBPS/toc.ncx"))
                    .unwrap()
                    .replace("Text/part0000.xhtml", "../Text/part0000.xhtml")
                    .replace(
                        "</navMap>",
                        r#"<navPoint><content src="part0000.xhtml#nav_point_1"/></navPoint></navMap>"#,
                    );
                fs::write(root.join("OEBPS/Other/toc.ncx"), ncx).unwrap();
                opf = opf.replace(r#"href="toc.ncx""#, r#"href="Other/toc.ncx""#);
            }
            fs::write(&opf_path, opf).unwrap();
            fs::create_dir_all(root.join("OEBPS/Navigation")).unwrap();
            let nav_path = root.join("OEBPS/Navigation/toc.nav");
            fs::write(
                &nav_path,
                r#"<html xmlns:epub="http://www.idpf.org/2007/ops"><body>
    <nav epub:type="landmarks"><a href="../Text/part0000.xhtml#nav_point_1">Middle</a></nav>
    <nav epub:type="toc"><ol>
    <li><a href="../Text/part0000.xhtml#nav_point_0">First</a><ol>
    <li><a href="../Text/part0000.xhtml#nav_point_%2532">Last</a></li>
    </ol></li></ol></nav></body></html>"#,
            )
            .unwrap();

            assert!(normalize_unpacked_epub_structure(&root).unwrap());
            assert!(!root.join("OEBPS/Text/part0000.xhtml").exists());
            let opf = fs::read_to_string(&opf_path).unwrap();
            let doc = roxmltree::Document::parse(&opf).unwrap();
            assert_eq!(opf_spine_items(&doc).len(), 2);
            let first = fs::read_to_string(root.join("OEBPS/Text/part0000-flow-split-0001.xhtml")).unwrap();
            let last = fs::read_to_string(root.join("OEBPS/Text/part0000-flow-split-0002.xhtml")).unwrap();
            assert!(first.contains(r#"id="nav_point_1""#));
            assert!(last.contains(r#"id="nav_point_%32""#));
            let nav = fs::read_to_string(&nav_path).unwrap();
            assert!(nav.contains("../Text/part0000-flow-split-0001.xhtml#nav_point_1"));
            assert!(nav.contains("../Text/part0000-flow-split-0002.xhtml#nav_point_%2532"));
            if with_ncx {
                let ncx = fs::read_to_string(root.join("OEBPS/Other/toc.ncx")).unwrap();
                assert!(ncx.contains(r#"src="part0000.xhtml#nav_point_1""#));
                assert!(ncx.contains("Text/part0000-flow-split-0001.xhtml#nav_point_1"));
                assert!(ncx.contains("Text/part0000-flow-split-0002.xhtml#nav_point_%2532"));
            }
            assert!(!normalize_unpacked_epub_structure(&root).unwrap());
            fs::remove_dir_all(root).unwrap();
        }
    }

    pub(in crate::storage) fn split_test_root(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!("flow-reader-{name}-{}-{}", std::process::id(), now_ms()));
        if root.exists() {
            fs::remove_dir_all(&root).unwrap();
        }
        fs::create_dir_all(root.join("META-INF")).unwrap();
        fs::create_dir_all(root.join("OEBPS/Text")).unwrap();
        fs::write(
            root.join("META-INF/container.xml"),
            r#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#,
        )
        .unwrap();
        root
    }

    pub(in crate::storage) fn write_split_fixture(root: &Path, nav_point_count: usize) {
        fs::write(
            root.join("OEBPS/content.opf"),
            r#"<package>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="part" href="Text/part0000.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="part"/>
  </spine>
</package>"#,
        )
        .unwrap();

        let mut ncx = String::from("<ncx><navMap>");
        for index in 0..nav_point_count {
            ncx.push_str(&format!(
                r#"<navPoint id="nav{index}"><content src="Text/part0000.xhtml#nav_point_{index}"/></navPoint>"#
            ));
        }
        ncx.push_str("</navMap></ncx>");
        fs::write(root.join("OEBPS/toc.ncx"), ncx).unwrap();

        let mut xhtml = String::from(
            r##"<?xml version="1.0" encoding="utf-8"?><html><head><title>Split</title></head><body>
<p><a href="part0000.xhtml#nav_point_7">file target</a><a href="#nav_point_7">local target</a><a href="./part0000.xhtml#nav_point_1">dot target</a><a href="Text/part0000.xhtml#nav_point_2">raw target</a></p>
<table><tr><td>table should not block splitting</td></tr></table>
"##,
        );
        let filler = "x".repeat(EPUB_SECTION_SPLIT_MIN_BYTES as usize / nav_point_count.max(1) + 1_024);
        for index in 0..nav_point_count {
            xhtml.push_str(&format!(
                r#"<h1 id="nav_point_{index}">Section {index}</h1><p>{filler}</p>"#
            ));
        }
        xhtml.push_str("</body></html>");
        fs::write(root.join("OEBPS/Text/part0000.xhtml"), xhtml).unwrap();
    }

    #[test]
    fn normalize_deobfuscates_idpf_fonts_once() {
        const KEY: [u8; 20] = [
            0xb5, 0x62, 0xe8, 0x3e, 0x16, 0x06, 0x57, 0x9a, 0x9c, 0x6c, 0x70, 0xa7, 0x5f, 0x4a, 0x14, 0xd2, 0xea, 0x36,
            0xb0, 0x9e,
        ];

        let root = split_test_root("idpf-font");
        fs::create_dir_all(root.join("OEBPS/fonts")).unwrap();
        fs::write(
            root.join("OEBPS/content.opf"),
            r#"<package unique-identifier="pub-id">
  <metadata><identifier id="pub-id">ocf-font_obfuscation</identifier></metadata>
  <manifest><item id="font" href="fonts/Test.ttf" media-type="font/ttf"/></manifest>
  <spine/>
</package>"#,
        )
        .unwrap();
        fs::write(
            root.join("META-INF/encryption.xml"),
            r#"<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/fonts/Test.ttf"/></enc:CipherData>
  </enc:EncryptedData>
</encryption>"#,
        )
        .unwrap();

        let mut clear = (0..1_100).map(|index| index as u8).collect::<Vec<_>>();
        clear[..4].copy_from_slice(&[0x00, 0x01, 0x00, 0x00]);
        let mut encrypted = clear.clone();
        for (index, byte) in encrypted.iter_mut().take(1_040).enumerate() {
            *byte ^= KEY[index % KEY.len()];
        }
        let font_path = root.join("OEBPS/fonts/Test.ttf");
        fs::write(&font_path, &encrypted).unwrap();
        fs::write(root.join("mimetype"), "application/epub+zip").unwrap();
        let original = root.with_extension("epub");
        write_epub_from_unpacked_dir(&root, &original, None).unwrap();

        assert!(normalize_unpacked_epub_structure(&root).unwrap());
        assert_eq!(fs::read(&font_path).unwrap(), clear);
        assert!(
            !fs::read_to_string(root.join("META-INF/encryption.xml"))
                .unwrap()
                .contains("EncryptedData")
        );
        assert!(!normalize_unpacked_epub_structure(&root).unwrap());
        assert_eq!(fs::read(&font_path).unwrap(), clear);

        let output = root.with_extension("export.epub");
        write_epub_from_original_and_unpacked(&original, &root, &output).unwrap();
        let mut archive = ZipArchive::new(Cursor::new(fs::read(&output).unwrap())).unwrap();
        let mut font = Vec::new();
        archive
            .by_name("OEBPS/fonts/Test.ttf")
            .unwrap()
            .read_to_end(&mut font)
            .unwrap();
        let mut xml = String::new();
        archive
            .by_name("META-INF/encryption.xml")
            .unwrap()
            .read_to_string(&mut xml)
            .unwrap();
        assert_eq!(font, encrypted);
        assert!(xml.contains("EncryptedData"));
        fs::remove_file(original).unwrap();
        fs::remove_file(output).unwrap();

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn normalize_splits_table_sections_and_rewrites_internal_links() {
        let root = split_test_root("split-table-links");
        write_split_fixture(&root, 8);

        assert!(normalize_unpacked_epub_structure(&root).unwrap());

        assert!(!root.join("OEBPS/Text/part0000.xhtml").exists());
        assert!(root.join("OEBPS/Text/part0000-flow-split-0008.xhtml").exists());

        let first_split = fs::read_to_string(root.join("OEBPS/Text/part0000-flow-split-0001.xhtml")).unwrap();
        assert!(first_split.contains("<table>"));
        assert!(!first_split.contains(r#"href="part0000.xhtml#nav_point_7""#));
        assert!(!first_split.contains(r##"href="#nav_point_7""##));
        assert!(!first_split.contains(r#"href="./part0000.xhtml#nav_point_1""#));
        assert!(!first_split.contains(r#"href="Text/part0000.xhtml#nav_point_2""#));
        assert!(first_split.contains(r#"href="part0000-flow-split-0008.xhtml#nav_point_7""#));
        assert!(first_split.contains(r#"href="part0000-flow-split-0002.xhtml#nav_point_1""#));
        assert!(first_split.contains(r#"href="part0000-flow-split-0003.xhtml#nav_point_2""#));

        let ncx = fs::read_to_string(root.join("OEBPS/toc.ncx")).unwrap();
        assert!(ncx.contains("Text/part0000-flow-split-0008.xhtml#nav_point_7"));

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn normalize_preserves_cross_chapter_footnotes_when_both_chapters_split() {
        let root = split_test_root("split-footnotes");
        let base = root.join("OEBPS");
        fs::create_dir(base.join("Notes")).unwrap();
        fs::write(
            base.join("content.opf"),
            r#"<package><manifest>
            <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
            <item id="章一" href="Text/part.xhtml" media-type="application/xhtml+xml"/>
            <item id="章二" href="Notes/part.xhtml" media-type="application/xhtml+xml"/>
            </manifest><spine toc="ncx"><itemref idref="章一"/><itemref idref="章二"/></spine></package>"#,
        )
        .unwrap();
        let mut nav = String::from("<ncx><navMap>");
        let filler = "x".repeat(EPUB_SECTION_SPLIT_MIN_BYTES as usize);
        for (dir, id, href) in [
            ("Text", "ref", "../Notes/part.xhtml#%6Eote"),
            ("Notes", "note", "../Text/part.xhtml#ref"),
        ] {
            for anchor in ["start", "end"] {
                nav.push_str(&format!(
                    r#"<navPoint><content src="{dir}/part.xhtml#{anchor}"/></navPoint>"#
                ));
            }
            fs::write(base.join(dir).join("part.xhtml"), format!(
                r#"<html><body><h1 id="start">Start</h1><p data-id="{id}" title='see id="{id}"'>{filler}</p><h1 id="end">End</h1><p data-id="42" id="{id}"><a href="{href}">Link</a></p></body></html>"#
            )).unwrap();
        }
        nav.push_str("</navMap></ncx>");
        fs::write(base.join("toc.ncx"), nav).unwrap();

        assert!(normalize_unpacked_epub_structure(&root).unwrap());
        let main = fs::read_to_string(base.join("Text/part-flow-split-0002.xhtml")).unwrap();
        let notes = fs::read_to_string(base.join("Notes/part-flow-split-0002.xhtml")).unwrap();
        assert!(main.contains(r#"href="../Notes/part-flow-split-0002.xhtml#%6Eote""#));
        assert!(notes.contains(r#"href="../Text/part-flow-split-0002.xhtml#ref""#));
        let opf = fs::read_to_string(base.join("content.opf")).unwrap();
        let doc = roxmltree::Document::parse(&opf).unwrap();
        let spine = opf_spine_items(&doc);
        assert_eq!(spine.iter().map(|item| &item.idref).collect::<HashSet<_>>().len(), 4);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn normalize_splits_two_anchor_oversized_section() {
        let root = split_test_root("split-two-anchors");
        write_split_fixture(&root, 2);

        assert!(normalize_unpacked_epub_structure(&root).unwrap());

        assert!(!root.join("OEBPS/Text/part0000.xhtml").exists());
        assert!(root.join("OEBPS/Text/part0000-flow-split-0002.xhtml").exists());

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn normalize_splits_xhtml_doctype_section() {
        let root = split_test_root("split-xhtml-doctype");
        write_split_fixture(&root, 2);
        let xhtml_path = root.join("OEBPS/Text/part0000.xhtml");
        let xhtml = fs::read_to_string(&xhtml_path).unwrap();
        fs::write(
            &xhtml_path,
            xhtml.replacen(
                r#"<?xml version="1.0" encoding="utf-8"?>"#,
                r#"<?xml version="1.0" encoding="utf-8"?><!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">"#,
                1,
            ),
        )
        .unwrap();

        assert!(normalize_unpacked_epub_structure(&root).unwrap());

        assert!(!root.join("OEBPS/Text/part0000.xhtml").exists());
        assert!(root.join("OEBPS/Text/part0000-flow-split-0002.xhtml").exists());

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn normalize_splits_html_compatible_named_entities() {
        let root = split_test_root("split-html-entities");
        write_split_fixture(&root, 2);
        let xhtml_path = root.join("OEBPS/Text/part0000.xhtml");
        let xhtml = fs::read_to_string(&xhtml_path).unwrap();
        fs::write(
            &xhtml_path,
            xhtml.replacen(
                r#"<h1 id="nav_point_0">Section 0</h1>"#,
                r#"<h1 id="nav_point_0">Section&nbsp;0</h1>"#,
                1,
            ),
        )
        .unwrap();

        assert!(normalize_unpacked_epub_structure(&root).unwrap());

        assert!(!root.join("OEBPS/Text/part0000.xhtml").exists());
        let first_split = fs::read_to_string(root.join("OEBPS/Text/part0000-flow-split-0001.xhtml")).unwrap();
        assert!(first_split.contains("Section&nbsp;0"));

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn normalize_splits_html_compatible_embedded_svg() {
        let root = split_test_root("split-embedded-svg");
        write_split_fixture(&root, 2);
        let xhtml_path = root.join("OEBPS/Text/part0000.xhtml");
        let xhtml = fs::read_to_string(&xhtml_path).unwrap();
        fs::write(
            &xhtml_path,
            xhtml.replacen(
                r#"<h1 id="nav_point_0">Section 0</h1>"#,
                r#"<svg width="1" height="1"><title>marker</title></svg><h1 id="nav_point_0">Section 0</h1>"#,
                1,
            ),
        )
        .unwrap();

        assert!(normalize_unpacked_epub_structure(&root).unwrap());

        assert!(!root.join("OEBPS/Text/part0000.xhtml").exists());
        let first_split = fs::read_to_string(root.join("OEBPS/Text/part0000-flow-split-0001.xhtml")).unwrap();
        assert!(first_split.contains("<svg"));

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn normalize_splits_rewrites_existing_nav_and_guide_links() {
        let root = split_test_root("split-nav-links");
        write_split_fixture(&root, 3);
        let sibling = root.join("OEBPS/part0000.xhtml");
        fs::write(
            &sibling,
            r#"<html><body><a href="part0000.xhtml">Self</a><a href="./Text/part0000.xhtml#nav_point_1">Two</a></body></html>"#,
        )
        .unwrap();
        fs::write(
            root.join("OEBPS/content.opf"),
            r#"<package>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="nav" href="Text/nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="sibling" href="part0000.xhtml" media-type="application/xhtml+xml"/>
    <item id="part" href="Text/part0000.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="sibling"/>
    <itemref idref="part"/>
  </spine>
  <guide>
    <reference type="toc" href="Text/part0000.xhtml#book_toc"/>
  </guide>
</package>"#,
        )
        .unwrap();
        fs::write(
            root.join("OEBPS/Text/nav.xhtml"),
            r#"<?xml version="1.0" encoding="utf-8"?><html><body>
<nav><ol>
  <li><a href="part0000.xhtml#book_toc">Contents</a></li>
  <li><a href="part0000.xhtml#nav_point_0">One</a></li>
  <li><a href="part0000.xhtml#nav_point_1">Two</a></li>
  <li><a href="part0000.xhtml#nav_point_2">Three</a></li>
</ol></nav>
</body></html>"#,
        )
        .unwrap();

        let xhtml_path = root.join("OEBPS/Text/part0000.xhtml");
        let xhtml = fs::read_to_string(&xhtml_path).unwrap();
        fs::write(
            &xhtml_path,
            xhtml.replacen("<body>", r#"<body><div id="book_toc">Contents</div>"#, 1),
        )
        .unwrap();

        normalize_unpacked_epub_structure(&root).unwrap();

        let nav = fs::read_to_string(root.join("OEBPS/Text/nav.xhtml")).unwrap();
        assert!(!nav.contains("part0000.xhtml#"));
        assert!(nav.contains("part0000-flow-split-0001.xhtml#book_toc"));
        assert!(nav.contains("part0000-flow-split-0001.xhtml#nav_point_0"));
        assert!(nav.contains("part0000-flow-split-0002.xhtml#nav_point_1"));
        assert!(nav.contains("part0000-flow-split-0003.xhtml#nav_point_2"));

        let opf = fs::read_to_string(root.join("OEBPS/content.opf")).unwrap();
        assert!(opf.contains(r#"href="Text/part0000-flow-split-0001.xhtml#book_toc""#));
        assert!(opf.contains(r#"id="sibling" href="part0000.xhtml""#));
        let sibling = fs::read_to_string(sibling).unwrap();
        assert!(sibling.contains(r#"href="part0000.xhtml""#));
        assert!(sibling.contains(r#"href="Text/part0000-flow-split-0002.xhtml#nav_point_1""#));

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn normalize_splits_from_block_boundaries_when_anchor_is_wrapped() {
        let root = split_test_root("split-block-boundary");
        fs::write(
            root.join("OEBPS/content.opf"),
            r#"<package>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="part" href="Text/part0000.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="part"/>
  </spine>
</package>"#,
        )
        .unwrap();

        let mut ncx = String::from("<ncx><navMap>");
        for index in 0..8 {
            ncx.push_str(&format!(
                r#"<navPoint id="nav{index}"><content src="Text/part0000.xhtml#nav_point_{index}"/></navPoint>"#
            ));
        }
        ncx.push_str("</navMap></ncx>");
        fs::write(root.join("OEBPS/toc.ncx"), ncx).unwrap();

        let filler = "x".repeat(70_000);
        let mut xhtml = String::from(r#"<?xml version="1.0" encoding="utf-8"?><html><body><div id="book">"#);
        for index in 0..8 {
            xhtml.push_str(&format!(
                r#"<div class="text"><p id="nav_point_{index}">Section {index}</p><p>{filler}</p></div>"#
            ));
        }
        xhtml.push_str("</div></body></html>");
        fs::write(root.join("OEBPS/Text/part0000.xhtml"), xhtml).unwrap();

        normalize_unpacked_epub_structure(&root).unwrap();

        assert!(!root.join("OEBPS/Text/part0000.xhtml").exists());
        for index in 1..=8 {
            let split_path = root.join(format!("OEBPS/Text/part0000-flow-split-{index:04}.xhtml"));
            let split = fs::read_to_string(split_path).unwrap();
            assert!(
                !split.contains("</body></html></div>"),
                "split should not contain trailing orphan closing tags"
            );
        }

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn normalize_splits_html_compatible_namespace_prefixed_tags() {
        let root = split_test_root("split-undeclared-prefix");
        fs::write(
            root.join("OEBPS/content.opf"),
            r#"<package>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="part" href="Text/part0000.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="part"/>
  </spine>
</package>"#,
        )
        .unwrap();
        fs::write(
            root.join("OEBPS/toc.ncx"),
            r#"<ncx><navMap>
  <navPoint id="nav0"><content src="Text/part0000.xhtml#nav_point_0"/></navPoint>
  <navPoint id="nav1"><content src="Text/part0000.xhtml#nav_point_1"/></navPoint>
</navMap></ncx>"#,
        )
        .unwrap();

        let filler = "x".repeat(270_000);
        fs::write(
            root.join("OEBPS/Text/part0000.xhtml"),
            format!(
                r#"<?xml version="1.0" encoding="utf-8"?><html><body><mbp:pagebreak/><h1 id="nav_point_0">One</h1><p>{filler}</p><h1 id="nav_point_1">Two</h1><p>{filler}</p></body></html>"#
            ),
        )
        .unwrap();

        normalize_unpacked_epub_structure(&root).unwrap();

        assert!(!root.join("OEBPS/Text/part0000.xhtml").exists());
        assert!(root.join("OEBPS/Text/part0000-flow-split-0002.xhtml").exists());

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn normalize_adds_manifest_chapters_missing_from_spine() {
        let root = split_test_root("missing-spine-chapters");
        fs::write(
            root.join("OEBPS/content.opf"),
            r#"<package>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="toc" href="Text/part0000.xhtml" media-type="application/xhtml+xml"/>
    <item id="chapter-1" href="Text/part0001.xhtml" media-type="application/xhtml+xml"/>
    <item id="chapter-2" href="Text/part0002.xhtml" media-type="application/xhtml+xml"/>
    <item id="chapter-3" href="Text/part0003.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="toc"/>
  </spine>
</package>"#,
        )
        .unwrap();
        fs::write(
            root.join("OEBPS/toc.ncx"),
            r#"<ncx><navMap>
  <navPoint id="toc"><content src="Text/part0000.xhtml"/></navPoint>
  <navPoint id="chapter-1"><content src="Text/part0001.xhtml"/></navPoint>
  <navPoint id="chapter-2"><content src="Text/part0002.xhtml"/></navPoint>
  <navPoint id="chapter-3"><content src="Text/part0003.xhtml"/></navPoint>
</navMap></ncx>"#,
        )
        .unwrap();
        for index in 0..=3 {
            fs::write(
                root.join(format!("OEBPS/Text/part000{index}.xhtml")),
                format!(r#"<html><body><h1>Part {index}</h1></body></html>"#),
            )
            .unwrap();
        }

        assert!(normalize_unpacked_epub_structure(&root).unwrap());

        let opf = fs::read_to_string(root.join("OEBPS/content.opf")).unwrap();
        assert!(opf.contains(r#"<itemref idref="toc"/>"#));
        assert!(opf.contains(r#"<itemref idref="chapter-1"/>"#));
        assert!(opf.contains(r#"<itemref idref="chapter-2"/>"#));
        assert!(opf.contains(r#"<itemref idref="chapter-3"/>"#));
        assert!(root.join("OEBPS/Text/part0001.xhtml").exists());

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn normalize_leaves_small_missing_nav_targets_out_of_full_spine() {
        let root = split_test_root("small-missing-spine-targets");
        fs::write(
            root.join("OEBPS/content.opf"),
            r#"<package>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="chapter-1" href="Text/part0001.xhtml" media-type="application/xhtml+xml"/>
    <item id="chapter-2" href="Text/part0002.xhtml" media-type="application/xhtml+xml"/>
    <item id="chapter-3" href="Text/part0003.xhtml" media-type="application/xhtml+xml"/>
    <item id="appendix" href="Text/appendix.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="chapter-1"/>
    <itemref idref="chapter-2"/>
    <itemref idref="chapter-3"/>
  </spine>
</package>"#,
        )
        .unwrap();
        fs::write(
            root.join("OEBPS/toc.ncx"),
            r#"<ncx><navMap>
  <navPoint id="chapter-1"><content src="Text/part0001.xhtml"/></navPoint>
  <navPoint id="chapter-2"><content src="Text/part0002.xhtml"/></navPoint>
  <navPoint id="chapter-3"><content src="Text/part0003.xhtml"/></navPoint>
  <navPoint id="appendix"><content src="Text/appendix.xhtml"/></navPoint>
</navMap></ncx>"#,
        )
        .unwrap();
        for name in ["part0001", "part0002", "part0003", "appendix"] {
            fs::write(
                root.join(format!("OEBPS/Text/{name}.xhtml")),
                format!(r#"<html><body><h1>{name}</h1></body></html>"#),
            )
            .unwrap();
        }

        assert!(!normalize_unpacked_epub_structure(&root).unwrap());

        let opf = fs::read_to_string(root.join("OEBPS/content.opf")).unwrap();
        assert!(!opf.contains(r#"<itemref idref="appendix"/>"#));

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn normalize_marks_only_toc_linear_no_targets_readable() {
        let root = split_test_root("linear-no-toc-targets");
        fs::write(
            root.join("OEBPS/content.opf"),
            r#"<package>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="nav" href="Text/nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="book-toc" href="Text/part0000.xhtml" media-type="application/xhtml+xml"/>
    <item id="cover" href="Text/cover_page.xhtml" media-type="application/xhtml+xml"/>
    <item id="volume-cover-ncx" href="Text/part0001.xhtml" media-type="application/xhtml+xml"/>
    <item id="volume-cover-nav" href="Text/part0002.xhtml" media-type="application/xhtml+xml"/>
    <item id="volume-cover-html-toc" href="Text/part0003.xhtml" media-type="application/xhtml+xml"/>
    <item id="untouched-linear-no" href="Text/part0004.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="cover" linear="no"/>
    <itemref idref="book-toc" linear="yes"/>
    <itemref idref="volume-cover-ncx" linear="no"/>
    <itemref idref="volume-cover-nav" linear="no"/>
    <itemref idref="volume-cover-html-toc" linear="no"/>
    <itemref idref="untouched-linear-no" linear="no"/>
  </spine>
  <guide>
    <reference type="toc" href="Text/part0000.xhtml"/>
    <reference type="cover" href="Text/cover_page.xhtml"/>
  </guide>
</package>"#,
        )
        .unwrap();
        fs::write(
            root.join("OEBPS/toc.ncx"),
            r#"<ncx><navMap>
  <navPoint id="toc"><content src="Text/part0000.xhtml"/></navPoint>
  <navPoint id="from-ncx"><content src="Text/part0001.xhtml"/></navPoint>
</navMap></ncx>"#,
        )
        .unwrap();
        fs::write(
            root.join("OEBPS/Text/nav.xhtml"),
            r#"<?xml version="1.0" encoding="utf-8"?><html><body>
<nav epub:type="landmarks"><ol><li><a href="cover_page.xhtml">Cover</a></li></ol></nav>
<nav epub:type="toc"><ol><li><a href="part0002.xhtml">Volume from nav</a></li></ol></nav>
</body></html>"#,
        )
        .unwrap();
        fs::write(
            root.join("OEBPS/Text/part0000.xhtml"),
            r#"<?xml version="1.0" encoding="utf-8"?><html><body>
<p><a href="part0003.xhtml">Volume from HTML TOC</a></p>
</body></html>"#,
        )
        .unwrap();
        for name in ["cover_page", "part0001", "part0002", "part0003", "part0004"] {
            fs::write(
                root.join(format!("OEBPS/Text/{name}.xhtml")),
                format!(r#"<html><body><h1>{name}</h1></body></html>"#),
            )
            .unwrap();
        }

        assert!(normalize_unpacked_epub_structure(&root).unwrap());

        let opf = fs::read_to_string(root.join("OEBPS/content.opf")).unwrap();
        assert!(opf.contains(r#"<itemref idref="volume-cover-ncx" linear="yes"/>"#));
        assert!(opf.contains(r#"<itemref idref="volume-cover-nav" linear="yes"/>"#));
        assert!(opf.contains(r#"<itemref idref="volume-cover-html-toc" linear="yes"/>"#));
        assert!(opf.contains(r#"<itemref idref="cover" linear="no"/>"#));
        assert!(opf.contains(r#"<itemref idref="untouched-linear-no" linear="no"/>"#));

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn split_rewrites_only_links_to_moved_anchors() {
        let targets = HashMap::from([
            ("part0000.xhtml#nav_point_2".into(), "part0000-flow-split-0003.xhtml"),
            ("part0000.xhtml#nav_point_7".into(), "part0000-flow-split-0008.xhtml"),
        ]);
        let updated = rewrite_split_links(
            r#"<a href="part0000.xhtml#nav_point_2">two</a><a href='#nav_point_7'>seven</a>
<span title="part0000.xhtml#nav_point_2">Example href='#nav_point_7'</span>"#,
            "",
            &targets,
            Some(SplitOrigin {
                original: "part0000.xhtml",
                output: "part0000-flow-split-0001.xhtml",
                opf_alias: None,
            }),
        );

        assert_eq!(
            updated,
            r#"<a href="part0000-flow-split-0003.xhtml#nav_point_2">two</a><a href='part0000-flow-split-0008.xhtml#nav_point_7'>seven</a>
<span title="part0000.xhtml#nav_point_2">Example href='#nav_point_7'</span>"#
        );
    }

    #[test]
    fn collect_anchor_starts_scans_body_once() {
        let xhtml =
            r#"<html><body><p id="first">One</p><a name='second'></a><span id="first">Later</span></body></html>"#;
        let (body_start, body_end) = local_body_content_range(xhtml).unwrap();
        let anchors = collect_anchor_starts(xhtml, body_start, body_end).unwrap();

        assert_eq!(anchors.get("first"), Some(&xhtml.find(r#"<p id="first""#).unwrap()));
        assert_eq!(anchors.get("second"), Some(&xhtml.find(r#"<a name='second'"#).unwrap()));
    }
}
