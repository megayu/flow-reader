use std::{borrow::Cow, sync::LazyLock};

use super::*;
use crate::storage::publication::{
    join_zip_path, normalize_zip_path, parent_zip_path, percent_decode_path, percent_decode_zip_path,
};

pub(super) use crate::storage::body_content_range as local_body_content_range;

static NCX_CONTENT_REGEX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?is)<content\b[^>]*\bsrc\s*=\s*['"]([^'"]+)['"][^>]*/?>"#).expect("valid NCX content regex")
});

pub(in crate::storage) fn normalize_unpacked_epub_structure(unpacked_dir: &Path) -> Result<bool, String> {
    normalize_with_splits(unpacked_dir, &mut Vec::new(), Some(Default::default()))
}

pub(super) fn normalize_with_splits(
    unpacked_dir: &Path,
    splits: &mut Vec<Value>,
    protected: Option<model::EpubRanges>,
) -> Result<bool, String> {
    let opf_path = find_unpacked_opf_path(unpacked_dir)?;
    let opf_xml = fs::read_to_string(&opf_path).map_err(|_| "skip".to_string());
    let Ok(mut opf_xml) = opf_xml else {
        return Ok(false);
    };
    let mut changed = deobfuscate_unpacked_idpf_fonts(unpacked_dir, &opf_xml)?;

    let opf_zip_path = opf_path
        .strip_prefix(unpacked_dir)
        .map_err(|error| error.to_string())?
        .to_string_lossy()
        .replace('\\', "/");
    let opf_parent = parent_zip_path(&opf_zip_path).to_string();

    let (ncx_context, nav_context, navigation) = {
        let opf_doc = match roxmltree::Document::parse(&opf_xml) {
            Ok(doc) => doc,
            Err(_) => return Ok(changed),
        };
        if opf_declares_fixed_layout(&opf_doc) {
            return Ok(changed);
        }

        let manifest = opf_manifest_items(&opf_doc);
        let spine = opf_spine_items(&opf_doc);
        let ncx_context = find_ncx_manifest_item(&opf_doc, &manifest).and_then(|item| {
            let abs_path = normalize_zip_path(join_zip_path(&opf_parent, &item.href));
            let file_path = unpacked_resource_path(unpacked_dir, &abs_path);
            let xml = fs::read_to_string(&file_path).ok()?;
            Some((file_path, xml, parent_zip_path(&abs_path).to_string()))
        });
        let nav_context = find_nav_manifest_item(&manifest).and_then(|item| {
            let abs_path = normalize_zip_path(join_zip_path(&opf_parent, &item.href));
            let file_path = unpacked_resource_path(unpacked_dir, &abs_path);
            let xml = fs::read_to_string(&file_path).ok()?;
            let hrefs = nav_toc_content(&xml).map(html_hrefs);
            Some((file_path, xml, parent_zip_path(&abs_path).to_string(), hrefs))
        });
        // A present EPUB 3 TOC is authoritative even when it has no split anchors.
        let navigation = nav_context
            .as_ref()
            .and_then(|(_, _, parent, hrefs)| hrefs.as_ref().map(|hrefs| (parent.clone(), hrefs.clone())))
            .or_else(|| {
                ncx_context.as_ref().map(|(_, xml, parent)| {
                    (
                        parent.clone(),
                        NCX_CONTENT_REGEX
                            .captures_iter(xml)
                            .filter_map(|capture| capture.get(1).map(|value| value.as_str().to_string()))
                            .collect::<Vec<_>>(),
                    )
                })
            });
        let mut toc_target_abs_paths = Vec::new();
        if let Some((_, xml, parent)) = &ncx_context {
            toc_target_abs_paths.extend(
                ncx_content_paths(xml)
                    .into_iter()
                    .map(|path| normalize_zip_path(join_zip_path(parent, &path))),
            );
        }
        if let Some((_, _, parent, Some(hrefs))) = &nav_context {
            toc_target_abs_paths.extend(
                hrefs
                    .iter()
                    .filter_map(|href| normalize_local_href_path(href))
                    .map(|path| normalize_zip_path(join_zip_path(parent, &path))),
            );
        }
        for guide_toc_href in opf_guide_toc_hrefs(&opf_doc) {
            let toc_abs_path = normalize_zip_path(join_zip_path(&opf_parent, &guide_toc_href));
            let toc_file_path = unpacked_resource_path(unpacked_dir, &toc_abs_path);
            if let Ok(toc_html) = fs::read_to_string(&toc_file_path) {
                let toc_parent = parent_zip_path(&toc_abs_path);
                toc_target_abs_paths.extend(
                    html_href_paths(&toc_html)
                        .into_iter()
                        .map(|path| normalize_zip_path(join_zip_path(toc_parent, &path))),
                );
            }
        }

        drop(opf_doc);
        if let Some((_, ncx_xml, ncx_parent)) = &ncx_context
            && let Some(updated_opf) = repair_missing_spine_nav_targets(
                &opf_xml,
                unpacked_dir,
                &opf_parent,
                &manifest,
                &spine,
                ncx_xml,
                ncx_parent,
            )
        {
            fs::write(&opf_path, updated_opf.as_bytes()).map_err(|error| error.to_string())?;
            opf_xml = updated_opf;
            changed = true;
        }
        if let Some(updated_opf) = repair_linear_no_toc_targets(
            &opf_xml,
            unpacked_dir,
            &opf_parent,
            &manifest,
            &spine,
            &toc_target_abs_paths,
        ) {
            fs::write(&opf_path, updated_opf.as_bytes()).map_err(|error| error.to_string())?;
            opf_xml = updated_opf;
            changed = true;
        }

        (ncx_context, nav_context, navigation)
    };

    let Some(mut protected) = protected else {
        return Ok(changed);
    };
    let Some((navigation_parent, hrefs)) = navigation else {
        return Ok(changed);
    };
    let mut references_by_path: HashMap<String, Vec<NavigationReference>> = HashMap::new();
    let mut has_split_candidate = false;
    for reference in navigation_references(hrefs) {
        let path = percent_decode_zip_path(&normalize_zip_path(join_zip_path(&navigation_parent, &reference.path)));
        let references = references_by_path.entry(path).or_default();
        references.push(reference);
        has_split_candidate |= references.len() >= EPUB_SECTION_SPLIT_MIN_NAV_POINTS;
    }
    if !has_split_candidate {
        return Ok(changed);
    }

    let opf_doc = match roxmltree::Document::parse(&opf_xml) {
        Ok(doc) => doc,
        Err(_) => return Ok(changed),
    };
    let manifest = opf_manifest_items(&opf_doc);
    let spine = opf_spine_items(&opf_doc);
    let manifest_by_id = manifest
        .iter()
        .map(|item| (item.id.as_str(), item))
        .collect::<HashMap<_, _>>();

    let used_ids = manifest.iter().map(|item| item.id.clone()).collect::<HashSet<_>>();
    let report_splits = !protected.is_empty();
    let mut split_sections = Vec::new();

    for (index, spine_item) in spine.into_iter().enumerate() {
        let Some(item) = manifest_by_id.get(spine_item.idref.as_str()) else {
            continue;
        };
        if !is_html_manifest_item(item) {
            continue;
        }

        let section_abs_path = normalize_zip_path(join_zip_path(&opf_parent, &item.href));
        let Some(section_refs) = references_by_path.get(&percent_decode_zip_path(&section_abs_path)) else {
            continue;
        };
        if section_refs.len() < EPUB_SECTION_SPLIT_MIN_NAV_POINTS {
            continue;
        }

        let section_path = unpacked_resource_path(unpacked_dir, &section_abs_path);
        let Ok(metadata) = fs::metadata(&section_path) else {
            continue;
        };
        if metadata.len() < EPUB_SECTION_SPLIT_MIN_BYTES {
            continue;
        }
        let Ok(xhtml) = fs::read_to_string(&section_path) else {
            continue;
        };

        if let Some(split) = plan_split_section(
            &xhtml,
            item,
            &section_abs_path,
            protected.remove(&index).unwrap_or_default(),
            section_refs,
            &opf_parent,
            &used_ids,
        ) {
            if report_splits {
                splits.push(serde_json::json!({
                    "index": index, "id": spine_item.id,
                    "starts": split.split_items.iter().map(|item| &item.start).collect::<Vec<_>>(),
                    "hrefs": split.split_items.iter().map(|item| &item.href).collect::<Vec<_>>(),
                }));
            }
            split_sections.push(split);
        }
    }

    if split_sections.is_empty() {
        return Ok(changed);
    }

    let updated_opf = replace_split_opf_items(&opf_doc, &split_sections)?;
    let updated_opf = rewrite_current_package_link_values(&updated_opf, &opf_parent, &split_sections);
    roxmltree::Document::parse(&updated_opf).map_err(|error| format!("Invalid split EPUB package: {error}"))?;

    let targets = split_link_targets(&split_sections);
    rewrite_current_package_html_links(unpacked_dir, &split_sections)?;
    if let Some((nav_path, nav_xml, nav_parent, _)) = nav_context {
        let updated_nav = rewrite_split_links(&nav_xml, &nav_parent, &targets);
        fs::write(nav_path, updated_nav.as_bytes()).map_err(|error| error.to_string())?;
    }
    if let Some((ncx_file_path, ncx_xml, ncx_parent)) = ncx_context {
        let updated_ncx = rewrite_split_links(&ncx_xml, &ncx_parent, &targets);
        fs::write(ncx_file_path, updated_ncx.as_bytes()).map_err(|error| error.to_string())?;
    }
    fs::write(&opf_path, updated_opf).map_err(|error| error.to_string())?;

    for split in &split_sections {
        for item in &split.split_items {
            let path = unpacked_resource_path(unpacked_dir, &item.abs_path);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            // Only now are the destinations in other split chapters known.
            let content = if split_sections.len() > 1 {
                rewrite_split_links(&item.content, parent_zip_path(&item.abs_path), &targets)
            } else {
                Cow::Borrowed(item.content.as_str())
            };
            fs::write(path, content.as_bytes()).map_err(|error| error.to_string())?;
        }
        let original = unpacked_resource_path(unpacked_dir, &split.original_abs_path);
        if original.exists() {
            fs::remove_file(original).map_err(|error| error.to_string())?;
        }
    }

    Ok(true)
}

