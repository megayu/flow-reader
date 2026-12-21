use std::{
    fs,
    io::{Read, Seek},
    path::{Component, Path, PathBuf},
};

use zip::ZipArchive;

use super::{
    epub_import::access::{EPUB_SEARCH_DOCUMENT_READ_LIMIT, EPUB_XML_READ_LIMIT, read_bounded_bytes},
    text_import::decode_text_bytes,
};

pub(super) trait PublicationSource {
    fn read_bytes(&mut self, path: &str, limit: u64, description: &str) -> Result<Vec<u8>, String>;
    fn byte_length(&mut self, path: &str) -> Result<u64, String>;

    fn read_xml(&mut self, path: &str) -> Result<String, String> {
        self.read_bytes(path, EPUB_XML_READ_LIMIT, "EPUB XML entry")
            .map(decode_publication_text)
    }

    fn read_document(&mut self, path: &str) -> Result<String, String> {
        let bytes = self.read_bytes(path, EPUB_SEARCH_DOCUMENT_READ_LIMIT, "EPUB derived-cache document")?;
        Ok(decode_publication_text(bytes))
    }
}

fn decode_publication_text(bytes: Vec<u8>) -> String {
    match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(error) => decode_text_bytes(error.as_bytes(), None).text,
    }
}

pub(super) struct UnpackedPublicationSource<'a> {
    root: &'a Path,
}

impl<'a> UnpackedPublicationSource<'a> {
    pub(super) fn new(root: &'a Path) -> Self {
        Self { root }
    }
}

impl PublicationSource for UnpackedPublicationSource<'_> {
    fn read_bytes(&mut self, path: &str, limit: u64, description: &str) -> Result<Vec<u8>, String> {
        let file =
            fs::File::open(resolve_unpacked_publication_path(self.root, path)?).map_err(|error| error.to_string())?;
        read_bounded_bytes(file, limit, description)
    }

    fn byte_length(&mut self, path: &str) -> Result<u64, String> {
        fs::metadata(resolve_unpacked_publication_path(self.root, path)?)
            .map(|metadata| metadata.len())
            .map_err(|error| error.to_string())
    }
}

pub(super) struct ArchivePublicationSource<R: Read + Seek> {
    archive: ZipArchive<R>,
}

impl<R: Read + Seek> ArchivePublicationSource<R> {
    pub(super) fn new(archive: ZipArchive<R>) -> Self {
        Self { archive }
    }
}

impl<R: Read + Seek> PublicationSource for ArchivePublicationSource<R> {
    fn read_bytes(&mut self, path: &str, limit: u64, description: &str) -> Result<Vec<u8>, String> {
        let mut last_error = "EPUB entry not found".to_string();
        for candidate in zip_path_candidates(path) {
            let entry = self
                .archive
                .index_for_name_raw(candidate.as_bytes())
                .ok_or(zip::result::ZipError::FileNotFound)
                .and_then(|index| self.archive.by_index(index));
            match entry {
                Ok(file) => return read_bounded_bytes(file, limit, description),
                Err(error) => last_error = error.to_string(),
            }
        }
        Err(last_error)
    }

    fn byte_length(&mut self, path: &str) -> Result<u64, String> {
        let mut last_error = "EPUB entry not found".to_string();
        for candidate in zip_path_candidates(path) {
            let entry = self
                .archive
                .index_for_name_raw(candidate.as_bytes())
                .ok_or(zip::result::ZipError::FileNotFound)
                .and_then(|index| self.archive.by_index_data(index));
            match entry {
                Ok(entry) => return Ok(entry.size()),
                Err(error) => last_error = error.to_string(),
            }
        }
        Err(last_error)
    }
}

pub(super) fn read_package_document(source: &mut impl PublicationSource) -> Result<(String, String), String> {
    let container = source.read_xml("META-INF/container.xml")?;
    let container_doc = roxmltree::Document::parse(&container).map_err(|error| error.to_string())?;
    let opf_path = container_doc
        .descendants()
        .find(|node| node.has_tag_name("rootfile"))
        .and_then(|node| node.attribute("full-path"))
        .map(|path| normalize_zip_path(path.replace('\\', "/")))
        .filter(|path| !path.is_empty())
        .ok_or_else(|| "EPUB container has no rootfile".to_string())?;
    let opf = source.read_xml(&opf_path)?;
    Ok((opf_path, opf))
}

