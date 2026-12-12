use super::publication::{normalize_zip_path, percent_decode_path};
use super::*;

#[cfg(test)]
mod heading_tests {
    use super::*;
    #[test]
    fn txt_heading_edits_preserve_old_whitespace_and_split_markup() {
        for heading in [
            "\n    第一章  名称\n  ",
            "<span class=\"flow-txt-chapter-label\">第一章</span>  <span class=\"flow-txt-chapter-title\">名称</span>",
        ] {
            let xhtml = format!(
                "<html><head><title>第一章  名称</title></head><body><h2 class=\"flow-txt-chapter\">{heading}</h2></body></html>"
            );
            let text = if heading.contains("<span") { "名称" } else { heading };
            let start_offset = text[..text.find("名称").unwrap()].encode_utf16().count();
            let target = BookTextReplaceTarget {
                section_href: "Text/part0001.xhtml".into(),
                text_node_index: 99,
                text_node_text: text.into(),
                start_offset,
                end_offset: start_offset + 2,
                paragraph_index: None,
            };
            let updated = replace_xhtml_text(&xhtml, BookSourceFormat::Txt, &target, "名称", "新名").unwrap();
            // Both serializations must preserve their markup and synchronize the full title.
            assert_eq!(updated.xhtml, xhtml.replace("名称", "新名"));
            let root = std::env::temp_dir().join(format!("flow-heading-edit-{}-{}", std::process::id(), now_ms()));
            let text_dir = root.join("Text");
            fs::create_dir_all(&text_dir).unwrap();
            fs::write(text_dir.join("part0001.xhtml"), &xhtml).unwrap();
            let source = root.join("source.txt");
            fs::write(&source, "  第一章  名称\r\n正文。\r\n").unwrap();
            let update = generated_txt_source_update_streaming(
                &source,
                &json!({"sourceEncodingId": "utf-8"}),
                &text_dir,
                &target,
                "名称",
                "新名",
                updated.heading_update.as_ref(),
            )
            .unwrap();
            write_source_text_update(&source, &update).unwrap();
            assert_eq!(fs::read_to_string(&source).unwrap(), "  第一章  新名\r\n正文。\r\n");
            fs::remove_dir_all(&root).unwrap();
        }
    }
}

fn escape_xml_text(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            character if character.len_utf16() == 2 => escaped.push_str(&format!("&#{};", character as u32)),
            _ => escaped.push(character),
        }
    }
    escaped
}

fn unescape_xml_text(value: &str) -> String {
    super::text_import::text_characters(value, true)
        .map(|(_, character)| character)
        .collect()
}

pub(super) fn replace_xhtml_text_node(
    xhtml: &str,
    target: &BookTextReplaceTarget,
    old_text: &str,
    new_text: &str,
) -> Result<String, String> {
    if old_text.is_empty() {
        return Err(TEXT_REPLACE_EMPTY_ERROR.to_string());
    }
    if old_text == new_text {
        return Ok(xhtml.to_string());
    }

    let (body_start, body_end) =
        body_content_range(xhtml).ok_or_else(|| TEXT_REPLACE_SECTION_BODY_NOT_FOUND.to_string())?;
    let mut text_node_index = 0usize;
    let mut cursor = body_start;
    let mut target_index_seen = false;
    let mut unique_text_range = None;
    let mut text_match_is_ambiguous = false;

    while cursor < body_end {
        let Some(relative_text_end) = xhtml[cursor..body_end].find('<') else {
            break;
        };
        let text_end = cursor + relative_text_end;
        if text_end > cursor {
            let decoded_text = unescape_xml_text(&xhtml[cursor..text_end]);
            if decoded_text.trim() == target.text_node_text.trim() {
                if unique_text_range.is_some() {
                    text_match_is_ambiguous = true;
                } else {
                    unique_text_range = Some((cursor, text_end));
                }
            }
            if text_node_index == target.text_node_index {
                target_index_seen = true;
                if decoded_text.trim() == target.text_node_text.trim() {
                    return replace_xhtml_text_range(xhtml, cursor, text_end, target, old_text, new_text);
                }
            }
            text_node_index += 1;
        }

        let Some(relative_tag_end) = xhtml[text_end..body_end].find('>') else {
            break;
        };
        cursor = text_end + relative_tag_end + 1;
    }

    if !text_match_is_ambiguous && let Some((start, end)) = unique_text_range {
        return replace_xhtml_text_range(xhtml, start, end, target, old_text, new_text);
    }

    Err(if target_index_seen {
        TEXT_REPLACE_NODE_STALE_ERROR.to_string()
    } else {
        TEXT_REPLACE_NODE_NOT_FOUND_ERROR.to_string()
    })
}