pub(in crate::storage) fn deobfuscate_unpacked_idpf_fonts(unpacked_dir: &Path, opf_xml: &str) -> Result<bool, String> {
    const IDPF_EMBEDDING_ALGORITHM: &str = "http://www.idpf.org/2008/embedding";
    const IDPF_OBFUSCATION_BYTES: usize = 1_040;

    let encryption_path = unpacked_dir.join("META-INF").join("encryption.xml");
    let Ok(encryption_xml) = fs::read_to_string(&encryption_path) else {
        return Ok(false);
    };
    if !encryption_xml.contains(IDPF_EMBEDDING_ALGORITHM) {
        return Ok(false);
    }
    let Ok(opf_doc) = roxmltree::Document::parse(opf_xml) else {
        return Ok(false);
    };
    let Ok(encryption_doc) = roxmltree::Document::parse(&encryption_xml) else {
        return Ok(false);
    };
    let Some(identifier) = package_unique_identifier(&opf_doc) else {
        return Ok(false);
    };
    let identifier = identifier
        .chars()
        .filter(|character| !matches!(character, '\u{0009}' | '\u{000a}' | '\u{000d}' | '\u{0020}'))
        .collect::<String>();
    if identifier.is_empty() {
        return Ok(false);
    }
    let key = Sha1::digest(identifier.as_bytes());
    let mut changed = false;
    let mut handled_ranges = Vec::new();

    for encrypted_data in encryption_doc
        .descendants()
        .filter(|node| node.is_element() && node.has_tag_name("EncryptedData"))
    {
        let uses_idpf_embedding = encrypted_data.descendants().any(|node| {
            node.is_element()
                && node.has_tag_name("EncryptionMethod")
                && node.attribute("Algorithm") == Some(IDPF_EMBEDDING_ALGORITHM)
        });
        if !uses_idpf_embedding {
            continue;
        }
        let Some(uri) = encrypted_data
            .descendants()
            .find(|node| node.is_element() && node.has_tag_name("CipherReference"))
            .and_then(|node| node.attribute("URI"))
        else {
            continue;
        };
        let uri = uri.split(['?', '#']).next().unwrap_or("");
        let path = normalize_zip_path(percent_decode_zip_path(uri));
        if path.is_empty() {
            continue;
        }
        let font_path = unpacked_resource_path(unpacked_dir, &path);
        let Ok(mut bytes) = fs::read(&font_path) else {
            continue;
        };
        if has_supported_font_signature(&bytes) {
            handled_ranges.push(encrypted_data.range());
            continue;
        }
        for (index, byte) in bytes.iter_mut().take(IDPF_OBFUSCATION_BYTES).enumerate() {
            *byte ^= key[index % key.len()];
        }
        if !has_supported_font_signature(&bytes) {
            continue;
        }
        fs::write(&font_path, bytes).map_err(|error| error.to_string())?;
        handled_ranges.push(encrypted_data.range());
        changed = true;
    }

    if !handled_ranges.is_empty() {
        drop(encryption_doc);
        let mut updated_encryption = encryption_xml;
        for range in handled_ranges.into_iter().rev() {
            updated_encryption.replace_range(range, "");
        }
        fs::write(encryption_path, updated_encryption).map_err(|error| error.to_string())?;
        changed = true;
    }

    Ok(changed)
}

