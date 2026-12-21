use super::publication::{normalize_relative_href, normalize_zip_path, percent_decode_path};
use super::text_import::{is_text_padding, is_xml_character};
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
                heading_part_index: heading.contains("<span").then_some(1),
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
            write_source_text_update(&source, &update.unwrap()).unwrap();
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

    let document = parse_edit_document(xhtml)?;
    let body = document
        .descendants()
        .find(|node| node.has_tag_name("body"))
        .ok_or_else(|| TEXT_REPLACE_SECTION_BODY_NOT_FOUND.to_string())?;
    // XML parsers may coalesce CDATA with adjacent text. DOM SHOW_TEXT excludes it.
    if xhtml[body.range()].contains("<![CDATA[") {
        return Err(TEXT_REPLACE_NODE_STALE_ERROR.to_string());
    }
    let texts = body.descendants().filter(|node| node.is_text());
    let node = if let Some(node) = texts
        .clone()
        .nth(target.text_node_index)
        .filter(|node| node.text() == Some(&target.text_node_text))
    {
        node
    } else {
        // Rendering can introduce extra text nodes. Only accept an exact, unique source.
        let mut matches = texts.filter(|node| node.text() == Some(&target.text_node_text));
        let node = matches
            .next()
            .ok_or_else(|| TEXT_REPLACE_NODE_NOT_FOUND_ERROR.to_string())?;
        if matches.next().is_some() {
            return Err(TEXT_REPLACE_NODE_STALE_ERROR.to_string());
        }
        node
    };
    let range = node.range();
    let selected = selected_source_range(
        super::text_import::text_characters(&xhtml[range.clone()], true),
        old_text,
        target,
    )?;
    let mut updated = xhtml.to_owned();
    updated.replace_range(
        range.start + selected.start..range.start + selected.end,
        &escape_xml_text(new_text),
    );
    Ok(updated)
}

fn parse_edit_document(xhtml: &str) -> Result<roxmltree::Document<'_>, String> {
    roxmltree::Document::parse_with_options(
        xhtml,
        roxmltree::ParsingOptions {
            allow_dtd: true,
            ..Default::default()
        },
    )
    .map_err(|_| TEXT_REPLACE_NODE_STALE_ERROR.to_string())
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
    let document = parse_edit_document(xhtml)?;
    let Some(element) = document.descendants().find(|node| {
        (node.has_tag_name("h1") && node.attribute("class") == Some("flow-txt-volume"))
            || (node.has_tag_name("h2") && node.attribute("class") == Some("flow-txt-chapter"))
    }) else {
        return Ok(None);
    };
    let part = match target.heading_part_index {
        Some(index) => element.children().filter(|n| n.is_element()).nth(index),
        None => Some(element),
    };
    let Some(node) = part.and_then(|n| n.first_child()).filter(|n| n.is_text()) else {
        return Ok(None);
    };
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

struct SourceTextLine {
    text: String,
    offset: u64,
    lossy_utf8: Option<Vec<u8>>,
}

impl SourceTextLine {
    fn characters(&self) -> impl Iterator<Item = char> {
        super::text_import::text_characters(self.text.trim_matches(is_text_padding), false)
            .map(|(_, c)| c)
            .filter(|&c| is_xml_character(c))
    }

    fn matches_paragraph(&self, raw: &str) -> bool {
        self.text.trim() == raw
            || self
                .characters()
                .eq(super::text_import::text_characters(raw, true).map(|(_, c)| c))
    }
}

fn streaming_source_encoding(metadata: &Value) -> Result<String, String> {
    source_encoding_id_from_metadata(metadata).ok_or_else(|| "TXT_SOURCE_ENCODING_MISSING".to_string())
}

fn read_until_encoded_newline<R: Read>(
    reader: &mut BufReader<R>,
    encoding: &str,
    buffer: &mut Vec<u8>,
) -> io::Result<usize> {
    // Import splits on either CR or LF. The empty line in CRLF is skipped like any blank line.
    let start = buffer.len();
    let (cr, lf) = match encoding {
        "utf-16le" => ([13, 0], [10, 0]),
        "utf-16be" => ([0, 13], [0, 10]),
        _ => loop {
            let chunk = reader.fill_buf()?;
            let newline = chunk.iter().position(|&b| matches!(b, b'\r' | b'\n'));
            let len = newline.map_or(chunk.len(), |i| i + 1);
            buffer.extend_from_slice(&chunk[..len]);
            reader.consume(len);
            if newline.is_some() || len == 0 {
                return Ok(buffer.len() - start);
            }
        },
    };
    let mut byte = [0u8; 1];
    while reader.read(&mut byte)? != 0 {
        buffer.push(byte[0]);
        if buffer.len().is_multiple_of(2) && (buffer.ends_with(&cr) || buffer.ends_with(&lf)) {
            break;
        }
    }
    Ok(buffer.len() - start)
}