fn replace_xhtml_text_range(
    xhtml: &str,
    start: usize,
    end: usize,
    target: &BookTextReplaceTarget,
    old_text: &str,
    new_text: &str,
) -> Result<String, String> {
    let decoded_text = unescape_xml_text(&xhtml[start..end]);
    if decoded_text.trim() != target.text_node_text.trim() {
        return Err(TEXT_REPLACE_NODE_STALE_ERROR.to_string());
    }
    let mut target = target.clone();
    if decoded_text != target.text_node_text {
        let mut matches = decoded_text.match_indices(old_text);
        let Some((index, _)) = matches.next() else {
            return Err(TEXT_REPLACE_TEXT_STALE_ERROR.to_string());
        };
        if matches.next().is_some() {
            return Err(TEXT_REPLACE_TEXT_STALE_ERROR.to_string());
        }
        target.start_offset = decoded_text[..index].encode_utf16().count();
        target.end_offset = target.start_offset + old_text.encode_utf16().count();
        target.text_node_text = decoded_text;
    }
    let range = selected_source_range(
        super::text_import::text_characters(&xhtml[start..end], true),
        old_text,
        &target,
    )?;
    let mut updated = xhtml.to_string();
    updated.replace_range(start + range.start..start + range.end, &escape_xml_text(new_text));
    Ok(updated)
}

pub(super) struct XhtmlTextReplacement {
    xhtml: String,
    heading_update: Option<(String, String)>,
    paragraph_index: Option<usize>,
}

pub(super) fn replace_generated_txt_paragraph_xhtml(
    xhtml: &str,
    target: &BookTextReplaceTarget,
    old_text: &str,
    new_text: &str,
    paragraph_index: usize,
) -> Result<Option<String>, String> {
    let Some(body_marker) = xhtml.find("data-flow-body-text") else {
        return Ok(None);
    };
    let body = &xhtml[body_marker..];
    let body_end = body
        .find("</div>")
        .map(|index| body_marker + index)
        .unwrap_or(xhtml.len());
    let mut cursor = body_marker;
    let mut current_paragraph_index = 0usize;

    while let Some(relative_start) = xhtml[cursor..body_end].find("<p>") {
        let start = cursor + relative_start + "<p>".len();
        let Some(relative_end) = xhtml[start..body_end].find("</p>") else {
            break;
        };
        let end = start + relative_end;
        if current_paragraph_index == paragraph_index {
            let range = selected_source_range(
                super::text_import::text_characters(&xhtml[start..end], true),
                old_text,
                target,
            )?;
            let mut updated = xhtml.to_string();
            updated.replace_range(start + range.start..start + range.end, &escape_xml_text(new_text));
            return Ok(Some(updated));
        }

        current_paragraph_index += 1;
        cursor = end + "</p>".len();
    }

    Err(TEXT_REPLACE_NODE_STALE_ERROR.to_string())
}

fn replace_first_tag_text(
    xhtml: &str,
    tag_name: &str,
    expected_text: &str,
    updated_text: &str,
) -> Result<Option<String>, String> {
    let open_tag = format!("<{tag_name}");
    let close_tag = format!("</{tag_name}>");
    let Some(tag_start) = xhtml.find(&open_tag) else {
        return Ok(None);
    };
    let content_start = xhtml[tag_start..]
        .find('>')
        .map(|index| tag_start + index + 1)
        .ok_or_else(|| TEXT_REPLACE_NODE_STALE_ERROR.to_string())?;
    let content_end = xhtml[content_start..]
        .find(&close_tag)
        .map(|index| content_start + index)
        .ok_or_else(|| TEXT_REPLACE_NODE_STALE_ERROR.to_string())?;
    let decoded_text = unescape_xml_text(&xhtml[content_start..content_end]);
    if decoded_text != expected_text {
        return Ok(None);
    }

    let mut updated = String::with_capacity(xhtml.len() + updated_text.len());
    updated.push_str(&xhtml[..content_start]);
    updated.push_str(&escape_xml_text(updated_text));
    updated.push_str(&xhtml[content_end..]);
    Ok(Some(updated))
}

fn replace_generated_txt_heading_xhtml(
    xhtml: &str,
    target: &BookTextReplaceTarget,
    old_text: &str,
    new_text: &str,
) -> Result<Option<XhtmlTextReplacement>, String> {
    let Some(tag_name) = generated_txt_heading_tag(xhtml) else {
        return Ok(None);
    };
    let document = roxmltree::Document::parse_with_options(
        xhtml,
        roxmltree::ParsingOptions {
            allow_dtd: true,
            ..Default::default()
        },
    )
    .map_err(|_| TEXT_REPLACE_NODE_STALE_ERROR.to_string())?;
    let Some(element) = document.descendants().find(|node| node.has_tag_name(tag_name)) else {
        return Ok(None);
    };
    let mut matches = element
        .descendants()
        .filter(|node| node.is_text() && node.text().unwrap_or_default().trim() == target.text_node_text.trim());
    let Some(node) = matches.next() else {
        return Ok(None);
    };
    if matches.next().is_some() {
        return Err(TEXT_REPLACE_NODE_STALE_ERROR.to_string());
    }
    let heading: String = element
        .descendants()
        .filter(|node| node.is_text())
        .filter_map(|node| node.text())
        .collect();
    let range = node.range();
    let mut updated_xhtml = replace_xhtml_text_range(xhtml, range.start, range.end, target, old_text, new_text)?;
    let updated_node_end = updated_xhtml.len() - (xhtml.len() - range.end);
    let updated_node = unescape_xml_text(&updated_xhtml[range.start..updated_node_end]);
    let updated_heading: String = element
        .descendants()
        .filter(|candidate| candidate.is_text())
        .map(|candidate| {
            if candidate == node {
                updated_node.as_str()
            } else {
                candidate.text().unwrap_or_default()
            }
        })
        .collect();
    let heading = heading.trim().to_string();
    let updated_heading = updated_heading.trim().to_string();
    if let Some(with_title) = replace_first_tag_text(&updated_xhtml, "title", &heading, &updated_heading)? {
        updated_xhtml = with_title;
    }
    Ok(Some(XhtmlTextReplacement {
        xhtml: updated_xhtml,
        heading_update: Some((heading, updated_heading)),
        paragraph_index: None,
    }))
}