pub(super) fn package_unique_identifier<'a>(doc: &'a roxmltree::Document) -> Option<&'a str> {
    let package = doc
        .descendants()
        .find(|node| node.is_element() && node.has_tag_name("package"))?;
    let identifier_id = package.attribute("unique-identifier")?;

    doc.descendants()
        .find(|node| {
            node.is_element() && node.has_tag_name("identifier") && node.attribute("id") == Some(identifier_id)
        })
        .and_then(|node| node.text())
}

pub(super) fn has_supported_font_signature(bytes: &[u8]) -> bool {
    bytes.starts_with(&[0x00, 0x01, 0x00, 0x00])
        || bytes.starts_with(b"OTTO")
        || bytes.starts_with(b"true")
        || bytes.starts_with(b"typ1")
        || bytes.starts_with(b"wOFF")
        || bytes.starts_with(b"wOF2")
}

pub(super) fn opf_declares_fixed_layout(doc: &roxmltree::Document) -> bool {
    doc.descendants().any(|node| {
        node.is_element()
            && node.has_tag_name("meta")
            && node.attribute("property") == Some("rendition:layout")
            && node.text().is_some_and(|text| {
                text.split_whitespace()
                    .any(|value| value.eq_ignore_ascii_case("pre-paginated"))
            })
    })
}

pub(super) fn opf_manifest_items(doc: &roxmltree::Document) -> Vec<OpfManifestItem> {
    doc.descendants()
        .filter(|node| node.is_element() && node.has_tag_name("item"))
        .filter_map(|node| {
            Some(OpfManifestItem {
                id: node.attribute("id")?.to_string(),
                href: node.attribute("href")?.to_string(),
                media_type: node.attribute("media-type").unwrap_or("").to_string(),
                properties: node.attribute("properties").unwrap_or("").to_string(),
            })
        })
        .collect()
}

pub(super) fn opf_spine_items(doc: &roxmltree::Document) -> Vec<OpfSpineItem> {
    doc.descendants()
        .filter(|node| node.is_element() && node.has_tag_name("itemref"))
        .filter_map(|node| {
            Some(OpfSpineItem {
                id: node.attribute("id").map(str::to_owned),
                idref: node.attribute("idref")?.to_string(),
                linear: node.attribute("linear").map(|value| value.to_string()),
            })
        })
        .collect()
}

pub(super) fn find_ncx_manifest_item(
    doc: &roxmltree::Document,
    manifest: &[OpfManifestItem],
) -> Option<OpfManifestItem> {
    let spine_toc = doc
        .descendants()
        .find(|node| node.is_element() && node.has_tag_name("spine"))
        .and_then(|node| node.attribute("toc"));

    spine_toc
        .and_then(|toc| manifest.iter().find(|item| item.id == toc))
        .cloned()
        .or_else(|| {
            manifest
                .iter()
                .find(|item| item.media_type == "application/x-dtbncx+xml")
                .cloned()
        })
}

pub(super) fn find_nav_manifest_item(manifest: &[OpfManifestItem]) -> Option<OpfManifestItem> {
    manifest
        .iter()
        .find(|item| {
            item.properties
                .split_whitespace()
                .any(|property| property.eq_ignore_ascii_case("nav"))
        })
        .cloned()
}

pub(super) fn opf_guide_toc_hrefs(doc: &roxmltree::Document) -> Vec<String> {
    doc.descendants()
        .filter(|node| node.is_element() && node.has_tag_name("reference"))
        .filter(|node| {
            node.attribute("type")
                .is_some_and(|type_| type_.eq_ignore_ascii_case("toc"))
        })
        .filter_map(|node| node.attribute("href"))
        .filter_map(normalize_local_href_path)
        .collect()
}

pub(super) fn is_html_manifest_item(item: &OpfManifestItem) -> bool {
    item.media_type == "application/xhtml+xml"
        || item.media_type == "text/html"
        || matches!(extension_from_path(&item.href).as_str(), "html" | "htm" | "xhtml")
}

pub(super) fn repair_linear_no_toc_targets(
    opf: &str,
    unpacked_dir: &Path,
    opf_parent: &str,
    manifest: &[OpfManifestItem],
    spine: &[OpfSpineItem],
    toc_target_abs_paths: &[String],
) -> Option<String> {
    let manifest_by_abs_path = manifest
        .iter()
        .filter(|item| is_html_manifest_item(item))
        .map(|item| {
            let abs_path = normalize_zip_path(join_zip_path(opf_parent, &item.href));
            (percent_decode_zip_path(&abs_path), item)
        })
        .collect::<HashMap<_, _>>();
    let spine_by_id = spine
        .iter()
        .map(|item| (item.idref.as_str(), item))
        .collect::<HashMap<_, _>>();

    let mut target_ids = Vec::new();
    let mut seen_ids = HashSet::new();
    for abs_path in toc_target_abs_paths {
        let decoded_abs_path = percent_decode_zip_path(abs_path);
        let Some(item) = manifest_by_abs_path.get(&decoded_abs_path) else {
            continue;
        };
        let Some(spine_item) = spine_by_id.get(item.id.as_str()) else {
            continue;
        };
        if !spine_item_is_linear_no(spine_item) || !seen_ids.insert(item.id.clone()) {
            continue;
        }
        if !unpacked_resource_path(unpacked_dir, abs_path).exists() {
            continue;
        }

        target_ids.push(item.id.clone());
    }

    if target_ids.is_empty() {
        return None;
    }

    Some(set_spine_itemrefs_linear_yes(opf, &target_ids))
}