fn decode_source_line(bytes: &[u8], encoding: &str, end: u64) -> Result<Option<SourceTextLine>, String> {
    let start = end - bytes.len() as u64;
    let (_, _, codec) =
        super::text_import::text_encoding_by_id(encoding).ok_or_else(|| "TXT_SOURCE_ENCODING_MISSING".to_string())?;
    let bom_len = encoding_rs::Encoding::for_bom(bytes)
        .filter(|(bom, _)| start == 0 && *bom == codec)
        .map_or(0, |(_, len)| len);
    let (decoded, had_errors) = codec.decode_without_bom_handling(&bytes[bom_len..]);
    if decoded.trim_start_matches(is_text_padding).is_empty() {
        return Ok(None);
    }

    Ok(Some(SourceTextLine {
        text: decoded.into_owned(),
        offset: start + bom_len as u64,
        lossy_utf8: (had_errors && codec == encoding_rs::UTF_8).then(|| bytes[bom_len..].to_vec()),
    }))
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
    for (source, character) in characters {
        // Omitted TXT characters occupy source bytes but no DOM space. Anchor the
        // range to the first and last selected characters, excluding adjacent gaps.
        if !is_xml_character(character) {
            index += source.len();
            continue;
        }
        if offset == target.start_offset {
            start = Some(index);
        }
        if expected.next() != Some(character) {
            return Err(TEXT_REPLACE_NODE_STALE_ERROR.to_string());
        }
        if (target.start_offset..target.end_offset).contains(&offset) && selected.next() != Some(character) {
            return Err(TEXT_REPLACE_TEXT_STALE_ERROR.to_string());
        }
        index += source.len();
        offset += character.len_utf16();
        if offset == target.end_offset {
            end = Some(index);
        }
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
    // Import hides indentation. Whitespace left by an edit still belongs to the node.
    let stale = || TEXT_REPLACE_NODE_STALE_ERROR.to_string();
    let content: String = line.characters().collect();
    let (before, after) = target.text_node_text.split_once(&content).ok_or_else(stale)?;
    let indent = line.text.len() - line.text.trim_start_matches(is_text_padding).len();
    let start = indent.checked_sub(before.len()).ok_or_else(stale)?;
    let end = line.text.trim_end_matches(is_text_padding).len() + after.len();
    let node = line.text.get(start..end).ok_or_else(stale)?;
    let selected = selected_source_range(super::text_import::text_characters(node, false), old_text, target)?;
    let range = start + selected.start..start + selected.end;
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
    let (start, len) = if let Some(raw) = &line.lossy_utf8 {
        // Each malformed sequence occupies one replacement character in the decoded text.
        let mut original = range.clone();
        let mut decoded = 0;
        for chunk in raw.utf8_chunks() {
            decoded += chunk.valid().len();
            if decoded >= range.end {
                break;
            }
            let extra = char::REPLACEMENT_CHARACTER.len_utf8() - chunk.invalid().len();
            if decoded < range.start {
                original.start -= extra;
            }
            original.end -= extra;
            decoded += char::REPLACEMENT_CHARACTER.len_utf8();
        }
        (original.start, original.len())
    } else {
        // Re-encoding avoids tracking each character's source offset but assumes byte lengths stay the same.
        // Rare aliases such as CP936's single-byte € (0x80) can shift the edit range under GB18030.
        (
            encode_text_bytes(&line.text[..range.start], encoding, false)?.len(),
            encode_text_bytes(&line.text[range], encoding, false)?.len(),
        )
    };
    let offset = line.offset + start as u64;
    let old_len = len as u64;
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
) -> Result<Option<SourceTextUpdate>, String> {
    if old_text.is_empty() {
        return Err(TEXT_REPLACE_EMPTY_ERROR.to_string());
    }
    if old_text == new_text {
        return Err(TEXT_REPLACE_TEXT_STALE_ERROR.to_string());
    }

    let encoding = streaming_source_encoding(metadata)?;
    let target_section_index =
        generated_text_section_index(&target.section_href).ok_or_else(|| TEXT_REPLACE_NODE_STALE_ERROR.to_string())?;
    let mut reader = BufReader::new(fs::File::open(source_path).map_err(|error| error.to_string())?);
    let mut bytes = Vec::new();
    let mut offset = 0u64;
    let stale = || TEXT_REPLACE_NODE_STALE_ERROR.to_string();
    let mut read_text = |first: Option<SourceTextLine>, expected: &str| -> Result<Option<SourceTextLine>, String> {
        let mut read = |bytes: &mut Vec<u8>, offset: &mut u64| -> Result<bool, String> {
            let n = read_until_encoded_newline(&mut reader, &encoding, bytes).map_err(|e| e.to_string())?;
            *offset += n as u64;
            Ok(n != 0)
        };
        let first = match first {
            Some(line) => line,
            None => loop {
                bytes.clear();
                if !read(&mut bytes, &mut offset)? {
                    return Ok(None);
                }
                if let Some(line) = decode_source_line(&bytes, &encoding, offset)? {
                    break line;
                }
            },
        };
        let Some((first_line, _)) = expected.split_once('\n') else {
            return Ok(Some(first));
        };
        if !first.matches_paragraph(first_line.trim_end()) {
            return Ok(Some(first));
        }
        // Keep blank lines and byte offsets inside a multiline edit.
        for _ in expected.matches('\n') {
            if !read(&mut bytes, &mut offset)? {
                return Err(stale());
            }
        }
        decode_source_line(&bytes, &encoding, offset)
    };

    let mut pending = None;
    for index in 0..=target_section_index {
        let path = text_dir.join(format!("part{:04}.xhtml", index + 1));
        let xhtml = fs::read_to_string(path).map_err(|_| stale())?;
        let document = parse_edit_document(&xhtml)?;
        let title = document
            .descendants()
            .find(|n| n.has_tag_name("title"))
            .map(|n| n.text().unwrap_or_default())
            .ok_or_else(stale)?;
        // Keep DOM indexes. Trim before decoding so numeric whitespace entities remain content.
        let paragraphs = document
            .descendants()
            .filter(|n| n.has_tag_name("p"))
            .enumerate()
            .filter_map(|(index, paragraph)| {
                let node = paragraph.first_child()?;
                let raw = xhtml[node.range()].trim();
                (node.is_text() && !raw.is_empty()).then_some((index, raw))
            });
        let heading = heading_update.filter(|_| index == target_section_index);
        let line = read_text(pending.take(), title)?;
        // A generated title identical to the first TXT body line consumes that line as a heading.
        // Let paragraph validation reject a mismatch instead of backtracking across chapters.
        let matches_title = line.as_ref().is_some_and(|line| line.characters().eq(title.chars()));
        if heading.is_some() && !matches_title {
            // Generated titles exist only in the chapter and navigation documents.
            return Ok(None);
        }
        let line = line.ok_or_else(stale)?;
        let mut update = None;
        if matches_title {
            if let Some((old, new)) = heading {
                let mut target = target.clone();
                target.text_node_text = old.clone();
                target.start_offset = 0;
                target.end_offset = old.encode_utf16().count();
                update = Some(source_update_for_streamed_line(line, old, new, &encoding, &target)?);
            }
        } else {
            pending = Some(line);
        }

        // Validate the section before writing: repeated text can hide a one-line shift.
        for (paragraph_index, paragraph) in paragraphs {
            let line = read_text(pending.take(), paragraph)?.ok_or_else(stale)?;
            if !line.matches_paragraph(paragraph) {
                return Err(stale());
            }
            if index == target_section_index && target.paragraph_index == Some(paragraph_index) {
                update = Some(source_update_for_streamed_line(
                    line, old_text, new_text, &encoding, target,
                )?);
            }
        }
        if update.is_some() {
            return Ok(update);
        }
    }
    Err(stale())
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
    storage.writer()?.commit(|library| {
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
        let record = storage.compose_book(&book)?;
        Ok((book, record))
    })
}

fn resolve_unpacked_resource_path(unpacked_dir: &Path, href: &str) -> Result<PathBuf, String> {
    let opf_path = find_unpacked_opf_path(unpacked_dir)?;
    let opf_dir = opf_path.parent().unwrap_or(unpacked_dir);
    let href = href.split('#').next().unwrap_or("").replace('\\', "/");
    let href = percent_decode_path(&href);
    let normalized = normalize_relative_href(href);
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
    storage.writer()?.commit_if_changed(|library| {
        let Some(book) = library
            .books
            .iter_mut()
            .find(|book| book.id == id && book.scope == BookScope::Library)
        else {
            return Ok((None, false));
        };
        let now = now_ms();
        mark_book_content_updated_fields(book, now)?;
        book.updated_at = book.updated_at.max(Some(now));
        Ok((Some(book.clone()), true))
    })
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
    let managed_txt = source_format == BookSourceFormat::Txt && initial_book.source_storage == SourceStorage::Managed;
    let new_text = if managed_txt && new_text.contains('\r') {
        new_text.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        new_text
    };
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

    let source_update = if managed_txt {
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
        source_update.map(|update| (source_path, update))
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