fn generated_txt_heading_tag(xhtml: &str) -> Option<&'static str> {
    if xhtml.contains("flow-txt-volume") {
        Some("h1")
    } else if xhtml.contains("flow-txt-chapter") {
        Some("h2")
    } else {
        None
    }
}

pub(super) fn replace_xhtml_text(
    xhtml: &str,
    source_format: BookSourceFormat,
    target: &BookTextReplaceTarget,
    old_text: &str,
    new_text: &str,
) -> Result<XhtmlTextReplacement, String> {
    if old_text.is_empty() {
        return Err(TEXT_REPLACE_EMPTY_ERROR.to_string());
    }
    if old_text == new_text {
        return Ok(XhtmlTextReplacement {
            xhtml: xhtml.to_string(),
            heading_update: None,
            paragraph_index: None,
        });
    }

    // Product tradeoffs: EPUB navigation can come from EPUB 3 nav, EPUB 2 NCX, or an authored
    // HTML TOC, and its labels need not match document headings, so EPUB text edits do not
    // synchronize navigation. Cached search navPath values are not updated for any format;
    // the affected cases are too rare to justify the hierarchy propagation and maintenance cost.
    if source_format != BookSourceFormat::Txt {
        return replace_xhtml_text_node(xhtml, target, old_text, new_text).map(|xhtml| XhtmlTextReplacement {
            xhtml,
            heading_update: None,
            paragraph_index: None,
        });
    }

    if let Some(paragraph_index) = target.paragraph_index
        && let Some(xhtml) = replace_generated_txt_paragraph_xhtml(xhtml, target, old_text, new_text, paragraph_index)?
    {
        return Ok(XhtmlTextReplacement {
            xhtml,
            heading_update: None,
            paragraph_index: Some(paragraph_index),
        });
    }

    if let Some(replacement) = replace_generated_txt_heading_xhtml(xhtml, target, old_text, new_text)? {
        return Ok(replacement);
    }

    Err(TEXT_REPLACE_NODE_STALE_ERROR.to_string())
}

const TEXT_REPLACE_EMPTY_ERROR: &str = "TEXT_REPLACE_EMPTY";
const TEXT_REPLACE_SECTION_BODY_NOT_FOUND: &str = "TEXT_REPLACE_SECTION_BODY_NOT_FOUND";
const TEXT_REPLACE_NODE_STALE_ERROR: &str = "TEXT_REPLACE_NODE_STALE";
const TEXT_REPLACE_TEXT_STALE_ERROR: &str = "TEXT_REPLACE_TEXT_STALE";
const TEXT_REPLACE_NODE_NOT_FOUND_ERROR: &str = "TEXT_REPLACE_NODE_NOT_FOUND";

#[derive(Debug, Clone)]
pub(super) enum SourceTextUpdate {
    Patch { offset: u64, bytes: Vec<u8> },
    Splice { offset: u64, old_len: u64, bytes: Vec<u8> },
}

fn generated_text_section_index(href: &str) -> Option<usize> {
    let filename = href.rsplit(['/', '\\']).next()?;
    let number = filename
        .strip_prefix("part")?
        .strip_suffix(".xhtml")?
        .parse::<usize>()
        .ok()?;
    number.checked_sub(1)
}

fn extract_first_tag_text(xhtml: &str, tag_name: &str) -> Option<String> {
    let open_tag = format!("<{tag_name}");
    let close_tag = format!("</{tag_name}>");
    let tag_start = xhtml.find(&open_tag)?;
    let content_start = xhtml[tag_start..].find('>')? + tag_start + 1;
    let content_end = xhtml[content_start..].find(&close_tag)? + content_start;
    Some(unescape_xml_text(&xhtml[content_start..content_end]))
}

struct SourceTextLine {
    text: String,
    offset: u64,
}

fn source_bom_len(bytes: &[u8]) -> usize {
    if bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
        3
    } else if bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]) {
        2
    } else {
        0
    }
}

fn streaming_source_encoding(metadata: &Value) -> Result<String, String> {
    source_encoding_id_from_metadata(metadata).ok_or_else(|| "TXT_SOURCE_ENCODING_MISSING".to_string())
}

fn encoded_line_delimiter(encoding: &str) -> &'static [u8] {
    match encoding {
        "utf-16le" => &[0x0a, 0x00],
        "utf-16be" => &[0x00, 0x0a],
        _ => b"\n",
    }
}