pub(super) fn repair_missing_spine_nav_targets(
    opf: &str,
    unpacked_dir: &Path,
    opf_parent: &str,
    manifest: &[OpfManifestItem],
    spine: &[OpfSpineItem],
    ncx_xml: &str,
    ncx_parent: &str,
) -> Option<String> {
    let spine_ids = spine.iter().map(|item| item.idref.as_str()).collect::<HashSet<_>>();
    let manifest_by_id = manifest
        .iter()
        .map(|item| (item.id.as_str(), item))
        .collect::<HashMap<_, _>>();
    let readable_html_spine_count = spine
        .iter()
        .filter(|spine_item| !spine_item_is_linear_no(spine_item))
        .filter_map(|spine_item| manifest_by_id.get(spine_item.idref.as_str()))
        .filter(|item| is_html_manifest_item(item))
        .count();

    let manifest_by_abs_path = manifest
        .iter()
        .filter(|item| is_html_manifest_item(item))
        .map(|item| {
            let abs_path = normalize_zip_path(join_zip_path(opf_parent, &item.href));
            (percent_decode_zip_path(&abs_path), item)
        })
        .collect::<HashMap<_, _>>();

    let mut missing_ids = Vec::new();
    let mut seen_ids = HashSet::new();
    for path in ncx_content_paths(ncx_xml) {
        let abs_path = normalize_zip_path(join_zip_path(ncx_parent, &path));
        let decoded_abs_path = percent_decode_zip_path(&abs_path);
        let Some(item) = manifest_by_abs_path.get(&decoded_abs_path) else {
            continue;
        };
        if spine_ids.contains(item.id.as_str()) || !seen_ids.insert(item.id.clone()) {
            continue;
        }
        if !unpacked_resource_path(unpacked_dir, &abs_path).exists() {
            continue;
        }

        missing_ids.push(item.id.clone());
    }

    // This repair is only for converter-broken packages where the navigation
    // clearly points at real chapter documents but the spine contains only
    // cover/toc-like entries. A few missing nav targets in an otherwise full
    // spine are usually intentional non-linear resources, so leave them alone.
    if missing_ids.len() < EPUB_MISSING_SPINE_MIN_NAV_TARGETS {
        return None;
    }
    if readable_html_spine_count > EPUB_MISSING_SPINE_MAX_SMALL_READABLE_SPINE
        && missing_ids.len() <= readable_html_spine_count.saturating_mul(2)
    {
        return None;
    }

    append_spine_itemrefs(opf, &missing_ids)
}

pub(super) fn set_spine_itemrefs_linear_yes(opf: &str, idrefs: &[String]) -> String {
    let mut updated = opf.to_string();
    for idref in idrefs {
        let Some((start, end)) = find_xml_start_tag_range(&updated, "itemref", "idref", idref) else {
            continue;
        };
        let replacement = set_xml_start_tag_attr(&updated[start..end], "linear", "yes");
        updated.replace_range(start..end, &replacement);
    }

    updated
}

pub(super) fn set_xml_start_tag_attr(tag: &str, attr_name: &str, attr_value: &str) -> String {
    let pattern = format!(r#"(?is)\b{}\s*=\s*['"][^'"]*['"]"#, regex::escape(attr_name));
    if let Ok(regex) = Regex::new(&pattern)
        && let Some(match_) = regex.find(tag)
    {
        let mut updated = String::with_capacity(tag.len() + attr_value.len());
        updated.push_str(&tag[..match_.start()]);
        updated.push_str(attr_name);
        updated.push_str(r#"=""#);
        updated.push_str(&escape_xml_attr_local(attr_value));
        updated.push('"');
        updated.push_str(&tag[match_.end()..]);
        return updated;
    }

    let Some(end) = tag.rfind('>') else {
        return tag.to_string();
    };
    let insert_at = if tag[..end].trim_end().ends_with('/') {
        tag[..end].rfind('/').unwrap_or(end)
    } else {
        end
    };
    let mut updated = String::with_capacity(tag.len() + attr_name.len() + attr_value.len() + 4);
    updated.push_str(&tag[..insert_at]);
    if !updated.ends_with(char::is_whitespace) {
        updated.push(' ');
    }
    updated.push_str(attr_name);
    updated.push_str(r#"=""#);
    updated.push_str(&escape_xml_attr_local(attr_value));
    updated.push('"');
    updated.push_str(&tag[insert_at..]);
    updated
}

pub(super) fn spine_item_is_linear_no(item: &OpfSpineItem) -> bool {
    item.linear
        .as_deref()
        .is_some_and(|value| value.eq_ignore_ascii_case("no"))
}

fn nav_toc_content(nav: &str) -> Option<&str> {
    static NAV_START_REGEX: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?is)<nav\b[^>]*>"#).expect("valid nav start regex"));
    static TYPE_REGEX: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?is)\b(?:epub:)?type\s*=\s*['"]([^'"]*)['"]"#).expect("valid nav type regex"));

    let start_match = NAV_START_REGEX.find_iter(nav).find(|nav_match| {
        TYPE_REGEX
            .captures(nav_match.as_str())
            .and_then(|captures| captures.get(1))
            .is_some_and(|types| types.as_str().split_whitespace().any(|value| value == "toc"))
    })?;
    let content_start = start_match.end();
    let content_end = nav[content_start..]
        .to_ascii_lowercase()
        .find("</nav>")
        .map(|index| content_start + index)
        .unwrap_or(nav.len());

    Some(&nav[content_start..content_end])
}

pub(super) fn html_href_paths(html: &str) -> Vec<String> {
    html_hrefs(html)
        .iter()
        .filter_map(|href| normalize_local_href_path(href))
        .collect()
}

fn html_hrefs(html: &str) -> Vec<String> {
    static HREF_REGEX: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?is)<a\b[^>]*\bhref\s*=\s*['"]([^'"]+)['"][^>]*>"#).expect("valid HTML href regex")
    });

    HREF_REGEX
        .captures_iter(html)
        .filter_map(|captures| captures.get(1).map(|match_| match_.as_str().to_string()))
        .collect()
}

pub(super) fn normalize_local_href_path(href: &str) -> Option<String> {
    let (path, _) = split_href_fragment(href.trim());
    if path.is_empty() || is_absolute_url(&path) {
        return None;
    }

    Some(path)
}