pub(super) fn image_candidates(opf_path: &str, opf: &str, source: &mut impl PublicationSource) -> Vec<String> {
    let Ok(doc) = roxmltree::Document::parse(opf) else {
        return Vec::new();
    };
    let Some(manifest) = doc.descendants().find(|node| node.has_tag_name("manifest")) else {
        return Vec::new();
    };
    let mut seen = std::collections::HashSet::new();
    manifest
        .children()
        .filter(|item| item.has_tag_name("item"))
        .filter_map(|item| {
            let href = item.attribute("href")?.split(['?', '#']).next()?.replace('\\', "/");
            if href.is_empty() || href.contains(':') || href.starts_with("//") {
                return None;
            }
            let path = normalize_zip_path(join_zip_path(parent_zip_path(opf_path), &href));
            let decoded = percent_decode_zip_path(&path);
            let extension = decoded.rsplit_once('.')?.1.to_ascii_lowercase();
            if !matches!(
                extension.as_str(),
                "png" | "jpg" | "jpeg" | "jpe" | "gif" | "webp" | "avif" | "bmp"
            ) || !seen.insert(decoded.clone())
            {
                return None;
            }
            const MIN_BYTES: u64 = 11 * 256 * 1024;
            const MAX_BYTES: u64 = 16 * 1024 * 1024;
            let bytes = source.byte_length(&path).ok()?;
            (MIN_BYTES..=MAX_BYTES).contains(&bytes).then_some(decoded)
        })
        .collect()
}

pub(super) fn parent_zip_path(path: &str) -> &str {
    path.rsplit_once('/').map(|(parent, _)| parent).unwrap_or("")
}

pub(super) fn join_zip_path(parent: &str, child: &str) -> String {
    if parent.is_empty() || child.starts_with('/') {
        child.trim_start_matches('/').to_string()
    } else {
        format!("{parent}/{child}")
    }
}

pub(super) fn normalize_zip_path(path: String) -> String {
    normalize_segments(&path, false)
}

// An OPF-relative href can refer to siblings of the package directory.
pub(super) fn normalize_relative_href(path: String) -> String {
    normalize_segments(&path, true)
}

fn normalize_segments(path: &str, relative: bool) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." if relative && parts.last().is_none_or(|part| *part == "..") => parts.push(part),
            ".." => {
                parts.pop();
            }
            _ => parts.push(part),
        }
    }
    parts.join("/")
}

pub(super) fn href_without_fragment(href: &str) -> &str {
    href.split_once('#').map(|(path, _)| path).unwrap_or(href)
}

pub(super) fn percent_decode_path(value: &str) -> String {
    String::from_utf8_lossy(&percent_decode_bytes(value, true)).into_owned()
}

pub(super) fn zip_path_candidates(path: &str) -> Vec<String> {
    let decoded = percent_decode_zip_path(path);
    if decoded == path {
        vec![path.to_string()]
    } else {
        vec![path.to_string(), decoded]
    }
}

pub(super) fn percent_decode_zip_path(path: &str) -> String {
    path.split('/')
        .map(|segment| String::from_utf8(percent_decode_bytes(segment, false)).unwrap_or_else(|_| segment.to_owned()))
        .collect::<Vec<_>>()
        .join("/")
}

fn percent_decode_bytes(value: &str, allow_leading_plus: bool) -> Vec<u8> {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;

    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            // Ordinary paths historically accepted a leading '+' via u8::from_str_radix.
            let high = match bytes[index + 1] {
                b'+' if allow_leading_plus => Some(0),
                byte => hex_value(byte),
            };
            if let (Some(high), Some(low)) = (high, hex_value(bytes[index + 2])) {
                decoded.push((high << 4) | low);
                index += 3;
                continue;
            }
        }

        decoded.push(bytes[index]);
        index += 1;
    }

    decoded
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn resolve_unpacked_publication_path(root: &Path, href: &str) -> Result<PathBuf, String> {
    let path = href.replace('\\', "/");
    let exact = checked_unpacked_path(root, &path)?;
    if !path.contains('%') {
        return Ok(exact);
    }

    // Image candidates use the decoded path even when the literal filename exists.
    let decoded = checked_unpacked_path(root, &percent_decode_zip_path(&path).replace('\\', "/"))?;
    Ok(if exact != decoded && exact.is_file() {
        exact
    } else {
        decoded
    })
}

fn checked_unpacked_path(root: &Path, path: &str) -> Result<PathBuf, String> {
    if path.is_empty() {
        return Err("EPUB derived resource has an invalid encoded path".to_string());
    }

    let relative = Path::new(path);
    if relative.components().any(|component| {
        matches!(
            component,
            Component::Prefix(_) | Component::RootDir | Component::ParentDir
        )
    }) {
        return Err("EPUB derived resource path escapes the unpacked book".to_string());
    }

    // Extraction creates only regular entries from enclosed ZIP paths, so repeating
    // filesystem canonicalization for every spine document adds no containment guarantee.
    Ok(root.join(relative))
}