fn read_until_encoded_newline<R: Read>(
    reader: &mut BufReader<R>,
    encoding: &str,
    buffer: &mut Vec<u8>,
) -> io::Result<usize> {
    let delimiter = encoded_line_delimiter(encoding);
    if delimiter.len() == 1 {
        return reader.read_until(delimiter[0], buffer);
    }

    let mut total = 0usize;
    let mut byte = [0u8; 1];
    while reader.read(&mut byte)? != 0 {
        buffer.push(byte[0]);
        total += 1;
        if buffer.ends_with(delimiter) {
            break;
        }
    }
    Ok(total)
}

fn strip_encoded_line_end<'a>(bytes: &'a [u8], encoding: &str) -> &'a [u8] {
    match encoding {
        "utf-16le" => bytes
            .strip_suffix(&[0x0a, 0x00])
            .unwrap_or(bytes)
            .strip_suffix(&[0x0d, 0x00])
            .unwrap_or_else(|| bytes.strip_suffix(&[0x0a, 0x00]).unwrap_or(bytes)),
        "utf-16be" => bytes
            .strip_suffix(&[0x00, 0x0a])
            .unwrap_or(bytes)
            .strip_suffix(&[0x00, 0x0d])
            .unwrap_or_else(|| bytes.strip_suffix(&[0x00, 0x0a]).unwrap_or(bytes)),
        _ => bytes
            .strip_suffix(b"\n")
            .unwrap_or(bytes)
            .strip_suffix(b"\r")
            .unwrap_or_else(|| bytes.strip_suffix(b"\n").unwrap_or(bytes)),
    }
}

fn decode_source_line(bytes: &[u8], encoding: &str, first_line: bool) -> Result<Option<SourceTextLine>, String> {
    let line_end = strip_encoded_line_end(bytes, encoding);
    let bom_len = if first_line { source_bom_len(line_end) } else { 0 };
    let decoded = decode_text_bytes(&line_end[bom_len..], Some(encoding)).text;
    let trimmed_start = decoded.len() - decoded.trim_start().len();
    let trimmed_end = decoded.trim_end().len();
    if trimmed_start >= trimmed_end {
        return Ok(None);
    }

    let prefix_len = encode_text_bytes(&decoded[..trimmed_start], encoding, false)?.len();
    Ok(Some(SourceTextLine {
        text: decoded[trimmed_start..trimmed_end].to_string(),
        offset: (bom_len + prefix_len) as u64,
    }))
}

fn push_unique_text(values: &mut Vec<String>, value: Option<String>) {
    let Some(value) = value else {
        return;
    };
    if !value.is_empty() && !values.iter().any(|existing| existing == &value) {
        values.push(value);
    }
}

fn generated_txt_section_source_heading_candidates(
    text_dir: &Path,
    section_index: usize,
    nav_heading: Option<&str>,
) -> Result<Vec<String>, String> {
    let mut candidates = Vec::new();
    let path = text_dir.join(format!("part{:04}.xhtml", section_index + 1));
    let xhtml = fs::read_to_string(path).map_err(|_| TEXT_REPLACE_NODE_STALE_ERROR.to_string())?;
    push_unique_text(&mut candidates, extract_first_tag_text(&xhtml, "title"));
    push_unique_text(
        &mut candidates,
        generated_txt_heading_tag(&xhtml)
            .and_then(|tag_name| extract_first_tag_text(&xhtml, tag_name))
            .map(|text| text.trim().to_string()),
    );

    push_unique_text(&mut candidates, nav_heading.map(unescape_xml_text));

    if candidates.is_empty() {
        return Err(TEXT_REPLACE_NODE_STALE_ERROR.to_string());
    }
    Ok(candidates)
}

fn generated_txt_source_headings(text_dir: &Path, target_section_index: usize) -> Result<(Vec<String>, usize), String> {
    let nav_path = text_dir
        .parent()
        .map(|oebps| oebps.join("nav.xhtml"))
        .ok_or_else(|| TEXT_REPLACE_NODE_STALE_ERROR.to_string())?;
    let nav = if nav_path.exists() {
        fs::read_to_string(nav_path).map_err(|error| error.to_string())?
    } else {
        String::new()
    };
    let headings = generated_txt_nav_headings(&nav, target_section_index);
    let candidates_for =
        |index| generated_txt_section_source_heading_candidates(text_dir, index, headings.get(&index).copied());
    let target_candidates = candidates_for(target_section_index)?;
    let mut occurrences = 0usize;
    for section_index in 0..target_section_index {
        let candidates = candidates_for(section_index)?;
        if candidates
            .iter()
            .any(|candidate| target_candidates.iter().any(|target| target == candidate))
        {
            occurrences += 1;
        }
    }
    Ok((target_candidates, occurrences))
}