pub(super) fn ncx_content_paths(ncx: &str) -> Vec<String> {
    NCX_CONTENT_REGEX
        .captures_iter(ncx)
        .filter_map(|captures| {
            let raw_src = captures.get(1)?.as_str();
            let (path, _) = split_href_fragment(raw_src);
            (!path.is_empty()).then_some(path)
        })
        .collect()
}

pub(super) fn append_spine_itemrefs(opf: &str, idrefs: &[String]) -> Option<String> {
    let lower = opf.to_ascii_lowercase();
    let spine_close = lower.find("</spine>")?;
    let indent = spine_itemref_insert_indent(opf, spine_close);
    let mut insertion = String::new();
    if !opf[..spine_close].ends_with('\n') {
        insertion.push('\n');
    }
    for idref in idrefs {
        insertion.push_str(&indent);
        insertion.push_str(r#"<itemref idref=""#);
        insertion.push_str(&escape_xml_attr_local(idref));
        insertion.push_str(r#""/>"#);
        insertion.push('\n');
    }

    let mut updated = String::with_capacity(opf.len() + insertion.len());
    updated.push_str(&opf[..spine_close]);
    updated.push_str(&insertion);
    updated.push_str(&opf[spine_close..]);
    Some(updated)
}

pub(super) fn spine_itemref_insert_indent(opf: &str, spine_close: usize) -> String {
    let lower = opf[..spine_close].to_ascii_lowercase();
    if let Some(itemref_start) = lower.rfind("<itemref") {
        let indent = line_indent_before(opf, itemref_start);
        if !indent.is_empty() {
            return indent.to_string();
        }
    }

    let spine_indent = line_indent_before(opf, spine_close);
    if spine_indent.is_empty() {
        String::new()
    } else {
        format!("{spine_indent}  ")
    }
}

fn navigation_references(hrefs: Vec<String>) -> Vec<NavigationReference> {
    hrefs
        .into_iter()
        .filter_map(|href| {
            let path = normalize_local_href_path(&href)?;
            let (_, fragment) = split_href_fragment(href.trim());
            if fragment.is_empty() {
                return None;
            }
            Some(NavigationReference { path, fragment })
        })
        .collect()
}

pub(super) fn split_href_fragment(href: &str) -> (String, String) {
    href.split_once('#')
        .map(|(path, fragment)| (path.to_string(), fragment.to_string()))
        .unwrap_or_else(|| (href.to_string(), String::new()))
}

pub(super) fn unpacked_resource_path(unpacked_dir: &Path, zip_path: &str) -> PathBuf {
    unpacked_dir.join(zip_path.replace('/', std::path::MAIN_SEPARATOR_STR))
}

pub(super) fn plan_split_section(
    xhtml: &str,
    item: &OpfManifestItem,
    section_abs_path: &str,
    mut protected: Vec<(Vec<usize>, Vec<usize>)>,
    section_refs: &[NavigationReference],
    opf_parent: &str,
    used_ids: &HashSet<String>,
) -> Option<SplitSection> {
    // Text siblings have their own CFI numbering. Keep their parent intact, including
    // all descendants up to the next sibling. An empty path protects the whole body.
    for (_, end) in &mut protected {
        *end.last_mut()? += 1;
    }
    let (body_start, body_end) = local_body_content_range(xhtml)?;
    let anchor_split_points = collect_anchor_split_points(xhtml, body_start, body_end)?;
    let mut anchor_positions = Vec::new();

    for reference in section_refs {
        let fragment = percent_decode_path(&reference.fragment);
        anchor_positions.push(anchor_split_points.get(&fragment)?.clone());
    }

    anchor_positions.sort_by_key(|point| point.split_start_position);
    anchor_positions.dedup_by_key(|point| point.split_start_position);

    let prefix = &xhtml[..body_start];
    let suffix = &xhtml[body_end..];
    let mut split_starts = Vec::with_capacity(anchor_positions.len());
    split_starts.push(AnchorSplitPoint {
        path: Vec::new(),
        anchor_position: body_start,
        split_start_position: body_start,
        open_ancestors: Vec::new(),
    });
    // A cut at the start of the first element or after the last one is safe.
    protected.sort_unstable();
    let mut ranges = protected.into_iter().peekable();
    let mut end = Vec::new();
    for point in anchor_positions.into_iter().skip(1) {
        while let Some((_, last)) = ranges.next_if(|(first, _)| *first < point.path) {
            end = end.max(last);
        }
        if point.path >= end {
            split_starts.push(point);
        }
    }
    if split_starts.len() < EPUB_SECTION_SPLIT_MIN_NAV_POINTS {
        return None;
    }
    let stem = item
        .href
        .rsplit_once('.')
        .map(|(stem, _)| stem)
        .unwrap_or(item.href.as_str());
    let extension = extension_from_path(&item.href);
    let extension = if extension.is_empty() {
        "xhtml".to_string()
    } else {
        extension
    };

    let mut split_items = Vec::new();
    for (index, start) in split_starts.iter().enumerate() {
        let end = split_starts
            .get(index + 1)
            .map(|split_start| split_start.split_start_position)
            .unwrap_or(body_end);
        if start.split_start_position >= end || start.open_ancestors.len() > 128 {
            return None;
        }

        let href = format!("{stem}-flow-split-{index:04}.{extension}", index = index + 1);
        let id = unique_split_id(&item.id, index + 1, used_ids);
        let abs_path = normalize_zip_path(join_zip_path(opf_parent, &href));
        let close_ancestors = split_starts
            .get(index + 1)
            .map(|split_start| split_start.open_ancestors.as_slice())
            .unwrap_or(&[]);
        let synthetic_open_len = start
            .open_ancestors
            .iter()
            .map(|ancestor| ancestor.open_tag.len())
            .sum::<usize>();
        let synthetic_close_len = close_ancestors
            .iter()
            .map(|ancestor| ancestor.name.len() + 3)
            .sum::<usize>();
        let mut content = String::with_capacity(
            prefix.len() + synthetic_open_len + (end - start.split_start_position) + synthetic_close_len + suffix.len(),
        );
        content.push_str(prefix);
        for ancestor in &start.open_ancestors {
            content.push_str(&ancestor.open_tag);
        }
        content.push_str(&xhtml[start.split_start_position..end]);
        for ancestor in close_ancestors.iter().rev() {
            content.push_str("</");
            content.push_str(&ancestor.name);
            content.push('>');
        }
        content.push_str(suffix);

        split_items.push(SplitItem {
            start: start.path.clone(),
            id,
            href,
            abs_path,
            content,
        });
    }

    let mut all_link_targets = Vec::new();
    for (fragment, split_point) in &anchor_split_points {
        let split_index =
            split_starts.partition_point(|start| start.split_start_position <= split_point.anchor_position) - 1;
        let split = split_items.get(split_index)?;
        all_link_targets.push((fragment.clone(), split.abs_path.clone()));
    }

    rewrite_split_item_links(&mut split_items, section_abs_path, opf_parent, &all_link_targets);

    Some(SplitSection {
        original_id: item.id.clone(),
        original_abs_path: section_abs_path.to_string(),
        link_targets: all_link_targets,
        split_items,
    })
}

pub(super) fn rewrite_split_item_links(
    split_items: &mut [SplitItem],
    section_abs_path: &str,
    opf_parent: &str,
    link_targets: &[(String, String)],
) {
    let section_file_name = section_abs_path
        .rsplit_once('/')
        .map(|(_, name)| name)
        .unwrap_or(section_abs_path);

    let original_opf_relative = relative_zip_path(opf_parent, section_abs_path);
    let mut cached_parent = None;
    let mut replacements = HashMap::new();
    for item in split_items {
        let item_parent = parent_zip_path(&item.abs_path);
        if cached_parent.as_deref() != Some(item_parent) {
            replacements.clear();
            let original_relative = relative_zip_path(item_parent, section_abs_path);
            for (fragment, target_abs_path) in link_targets {
                let target = format!("{}#{}", relative_zip_path(item_parent, target_abs_path), fragment);
                for key in [
                    format!("{original_relative}#{fragment}"),
                    format!("{original_opf_relative}#{fragment}"),
                    format!("{section_file_name}#{fragment}"),
                    format!("./{section_file_name}#{fragment}"),
                    format!("#{fragment}"),
                ] {
                    replacements.insert(key, (target.clone(), target_abs_path.as_str()));
                }
            }
            cached_parent = Some(item_parent.to_string());
        }

        // The source anchor map has unique fragments. Keep same-file hash links local.
        item.content = replace_quoted_values_with(&item.content, |value| {
            replacements.get(value).and_then(|(target, target_path)| {
                (!(value.starts_with('#') && *target_path == item.abs_path)).then_some(target.as_str())
            })
        });
    }
}

pub(super) fn collect_anchor_split_points(
    xhtml: &str,
    body_start: usize,
    body_end: usize,
) -> Option<HashMap<String, AnchorSplitPoint>> {
    // Markup inside comments and CDATA must not count as element siblings.
    static TAG_REGEX: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?is)<!--.*?-->|<!\[CDATA\[.*?\]\]>|<[^>]+>"#).expect("valid tag regex"));
    static ANCHOR_REGEX: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?is)(?:\bid\s*=\s*["']([^"']+)["']|\bname\s*=\s*["']([^"']+)["'])"#).expect("valid anchor regex")
    });
    let mut anchors = HashMap::new();
    let mut stack: Vec<OpenElement> = Vec::new();
    let mut body_children = 0;

    for tag_match in TAG_REGEX.find_iter(&xhtml[body_start..body_end]) {
        let tag = tag_match.as_str();
        let tag_start = body_start + tag_match.start();
        let trimmed = tag.trim_start();
        if is_ignored_split_tag(trimmed) {
            continue;
        }

        if trimmed.starts_with("</") {
            if let Some(name) = xml_tag_name(trimmed) {
                let name = name.to_ascii_lowercase();
                if let Some(index) = stack
                    .iter()
                    .rposition(|element| element.name.eq_ignore_ascii_case(&name))
                {
                    stack.truncate(index);
                }
            }
            continue;
        }

        let Some(name) = xml_tag_name(trimmed) else {
            continue;
        };
        let name = name.to_ascii_lowercase();
        *stack
            .last_mut()
            .map_or(&mut body_children, |parent| &mut parent.children) += 1;
        let current = OpenElement {
            children: 0,
            name: name.clone(),
            open_tag: tag.to_string(),
            start: tag_start,
        };

        if let Some(captures) = ANCHOR_REGEX.captures(tag)
            && let Some(anchor) = captures.get(1).or_else(|| captures.get(2))
        {
            let (split_start_position, open_ancestors) = split_boundary_for_anchor(&stack, &current);
            anchors.entry(anchor.as_str().to_string()).or_insert(AnchorSplitPoint {
                path: std::iter::once(body_children - 1)
                    .chain(open_ancestors.iter().map(|parent| parent.children - 1))
                    .collect(),
                anchor_position: tag_start,
                split_start_position,
                open_ancestors,
            });
        }

        if !is_self_closing_split_tag(trimmed, &name) {
            stack.push(current);
        }
    }

    Some(anchors)
}

pub(super) fn split_boundary_for_anchor(stack: &[OpenElement], current: &OpenElement) -> (usize, Vec<OpenElement>) {
    if let Some(parent_index) = stack
        .iter()
        .rposition(|element| is_split_container_tag(&element.name) && is_split_text_block_tag(&current.name))
    {
        return (stack[parent_index].start, stack[..parent_index].to_vec());
    }

    if is_split_block_tag(&current.name) {
        return (current.start, stack.to_vec());
    }

    if let Some(parent_index) = stack.iter().rposition(|element| is_split_block_tag(&element.name)) {
        return (stack[parent_index].start, stack[..parent_index].to_vec());
    }

    (current.start, stack.to_vec())
}

pub(super) fn is_ignored_split_tag(tag: &str) -> bool {
    tag.starts_with("<!--")
        || tag.starts_with("<!")
        || tag.starts_with("<?")
        || tag.starts_with("</!")
        || tag.starts_with("</?")
}

pub(super) fn xml_tag_name(tag: &str) -> Option<String> {
    let tag = tag.trim_start_matches('<').trim_start_matches('/');
    let name = tag
        .chars()
        .take_while(|character| character.is_ascii_alphanumeric() || matches!(*character, '_' | '-' | ':' | '.'))
        .collect::<String>();
    (!name.is_empty()).then_some(name)
}

pub(super) fn is_self_closing_split_tag(tag: &str, name: &str) -> bool {
    tag.trim_end().ends_with("/>")
        || matches!(
            name,
            "area"
                | "base"
                | "br"
                | "col"
                | "embed"
                | "hr"
                | "img"
                | "input"
                | "link"
                | "meta"
                | "param"
                | "source"
                | "track"
                | "wbr"
        )
}