fn selected_source_range<'a>(
    characters: impl Iterator<Item = (&'a str, char)>,
    old_text: &str,
    target: &BookTextReplaceTarget,
) -> Result<std::ops::Range<usize>, String> {
    let mut expected = target.text_node_text.chars();
    let mut selected = old_text.chars();
    let mut start = None;
    let mut end = None;
    let mut offset = 0;
    let mut index = 0;
    for (source, character) in characters.chain(std::iter::once(("", '\0'))) {
        if offset == target.start_offset {
            start = Some(index);
        }
        if offset == target.end_offset {
            end = Some(index);
        }
        if source.is_empty() {
            break;
        }
        if expected.next() != Some(character) {
            return Err(TEXT_REPLACE_NODE_STALE_ERROR.to_string());
        }
        if (target.start_offset..target.end_offset).contains(&offset) && selected.next() != Some(character) {
            return Err(TEXT_REPLACE_TEXT_STALE_ERROR.to_string());
        }
        index += source.len();
        offset += character.len_utf16();
    }
    if expected.next().is_some() {
        return Err(TEXT_REPLACE_NODE_STALE_ERROR.to_string());
    }
    if target.start_offset > target.end_offset || selected.next().is_some() {
        return Err(TEXT_REPLACE_TEXT_STALE_ERROR.to_string());
    }
    let start = start.ok_or_else(|| TEXT_REPLACE_TEXT_STALE_ERROR.to_string())?;
    let end = end.ok_or_else(|| TEXT_REPLACE_TEXT_STALE_ERROR.to_string())?;
    Ok(start..end)
}

fn source_update_for_streamed_line(
    line: SourceTextLine,
    old_text: &str,
    new_text: &str,
    encoding: &str,
    target: &BookTextReplaceTarget,
) -> Result<SourceTextUpdate, String> {
    let range = selected_source_range(super::text_import::text_characters(&line.text, false), old_text, target)?;
    let mut replacement = String::new();
    for character in new_text.chars() {
        // Preserve literal ampersands through reimport and represent characters
        // unavailable in the source encoding without changing that encoding.
        if character == '&' || encode_text_bytes(character.encode_utf8(&mut [0; 4]), encoding, false).is_err() {
            replacement.push_str(&format!("&#{};", character as u32));
        } else {
            replacement.push(character);
        }
    }
    let offset = line.offset + encode_text_bytes(&line.text[..range.start], encoding, false)?.len() as u64;
    let old_len = encode_text_bytes(&line.text[range], encoding, false)?.len() as u64;
    let bytes = encode_text_bytes(&replacement, encoding, false)?;
    if bytes.len() as u64 == old_len {
        Ok(SourceTextUpdate::Patch { offset, bytes })
    } else {
        Ok(SourceTextUpdate::Splice { offset, old_len, bytes })
    }
}

pub(super) fn generated_txt_source_update_streaming(
    source_path: &Path,
    metadata: &Value,
    text_dir: &Path,
    target: &BookTextReplaceTarget,
    old_text: &str,
    new_text: &str,
    heading_update: Option<&(String, String)>,
) -> Result<SourceTextUpdate, String> {
    if old_text.is_empty() {
        return Err(TEXT_REPLACE_EMPTY_ERROR.to_string());
    }
    if old_text == new_text {
        return Err(TEXT_REPLACE_TEXT_STALE_ERROR.to_string());
    }

    let encoding = streaming_source_encoding(metadata)?;
    let target_section_index =
        generated_text_section_index(&target.section_href).ok_or_else(|| TEXT_REPLACE_NODE_STALE_ERROR.to_string())?;
    let (target_heading_candidates, mut matching_heading_occurrences_before) =
        generated_txt_source_headings(text_dir, target_section_index)?;
    let target_paragraph_index = target.paragraph_index;
    let mut paragraph_index = 0usize;
    let mut inside_target_section = false;
    let mut first_line = true;
    let mut line_offset = 0u64;
    let mut reader = BufReader::new(fs::File::open(source_path).map_err(|error| error.to_string())?);
    let mut bytes = Vec::new();

    loop {
        bytes.clear();
        let read = read_until_encoded_newline(&mut reader, &encoding, &mut bytes).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }

        if let Some(mut line) = decode_source_line(&bytes, &encoding, first_line)? {
            line.offset = line.offset.saturating_add(line_offset);
            if !inside_target_section {
                let heading: String = super::text_import::text_characters(&line.text, false)
                    .map(|(_, character)| character)
                    .collect();
                if target_heading_candidates.contains(&heading) {
                    if matching_heading_occurrences_before > 0 {
                        matching_heading_occurrences_before -= 1;
                    } else {
                        inside_target_section = true;
                        if let Some((old_heading, new_heading)) = heading_update {
                            let mut heading_target = target.clone();
                            heading_target.text_node_text = old_heading.clone();
                            heading_target.start_offset = 0;
                            heading_target.end_offset = old_heading.encode_utf16().count();
                            return source_update_for_streamed_line(
                                line,
                                old_heading,
                                new_heading,
                                &encoding,
                                &heading_target,
                            );
                        }
                    }
                }
            } else if target_paragraph_index == Some(paragraph_index) {
                return source_update_for_streamed_line(line, old_text, new_text, &encoding, target);
            } else {
                paragraph_index += 1;
            }
        }

        first_line = false;
        line_offset = line_offset.saturating_add(read as u64);
    }

    Err(TEXT_REPLACE_NODE_STALE_ERROR.to_string())
}

fn quoted_attr_value(text: &str, attr: &str) -> Option<String> {
    for quote in ['"', '\''] {
        let marker = format!("{attr}={quote}");
        if let Some(value_start) = text.find(&marker).map(|start| start + marker.len()) {
            let value_end = text[value_start..].find(quote)? + value_start;
            return Some(unescape_xml_text(&text[value_start..value_end]));
        }
    }

    None
}

fn normalized_generated_txt_href(href: &str) -> String {
    normalize_zip_path(percent_decode_path(href.split('#').next().unwrap_or("")))
}

fn same_generated_txt_href(left: &str, right: &str) -> bool {
    let left = normalized_generated_txt_href(left);
    let right = normalized_generated_txt_href(right);
    if left.trim_start_matches('/') == right.trim_start_matches('/') {
        return true;
    }
    generated_text_section_index(&left)
        .zip(generated_text_section_index(&right))
        .is_some_and(|(left_index, right_index)| left_index == right_index)
}

fn generated_txt_nav_headings(nav_xhtml: &str, through: usize) -> HashMap<usize, &str> {
    let mut headings = HashMap::new();
    let mut cursor = 0usize;
    while let Some(relative_anchor_start) = nav_xhtml[cursor..].find("<a") {
        let anchor_start = cursor + relative_anchor_start;
        let Some(relative_tag_end) = nav_xhtml[anchor_start..].find('>') else {
            break;
        };
        let content_start = anchor_start + relative_tag_end + 1;
        let tag = &nav_xhtml[anchor_start..content_start];
        let Some(href) = quoted_attr_value(tag, "href") else {
            cursor = content_start;
            continue;
        };
        let Some(relative_anchor_end) = nav_xhtml[content_start..].find("</a>") else {
            break;
        };
        let content_end = content_start + relative_anchor_end;
        if let Some(index) = generated_text_section_index(&normalized_generated_txt_href(&href))
            && index <= through
        {
            // Keep the first link for each part, even when the navigation is out of order.
            headings.entry(index).or_insert(&nav_xhtml[content_start..content_end]);
            if headings.len() > through {
                break;
            }
        }

        cursor = content_end + "</a>".len();
    }

    headings
}

fn replace_generated_txt_nav_heading(
    nav_xhtml: &str,
    target_href: &str,
    old_heading: &str,
    new_heading: &str,
) -> Result<String, String> {
    let mut cursor = 0usize;
    while let Some(relative_anchor_start) = nav_xhtml[cursor..].find("<a") {
        let anchor_start = cursor + relative_anchor_start;
        let Some(relative_tag_end) = nav_xhtml[anchor_start..].find('>') else {
            break;
        };
        let content_start = anchor_start + relative_tag_end + 1;
        let tag = &nav_xhtml[anchor_start..content_start];
        let Some(href) = quoted_attr_value(tag, "href") else {
            cursor = content_start;
            continue;
        };
        let Some(relative_anchor_end) = nav_xhtml[content_start..].find("</a>") else {
            break;
        };
        let content_end = content_start + relative_anchor_end;
        if same_generated_txt_href(&href, target_href)
            && unescape_xml_text(&nav_xhtml[content_start..content_end]) == old_heading
        {
            let mut updated = String::with_capacity(nav_xhtml.len() + new_heading.len());
            updated.push_str(&nav_xhtml[..content_start]);
            updated.push_str(&escape_xml_text(new_heading));
            updated.push_str(&nav_xhtml[content_end..]);
            return Ok(updated);
        }

        cursor = content_end + "</a>".len();
    }

    Ok(nav_xhtml.to_string())
}

fn write_source_text_splice(path: &Path, offset: u64, old_len: u64, bytes: &[u8]) -> Result<(), String> {
    crate::atomic_file::write_file(path, crate::atomic_file::Durability::Buffered, |file| {
        let mut input = BufReader::new(fs::File::open(path)?);
        let source_len = input.get_ref().metadata()?.len();
        let end = offset
            .checked_add(old_len)
            .filter(|end| *end <= source_len)
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Text replacement range is outside the source",
                )
            })?;
        let mut output = BufWriter::new(file);
        if io::copy(&mut input.by_ref().take(offset), &mut output)? != offset {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "Text source was truncated before replacement",
            ));
        }
        output.write_all(bytes)?;
        input.seek(SeekFrom::Start(end))?;
        if io::copy(&mut input, &mut output)? != source_len - end {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Text source length changed during replacement",
            ));
        }
        output.flush()
    })
}