pub(super) fn is_split_text_block_tag(name: &str) -> bool {
    matches!(
        name,
        "p" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "dt" | "dd" | "figcaption"
    )
}

pub(super) fn is_split_container_tag(name: &str) -> bool {
    matches!(
        name,
        "div" | "section" | "article" | "main" | "nav" | "aside" | "blockquote" | "figure" | "li" | "td" | "th"
    )
}

pub(super) fn is_split_block_tag(name: &str) -> bool {
    is_split_text_block_tag(name)
        || is_split_container_tag(name)
        || matches!(name, "table" | "ul" | "ol" | "dl" | "pre")
}

#[cfg(test)]
pub(super) fn collect_anchor_starts(xhtml: &str, body_start: usize, body_end: usize) -> Option<HashMap<String, usize>> {
    let regex = Regex::new(r#"(?is)<[^>]+(?:\bid\s*=\s*["']([^"']+)["']|\bname\s*=\s*["']([^"']+)["'])[^>]*>"#).ok()?;
    let mut anchors = HashMap::new();

    for captures in regex.captures_iter(&xhtml[body_start..body_end]) {
        let Some(match_) = captures.get(0) else {
            continue;
        };
        let Some(anchor) = captures.get(1).or_else(|| captures.get(2)) else {
            continue;
        };
        anchors
            .entry(anchor.as_str().to_string())
            .or_insert(body_start + match_.start());
    }

    Some(anchors)
}

pub(super) fn unique_split_id(original_id: &str, index: usize, used_ids: &HashSet<String>) -> String {
    let base = original_id
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '_' | '-' | '.') {
                character
            } else {
                '_'
            }
        })
        .collect::<String>();
    let mut id = format!("{base}_flow_split_{index:04}");
    let mut suffix = 1usize;
    while used_ids.contains(&id) {
        id = format!("{base}_flow_split_{index:04}_{suffix}");
        suffix += 1;
    }
    id
}

pub(in crate::storage) fn relative_zip_path(from_parent: &str, target: &str) -> String {
    let from = from_parent
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect::<Vec<_>>();
    let target_parts = target
        .split('/')
        .filter(|segment| !segment.is_empty())
        .collect::<Vec<_>>();
    let mut common = 0usize;
    while common < from.len() && common < target_parts.len() && from[common] == target_parts[common] {
        common += 1;
    }

    let mut relative = Vec::new();
    relative.extend(std::iter::repeat_n("..", from.len() - common));
    relative.extend(target_parts.iter().skip(common).copied());
    relative.join("/")
}

fn replace_split_opf_items(doc: &roxmltree::Document, splits: &[SplitSection]) -> Result<String, String> {
    let opf = doc.input_text();
    let by_id = splits
        .iter()
        .map(|split| (split.original_id.as_str(), split))
        .collect::<HashMap<_, _>>();
    let mut manifest = HashSet::new();
    let mut spine = HashSet::new();
    let mut updated = String::with_capacity(opf.len());
    let mut cursor = 0;
    // Use the full element range for both self-closing and paired XML tags.
    for parent in doc.root_element().children().filter(|node| node.is_element()) {
        let (tag, attr) = match parent.tag_name().name() {
            "manifest" => ("item", "id"),
            "spine" => ("itemref", "idref"),
            _ => continue,
        };
        for node in parent.children().filter(|node| node.has_tag_name(tag)) {
            let Some(split) = node.attribute(attr).and_then(|id| by_id.get(id)) else {
                continue;
            };
            let range = node.range();
            let before = &opf[cursor..range.start];
            updated.push_str(before);
            let indent = line_indent_before(before, before.len());
            let name = opf[range.start + 1..range.end]
                .split_ascii_whitespace()
                .next()
                .unwrap_or(tag);
            for (i, item) in split.split_items.iter().enumerate() {
                if i > 0 {
                    updated.push('\n');
                    updated.push_str(indent);
                }
                let id = escape_xml_attr_local(&item.id);
                if tag == "item" {
                    updated.push_str(&format!(
                        r#"<{name} id="{id}" href="{}" media-type="application/xhtml+xml"/>"#,
                        escape_xml_attr_local(&item.href)
                    ));
                } else {
                    updated.push_str(&format!(r#"<{name} idref="{id}"/>"#));
                }
            }
            if tag == "item" {
                manifest.insert(&split.original_id);
            } else {
                spine.insert(&split.original_id);
            }
            cursor = range.end;
        }
    }
    if manifest.len() != by_id.len() || spine.len() != by_id.len() {
        return Err("Missing EPUB manifest or spine entry for a split chapter".into());
    }
    updated.push_str(&opf[cursor..]);
    Ok(updated)
}

pub(super) fn find_xml_start_tag_range(
    xml: &str,
    tag: &str,
    attr_name: &str,
    attr_value: &str,
) -> Option<(usize, usize)> {
    let lower = xml.to_ascii_lowercase();
    let needle = format!("<{}", tag.to_ascii_lowercase());
    let pattern = format!(
        r#"(?is)\b{}\s*=\s*['"]{}['"]"#,
        regex::escape(attr_name),
        regex::escape(attr_value)
    );
    let attr_regex = Regex::new(&pattern).ok()?;
    let mut cursor = 0usize;
    while let Some(relative_start) = lower[cursor..].find(&needle) {
        let start = cursor + relative_start;
        let after_tag = start + needle.len();
        let next = lower[after_tag..].chars().next();
        if next.is_some_and(|character| !(character.is_whitespace() || character == '>' || character == '/')) {
            cursor = after_tag;
            continue;
        }

        let end = lower[start..].find('>')? + start + 1;
        let tag_xml = &xml[start..end];
        if attr_regex.is_match(tag_xml) {
            return Some((start, end));
        }
        cursor = end;
    }

    None
}

pub(super) fn line_indent_before(text: &str, index: usize) -> &str {
    let line_start = text[..index].rfind('\n').map(|index| index + 1).unwrap_or(0);
    let indent = &text[line_start..index];
    if indent.chars().all(|character| character.is_ascii_whitespace()) {
        indent
    } else {
        ""
    }
}

pub(super) fn escape_xml_attr_local(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

pub(super) fn replace_quoted_values_by_lookup(text: &str, replacements: &HashMap<String, String>) -> String {
    if replacements.is_empty() {
        return text.to_string();
    }

    replace_quoted_values_with(text, |value| replacements.get(value).map(String::as_str))
}

fn replace_quoted_values_with<'a>(text: &str, mut lookup: impl FnMut(&str) -> Option<&'a str>) -> String {
    let bytes = text.as_bytes();
    let mut cursor = 0usize;
    let mut last_written = 0usize;
    let mut updated = String::new();

    while cursor < bytes.len() {
        let quote = bytes[cursor];
        if quote != b'"' && quote != b'\'' {
            cursor += 1;
            continue;
        }

        let value_start = cursor + 1;
        let mut value_end = value_start;
        while value_end < bytes.len() && bytes[value_end] != quote {
            value_end += 1;
        }
        if value_end >= bytes.len() {
            break;
        }

        let value = &text[value_start..value_end];
        if let Some(replacement) = lookup(value) {
            updated.push_str(&text[last_written..value_start]);
            updated.push_str(replacement);
            last_written = value_end;
        }

        cursor = value_end + 1;
    }

    if updated.is_empty() {
        return text.to_string();
    }

    updated.push_str(&text[last_written..]);
    updated
}

pub(super) fn rewrite_current_package_html_links(
    unpacked_dir: &Path,
    split_sections: &[SplitSection],
) -> Result<(), String> {
    let removed_paths = split_sections
        .iter()
        .map(|split| split.original_abs_path.clone())
        .collect::<HashSet<_>>();
    let mut cached_parent = None;
    let mut replacements = HashMap::new();

    for path in collect_unpacked_html_files(unpacked_dir)? {
        let relative = path
            .strip_prefix(unpacked_dir)
            .map_err(|error| error.to_string())?
            .to_string_lossy()
            .replace('\\', "/");
        if removed_paths.contains(&relative) {
            continue;
        }

        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let parent = parent_zip_path(&relative);
        if cached_parent.as_deref() != Some(parent) {
            populate_current_package_link_replacements(parent, split_sections, &mut replacements);
            cached_parent = Some(parent.to_string());
        }
        let updated = replace_quoted_values_by_lookup(&text, &replacements);
        if updated != text {
            fs::write(path, updated).map_err(|error| error.to_string())?;
        }
    }

    Ok(())
}

pub(super) fn rewrite_current_package_link_values(
    text: &str,
    current_parent: &str,
    split_sections: &[SplitSection],
) -> String {
    let mut replacements = HashMap::new();
    populate_current_package_link_replacements(current_parent, split_sections, &mut replacements);
    replace_quoted_values_by_lookup(text, &replacements)
}

fn split_link_targets(splits: &[SplitSection]) -> HashMap<String, &str> {
    let mut targets = HashMap::new();
    for split in splits {
        let original = percent_decode_zip_path(&split.original_abs_path);
        if let Some(first) = split.split_items.first() {
            targets.insert(original.clone(), first.abs_path.as_str());
        }
        for (fragment, target) in &split.link_targets {
            targets.insert(format!("{original}#{fragment}"), target.as_str());
        }
    }
    targets
}

fn rewrite_split_links<'a>(text: &'a str, parent: &str, targets: &HashMap<String, &str>) -> Cow<'a, str> {
    static LINK_REGEX: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?is)\s(?:xlink:)?(?:href|src)\s*=\s*['"]([^'"]+)['"]"#).expect("valid split link regex")
    });
    let mut updated = String::new();
    let mut cursor = 0;
    for capture in LINK_REGEX.captures_iter(text) {
        let value = capture.get(1).unwrap();
        let (path, fragment) = split_href_fragment(value.as_str());
        if path.is_empty() || path.starts_with("//") || is_absolute_url(&path) {
            continue;
        }
        // Resolve from the linking file. Different directories may contain the same filename.
        let mut key = percent_decode_zip_path(&normalize_zip_path(join_zip_path(parent, &path)));
        if !fragment.is_empty() {
            key.push('#');
            key.push_str(&percent_decode_path(&fragment));
        }
        let Some(target) = targets.get(&key) else {
            continue;
        };
        updated.push_str(&text[cursor..value.start()]);
        updated.push_str(&escape_xml_attr_local(&relative_zip_path(parent, target)));
        // Only replace the path, preserving the author's fragment encoding.
        cursor = value.start() + path.len();
    }
    if cursor == 0 {
        return Cow::Borrowed(text);
    }
    updated.push_str(&text[cursor..]);
    Cow::Owned(updated)
}

fn populate_current_package_link_replacements(
    current_parent: &str,
    split_sections: &[SplitSection],
    replacements: &mut HashMap<String, String>,
) {
    replacements.clear();
    for split in split_sections {
        let original_relative = relative_zip_path(current_parent, &split.original_abs_path);
        let section_file_name = split
            .original_abs_path
            .rsplit_once('/')
            .map(|(_, name)| name)
            .unwrap_or(split.original_abs_path.as_str());

        if let Some(first_split) = split.split_items.first() {
            let target = relative_zip_path(current_parent, &first_split.abs_path);
            replacements.insert(original_relative.clone(), target.clone());
            replacements.insert(section_file_name.to_string(), target.clone());
            replacements.insert(format!("./{section_file_name}"), target);
        }

        for (fragment, target_abs_path) in &split.link_targets {
            let target = format!("{}#{}", relative_zip_path(current_parent, target_abs_path), fragment);
            replacements.insert(format!("{original_relative}#{fragment}"), target.clone());
            replacements.insert(format!("{section_file_name}#{fragment}"), target.clone());
            replacements.insert(format!("./{section_file_name}#{fragment}"), target);
        }
    }
}

pub(super) fn collect_unpacked_html_files(root: &Path) -> Result<Vec<PathBuf>, String> {
    let mut files = Vec::new();
    collect_unpacked_html_files_into(root, &mut files)?;
    files.sort();
    Ok(files)
}

pub(super) fn collect_unpacked_html_files_into(dir: &Path, files: &mut Vec<PathBuf>) -> Result<(), String> {
    for entry in fs::read_dir(dir).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        if path.is_dir() {
            collect_unpacked_html_files_into(&path, files)?;
            continue;
        }

        let extension = path
            .extension()
            .and_then(|extension| extension.to_str())
            .map(|extension| extension.to_ascii_lowercase());
        if matches!(extension.as_deref(), Some("html" | "htm" | "xhtml")) {
            files.push(path);
        }
    }

    Ok(())
}