// Returns the inverse edit, retaining only the replaced bytes rather than a copy of the TXT.
pub(super) fn write_source_text_update(path: &Path, update: &SourceTextUpdate) -> Result<SourceTextUpdate, String> {
    let (offset, old_len) = match update {
        SourceTextUpdate::Patch { offset, bytes } => (*offset, bytes.len() as u64),
        SourceTextUpdate::Splice { offset, old_len, .. } => (*offset, *old_len),
    };
    let (mut file, original) = (|| -> io::Result<_> {
        let mut file = fs::OpenOptions::new()
            .read(true)
            .write(matches!(update, SourceTextUpdate::Patch { .. }))
            .open(path)?;
        let source_len = file.metadata()?.len();
        offset
            .checked_add(old_len)
            .filter(|end| *end <= source_len)
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Text replacement range is outside the source",
                )
            })?;
        let len = usize::try_from(old_len)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "Text replacement range is too large"))?;
        let mut original = vec![0; len];
        file.seek(SeekFrom::Start(offset))?;
        file.read_exact(&mut original)?;
        Ok((file, original))
    })()
    .map_err(|error| format!("Cannot prepare text update in {}: {error}", path.display()))?;
    match update {
        SourceTextUpdate::Patch { offset, bytes } => {
            // Equal-length edits remain local writes; they are not crash-atomic.
            file.seek(SeekFrom::Start(*offset))
                .map_err(|error| format!("Cannot seek text in {}: {error}", path.display()))?;
            if let Err(error) = file.write_all(bytes) {
                let rollback = file
                    .seek(SeekFrom::Start(*offset))
                    .and_then(|_| file.write_all(&original));
                let detail = rollback
                    .err()
                    .map(|error| format!("; rollback failed: {error}"))
                    .unwrap_or_default();
                return Err(format!("Cannot patch text in {}: {error}{detail}", path.display()));
            }
            Ok(SourceTextUpdate::Patch {
                offset: *offset,
                bytes: original,
            })
        }
        SourceTextUpdate::Splice { offset, old_len, bytes } => {
            drop(file);
            write_source_text_splice(path, *offset, *old_len, bytes)?;
            Ok(SourceTextUpdate::Splice {
                offset: *offset,
                old_len: bytes.len() as u64,
                bytes: original,
            })
        }
    }
}

fn commit_book_text_edit(
    storage: &AppStorage,
    id: &str,
    word_counts: Option<(u64, u64)>,
) -> Result<(StoredBook, BookRecord), String> {
    // Publish the new revision only after the library write succeeds. The flush/state locks
    // prevent concurrent checkpoints from persisting a provisional revision or losing state.
    let _flush_guard = storage
        .inner
        .flush_lock
        .lock()
        .map_err(|_| "storage flush lock poisoned".to_string())?;
    let mut state = storage.lock_state()?;
    let mut library = clone_library(&state.library);
    let book = library
        .books
        .iter_mut()
        .find(|book| book.id == id && book.scope == BookScope::Library)
        .ok_or_else(|| "Book not found".to_string())?;
    let now = now_ms();
    let previous_word_count = book.word_count;
    mark_book_content_updated_fields(book, now)?;
    if let (Some(total), Some((before, after))) = (previous_word_count, word_counts) {
        book.word_count = Some(if after >= before {
            total.saturating_add(after - before)
        } else {
            total.saturating_sub(before - after)
        });
    }
    book.updated_at = Some(now);
    let book = book.clone();
    // Resolve fallible response data before the commit point as well.
    let record = storage.compose_book(&book)?;
    let mut dirty = storage
        .inner
        .dirty
        .lock()
        .map_err(|_| "storage dirty lock poisoned".to_string())?;
    write_json(&library_path(storage.root())?, &library)?;
    state.library = library;
    dirty.library = false;
    Ok((book, record))
}

fn resolve_unpacked_resource_path(unpacked_dir: &Path, href: &str) -> Result<PathBuf, String> {
    let opf_path = find_unpacked_opf_path(unpacked_dir)?;
    let opf_dir = opf_path.parent().unwrap_or(unpacked_dir);
    let href = href.split('#').next().unwrap_or("").replace('\\', "/");
    let href = percent_decode_path(&href);
    let normalized = normalize_zip_path(href);
    if normalized.is_empty() {
        return Err("Selected section has an invalid href".to_string());
    }

    let candidate = opf_dir.join(normalized.trim_start_matches('/'));
    let canonical_unpacked = fs::canonicalize(unpacked_dir).map_err(|error| error.to_string())?;
    let canonical_candidate = fs::canonicalize(&candidate).map_err(|error| error.to_string())?;
    if !canonical_candidate.starts_with(canonical_unpacked) {
        return Err("Selected section is outside the unpacked book".to_string());
    }

    Ok(canonical_candidate)
}

pub(super) fn mark_library_book_content_updated(storage: &AppStorage, id: &str) -> Result<Option<StoredBook>, String> {
    let updated = {
        let mut state = storage.lock_state()?;
        let Some(book) = state
            .library
            .books
            .iter_mut()
            .find(|book| book.id == id && book.scope == BookScope::Library)
        else {
            return Ok(None);
        };
        let now = now_ms();
        mark_book_content_updated_fields(book, now)?;
        book.updated_at = Some(now);
        book.clone()
    };
    storage.mark_library_dirty();
    Ok(Some(updated))
}

pub(super) fn replace_book_text_impl(
    storage: &AppStorage,
    id: String,
    target: BookTextReplaceTarget,
    old_text: String,
    new_text: String,
) -> Result<BookTextReplaceResult, String> {
    let initial_book = storage.library_book(&id)?;
    let source_format = initial_book.source_format;
    let content_mode = inspect_and_store_book_content_access(storage, &initial_book)?;
    if source_format == BookSourceFormat::Epub
        && (!initial_book.editable || content_mode == BookContentMode::ArchiveOnly)
    {
        return Err("BOOK_CONTENT_NOT_EDITABLE".to_string());
    }
    let book_dir = storage.book_dir(&id);
    let unpacked_dir = book_dir.join(UNPACKED_DIR);
    if !unpacked_dir.exists() {
        let book_path = book_dir.join(BOOK_FILE);
        if book_path.exists() {
            unpack_epub(&book_path, &unpacked_dir)?;
            normalize_unpacked_epub_structure(&unpacked_dir)?;
        }
    }

    let section_path = resolve_unpacked_resource_path(&unpacked_dir, &target.section_href)?;
    let xhtml = fs::read_to_string(&section_path).map_err(|error| error.to_string())?;
    let xhtml_update = replace_xhtml_text(&xhtml, source_format, &target, &old_text, &new_text)?;
    let heading_update = xhtml_update.heading_update.clone();
    let mut source_target = target.clone();
    if source_target.paragraph_index.is_none() {
        source_target.paragraph_index = xhtml_update.paragraph_index;
    }
    let updated_xhtml = xhtml_update.xhtml;
    if updated_xhtml == xhtml {
        return Ok(BookTextReplaceResult {
            book: storage.compose_book(&initial_book)?,
            section_href: target.section_href,
            changed: false,
        });
    }
    next_book_revision(&initial_book)?;
    let word_counts = initial_book
        .word_count
        .map(|_| super::search::edited_word_counts(&xhtml, &updated_xhtml, &target, &old_text, &new_text));

    let source_update =
        if source_format == BookSourceFormat::Txt && initial_book.source_storage == SourceStorage::Managed {
            let source_path = book_dir.join(SOURCE_TEXT_FILE);
            let text_dir = section_path
                .parent()
                .ok_or_else(|| TEXT_REPLACE_NODE_STALE_ERROR.to_string())?;
            let source_update = generated_txt_source_update_streaming(
                &source_path,
                &initial_book.metadata,
                text_dir,
                &source_target,
                &old_text,
                &new_text,
                heading_update.as_ref(),
            )?;
            Some((source_path, source_update))
        } else {
            None
        };

    let nav_update = if let Some((old_heading, new_heading)) = &heading_update {
        let nav_path = section_path
            .parent()
            .and_then(Path::parent)
            .map(|oebps| oebps.join("nav.xhtml"))
            .ok_or_else(|| TEXT_REPLACE_NODE_STALE_ERROR.to_string())?;
        if nav_path.exists() {
            let nav_xhtml = fs::read_to_string(&nav_path).map_err(|error| error.to_string())?;
            let updated_nav =
                replace_generated_txt_nav_heading(&nav_xhtml, &target.section_href, old_heading, new_heading)?;
            (updated_nav != nav_xhtml).then_some((nav_path, nav_xhtml, updated_nav))
        } else {
            None
        }
    } else {
        None
    };

    let write_xhtml = |path: &Path, text: &str| {
        crate::atomic_file::write_file(path, crate::atomic_file::Durability::Buffered, |file| {
            file.write_all(text.as_bytes())
        })
    };
    let mut source_undo = None;
    let mut nav_written = false;
    let mut section_written = false;
    let result = (|| {
        if let Some((path, update)) = &source_update {
            source_undo = Some((path, write_source_text_update(path, update)?));
        }
        if let Some((path, _, updated_nav)) = &nav_update {
            write_xhtml(path, updated_nav)?;
            nav_written = true;
        }
        write_xhtml(&section_path, &updated_xhtml)?;
        section_written = true;
        commit_book_text_edit(storage, &id, word_counts)
    })();
    let (book, record) = match result {
        Ok(committed) => committed,
        Err(error) => {
            // Attempt every inverse in reverse order, even if one restoration fails.
            let mut rollback_errors = Vec::new();
            if section_written && let Err(error) = write_xhtml(&section_path, &xhtml) {
                rollback_errors.push(error);
            }
            if nav_written
                && let Some((path, original, _)) = &nav_update
                && let Err(error) = write_xhtml(path, original)
            {
                rollback_errors.push(error);
            }
            if let Some((path, undo)) = source_undo
                && let Err(error) = write_source_text_update(path, &undo)
            {
                rollback_errors.push(error);
            }
            let detail = if rollback_errors.is_empty() {
                String::new()
            } else {
                format!("; rollback failed: {}", rollback_errors.join("; "))
            };
            return Err(format!("Cannot save text edit for book '{id}': {error}{detail}"));
        }
    };
    // Derived indexes are disposable: an update failure cannot undo a committed edit.
    if let Err(error) =
        storage.update_derived_caches_after_edit(&initial_book, &book, &target.section_href, &updated_xhtml)
    {
        storage.remove_derived_memory_cache_data(&id);
        eprintln!("Failed to update caches after committed text edit for book '{id}': {error}");
    }

    Ok(BookTextReplaceResult {
        book: record,
        section_href: target.section_href,
        changed: true,
    })
}
