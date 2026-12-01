use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
    time::UNIX_EPOCH,
};

use encoding_rs::{
    BIG5, EUC_KR, Encoding, GB18030, SHIFT_JIS, UTF_8, UTF_16BE, UTF_16LE, WINDOWS_1250, WINDOWS_1251, WINDOWS_1252,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::*;
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextImportEncodingOption {
    pub(super) id: String,
    pub(super) label: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextImportSelection {
    pub(super) path: String,
    #[serde(default)]
    pub(super) encoding: Option<String>,
    #[serde(default)]
    pub(super) title: Option<String>,
    #[serde(default)]
    pub(super) creator: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextImportRulesInput {
    #[serde(default)]
    pub(super) group_patterns: Vec<String>,
    #[serde(default)]
    pub(super) chapter_patterns: Vec<String>,
    #[serde(default = "default_text_import_filename_patterns")]
    pub(super) filename_patterns: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TextImportStatus {
    Ready,
    NeedsReview,
    Error,
    Skipped,
}

impl TextImportStatus {
    fn as_str(self) -> &'static str {
        match self {
            TextImportStatus::Ready => "ready",
            TextImportStatus::NeedsReview => "needsReview",
            TextImportStatus::Error => "error",
            TextImportStatus::Skipped => "skipped",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextImportPreview {
    pub(super) path: String,
    pub(super) filename: String,
    pub(super) title: String,
    pub(super) creator: String,
    pub(super) encoding: String,
    pub(super) encoding_label: String,
    pub(super) confidence: String,
    pub(super) status: String,
    pub(super) selected: bool,
    pub(super) message: Option<String>,
    pub(super) sample: String,
    pub(super) chapters: Vec<TextImportChapterPreview>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextImportChapterPreview {
    pub(super) title: String,
    pub(super) level: u8,
    pub(super) role: String,
}

#[derive(Debug, Clone)]
pub(super) struct DecodedText {
    pub(super) text: String,
    pub(super) encoding: String,
    pub(super) encoding_label: String,
    pub(super) confidence: TextEncodingConfidence,
}

impl DecodedText {
    fn utf8(text: String) -> Self {
        Self {
            text,
            encoding: "utf-8".to_string(),
            encoding_label: "UTF-8".to_string(),
            confidence: TextEncodingConfidence::High,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum TextEncodingConfidence {
    High,
    Medium,
    Low,
    Failed,
}

#[derive(Debug, Clone)]
pub(super) struct TextImportDocument<'a> {
    pub(super) title: String,
    pub(super) creator: String,
    pub(super) sections: Vec<TextImportSection<'a>>,
    pub(super) chapters: Vec<TextImportChapterPreview>,
}

#[derive(Debug, Clone)]
pub(super) struct TextImportSection<'a> {
    pub(super) title: String,
    pub(super) parent: Option<String>,
    pub(super) paragraphs: Vec<&'a str>,
    pub(super) is_group: bool,
}

#[derive(Debug, Clone, Eq, Hash, PartialEq)]
pub(super) struct TextImportPreparedKey {
    identity: String,
}

#[derive(Debug, Clone)]
pub(super) struct TextImportSource {
    pub(super) path: PathBuf,
    pub(super) filename: String,
    pub(super) fallback_title: String,
    pub(super) fallback_creator: String,
    pub(super) size: u64,
    pub(super) hash: String,
    encoding: String,
}

#[derive(Debug, Clone)]
pub(super) struct PreparedTextImport {
    source: TextImportSource,
    original_bytes: Option<Vec<u8>>,
    pub(super) decoded: DecodedText,
}

pub(super) enum PreparedTextSelection {
    Referenced(Arc<TextImportSource>),
    Document {
        document: Arc<PreparedTextImport>,
        source_storage: SourceStorage,
        materialize: bool,
    },
}

impl PreparedTextSelection {
    fn source(&self) -> &TextImportSource {
        match self {
            Self::Referenced(source) => source,
            Self::Document { document, .. } => &document.source,
        }
    }
}

impl TextImportPreparedKey {
    pub(super) fn task_identity(&self) -> &str {
        &self.identity
    }
}

fn create_text_cover_svg(title: &str, creator: &str) -> String {
    let has_creator = !creator.is_empty();
    let title = escape_svg(title);
    let creator = escape_svg(creator);
    let creator_block = if has_creator {
        format!(
            r#"<foreignObject x="45" y="560" width="510" height="240">
                <div xmlns="http://www.w3.org/1999/xhtml" style="height:100%;box-sizing:border-box;display:flex;align-items:flex-start;justify-content:center;text-align:center;color:#776b5c;font-family:Noto Serif CJK SC, Source Han Serif SC, STSong, SimSun, serif;overflow:hidden;">
                    <div xmlns="http://www.w3.org/1999/xhtml" style="max-width:100%;font-size:48px;line-height:1.18;font-weight:700;overflow-wrap:anywhere;word-break:break-word;">{creator}</div>
                </div>
            </foreignObject>"#
        )
    } else {
        String::new()
    };

    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="600" height="800" viewBox="0 0 600 800" preserveAspectRatio="xMidYMid meet" data-flow-generated-cover="true">
            <title>{title}</title>
            <rect width="600" height="800" fill="#ead7b5"/>
            <foreignObject x="45" y="240" width="510" height="320">
                <div xmlns="http://www.w3.org/1999/xhtml" style="height:100%;box-sizing:border-box;display:flex;align-items:flex-start;justify-content:center;text-align:center;color:#3d3122;font-family:Noto Serif CJK SC, Source Han Serif SC, STSong, SimSun, serif;overflow:hidden;">
                <div xmlns="http://www.w3.org/1999/xhtml" style="max-width:100%;font-size:72px;line-height:1.12;font-weight:800;overflow-wrap:anywhere;word-break:break-word;">{title}</div>
                </div>
            </foreignObject>
            {creator_block}
        </svg>"##
    )
}

pub(super) fn create_text_cover_input(metadata: &Value, fallback_title: Option<&str>) -> Option<CoverInput> {
    let title = metadata
        .get("title")
        .and_then(Value::as_str)
        .map(clean_xml_text)
        .filter(|title| !title.is_empty())
        .or_else(|| fallback_title.map(clean_xml_text))
        .unwrap_or_default();
    if title.is_empty() {
        return None;
    }
    let creator = metadata
        .get("creator")
        .and_then(Value::as_str)
        .map(clean_xml_text)
        .unwrap_or_default();
    let svg = create_text_cover_svg(&title, &creator);

    Some(CoverInput {
        mime_type: "image/svg+xml".to_string(),
        extension: "svg".to_string(),
        data: svg.into_bytes(),
    })
}

pub(super) fn text_import_encoding_options() -> Vec<TextImportEncodingOption> {
    [
        ("auto", "Auto"),
        ("utf-8", "UTF-8"),
        ("gb18030", "GB18030"),
        ("big5", "Big5"),
        ("shift_jis", "Shift_JIS"),
        ("euc-kr", "EUC-KR"),
        ("windows-1250", "Windows-1250"),
        ("windows-1251", "Windows-1251"),
        ("windows-1252", "Windows-1252"),
    ]
    .into_iter()
    .map(|(id, label)| TextImportEncodingOption {
        id: id.to_string(),
        label: label.to_string(),
    })
    .collect()
}

fn text_encoding_by_id(id: &str) -> Option<(&'static str, &'static str, &'static Encoding)> {
    match id {
        "utf-8" => Some(("utf-8", "UTF-8", UTF_8)),
        "gb18030" => Some(("gb18030", "GB18030", GB18030)),
        "big5" => Some(("big5", "Big5", BIG5)),
        "shift_jis" => Some(("shift_jis", "Shift_JIS", SHIFT_JIS)),
        "euc-kr" => Some(("euc-kr", "EUC-KR", EUC_KR)),
        "windows-1250" => Some(("windows-1250", "Windows-1250", WINDOWS_1250)),
        "windows-1251" => Some(("windows-1251", "Windows-1251", WINDOWS_1251)),
        "windows-1252" => Some(("windows-1252", "Windows-1252", WINDOWS_1252)),
        _ => None,
    }
}

fn text_encoding_id_by_label(label: &str) -> Option<&'static str> {
    let normalized = label.trim().to_ascii_lowercase();
    match normalized.as_str() {
        "utf-8" | "utf8" => Some("utf-8"),
        "utf-16le" | "utf-16 le" => Some("utf-16le"),
        "utf-16be" | "utf-16 be" => Some("utf-16be"),
        "gb18030" => Some("gb18030"),
        "big5" | "big-5" => Some("big5"),
        "shift_jis" | "shift-jis" | "sjis" => Some("shift_jis"),
        "euc-kr" | "euckr" => Some("euc-kr"),
        "windows-1250" | "windows 1250" | "cp1250" => Some("windows-1250"),
        "windows-1251" | "windows 1251" | "cp1251" => Some("windows-1251"),
        "windows-1252" | "windows 1252" | "cp1252" => Some("windows-1252"),
        _ => None,
    }
}

pub(super) fn source_encoding_id_from_metadata(metadata: &Value) -> Option<String> {
    metadata
        .get("sourceEncodingId")
        .and_then(Value::as_str)
        .and_then(text_encoding_id_by_label)
        .map(str::to_string)
}

fn text_language_from_encoding(encoding: &str) -> Option<&'static str> {
    match encoding {
        "gb18030" => Some("zh"),
        "big5" => Some("zh-Hant"),
        "shift_jis" => Some("ja"),
        "euc-kr" => Some("ko"),
        _ => None,
    }
}

pub(super) fn decode_text_bytes(bytes: &[u8], encoding: Option<&str>) -> DecodedText {
    if let Some(encoding) = encoding.filter(|encoding| *encoding != "auto")
        && let Some((id, label, encoding)) = text_encoding_by_id(encoding)
    {
        let (text, had_errors) = decode_with_encoding(bytes, encoding);
        return DecodedText {
            text,
            encoding: id.to_string(),
            encoding_label: label.to_string(),
            confidence: if had_errors {
                TextEncodingConfidence::Medium
            } else {
                TextEncodingConfidence::High
            },
        };
    }

    if bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
        let text = String::from_utf8_lossy(&bytes[3..]).to_string();
        return DecodedText::utf8(text);
    }
    if bytes.starts_with(&[0xff, 0xfe]) {
        let (text, had_errors) = decode_with_encoding(&bytes[2..], UTF_16LE);
        return DecodedText {
            text,
            encoding: "utf-16le".to_string(),
            encoding_label: "UTF-16LE".to_string(),
            confidence: if had_errors {
                TextEncodingConfidence::Medium
            } else {
                TextEncodingConfidence::High
            },
        };
    }
    if bytes.starts_with(&[0xfe, 0xff]) {
        let (text, had_errors) = decode_with_encoding(&bytes[2..], UTF_16BE);
        return DecodedText {
            text,
            encoding: "utf-16be".to_string(),
            encoding_label: "UTF-16BE".to_string(),
            confidence: if had_errors {
                TextEncodingConfidence::Medium
            } else {
                TextEncodingConfidence::High
            },
        };
    }

    if let Ok(text) = std::str::from_utf8(bytes) {
        return DecodedText::utf8(text.to_string());
    }

    let sample = sample_text_bytes(&mut io::Cursor::new(bytes), bytes.len() as u64)
        .expect("sample ranges are within the supplied slice");
    let Some((id, label, encoding, score, had_errors)) = select_encoding_from_sample(&sample) else {
        return DecodedText {
            text: String::new(),
            encoding: "gb18030".to_string(),
            encoding_label: "GB18030".to_string(),
            confidence: TextEncodingConfidence::Failed,
        };
    };
    let (text, full_had_errors) = decode_with_encoding(bytes, encoding);
    DecodedText {
        text,
        encoding: id.to_string(),
        encoding_label: label.to_string(),
        confidence: if score < 10 {
            TextEncodingConfidence::Low
        } else if had_errors || full_had_errors {
            TextEncodingConfidence::Medium
        } else {
            TextEncodingConfidence::High
        },
    }
}

fn decode_with_encoding(bytes: &[u8], encoding: &'static Encoding) -> (String, bool) {
    let (text, had_errors) = encoding.decode_without_bom_handling(bytes);
    (text.into_owned(), had_errors)
}

pub(super) fn encode_text_bytes(text: &str, encoding: &str, write_bom: bool) -> Result<Vec<u8>, String> {
    match encoding {
        "utf-8" => {
            let mut bytes = Vec::with_capacity(text.len() + if write_bom { 3 } else { 0 });
            if write_bom {
                bytes.extend_from_slice(&[0xef, 0xbb, 0xbf]);
            }
            bytes.extend_from_slice(text.as_bytes());
            Ok(bytes)
        }
        "utf-16le" => {
            let mut bytes = Vec::with_capacity(text.len() * 2 + if write_bom { 2 } else { 0 });
            if write_bom {
                bytes.extend_from_slice(&[0xff, 0xfe]);
            }
            for unit in text.encode_utf16() {
                bytes.extend_from_slice(&unit.to_le_bytes());
            }
            Ok(bytes)
        }
        "utf-16be" => {
            let mut bytes = Vec::with_capacity(text.len() * 2 + if write_bom { 2 } else { 0 });
            if write_bom {
                bytes.extend_from_slice(&[0xfe, 0xff]);
            }
            for unit in text.encode_utf16() {
                bytes.extend_from_slice(&unit.to_be_bytes());
            }
            Ok(bytes)
        }
        other => {
            let Some((_, _, encoding)) = text_encoding_by_id(other) else {
                return Err(format!("Unsupported source text encoding: {other}"));
            };
            let (encoded, _, had_errors) = encoding.encode(text);
            if had_errors {
                return Err(format!("Text contains characters unsupported by {other}"));
            }
            Ok(encoded.into_owned())
        }
    }
}

fn sample_text_bytes(reader: &mut (impl Read + Seek), size: u64) -> io::Result<Vec<u8>> {
    const SAMPLE_SIZE: usize = 64 * 1024;
    let window = SAMPLE_SIZE as u64;
    if size <= 4 * window {
        reader.rewind()?;
        let mut sample = vec![0; size as usize];
        reader.read_exact(&mut sample)?;
        return Ok(sample);
    }
    let mut sample = vec![0; 3 * SAMPLE_SIZE];
    for (target, offset) in
        sample
            .as_chunks_mut::<SAMPLE_SIZE>()
            .0
            .iter_mut()
            .zip([0, size / 2 - window / 2, size - window])
    {
        reader.seek(SeekFrom::Start(offset))?;
        reader.read_exact(target)?;
    }
    Ok(sample)
}

fn select_encoding_from_sample(sample: &[u8]) -> Option<(&'static str, &'static str, &'static Encoding, i32, bool)> {
    let mut best = None;
    for id in [
        "gb18030",
        "big5",
        "shift_jis",
        "euc-kr",
        "windows-1250",
        "windows-1251",
        "windows-1252",
    ] {
        let (id, label, encoding) = text_encoding_by_id(id)?;
        let (text, had_errors) = decode_with_encoding(sample, encoding);
        let score = score_decoded_text(&text, had_errors);
        if best.as_ref().is_none_or(|(_, _, _, best_score, _)| score > *best_score) {
            best = Some((id, label, encoding, score, had_errors));
        }
    }
    best
}

fn score_decoded_text(text: &str, had_errors: bool) -> i32 {
    if text.is_empty() {
        return -1000;
    }

    let mut score = if had_errors { -80 } else { 0 };
    let mut readable = 0;
    let mut suspicious = 0;
    let mut cjk = 0;
    let mut kana = 0;
    let mut hangul = 0;
    let mut latin = 0;

    for ch in text.chars().take(20_000) {
        if ch == '\u{fffd}' {
            suspicious += 8;
            continue;
        }
        if ch.is_control() && !matches!(ch, '\r' | '\n' | '\t') {
            suspicious += 4;
            continue;
        }
        if matches!(ch, 'Ã' | 'Â' | '¤' | '€') {
            suspicious += 2;
        }
        if ch.is_whitespace() || ch.is_ascii_punctuation() {
            readable += 1;
            continue;
        }
        if contains_cjk_char(ch) {
            cjk += 1;
            readable += 3;
        } else if contains_kana_char(ch) {
            kana += 1;
            readable += 3;
        } else if contains_hangul_char(ch) {
            hangul += 1;
            readable += 3;
        } else if ch.is_alphanumeric() {
            latin += 1;
            readable += 2;
        } else {
            readable += 1;
        }
    }

    score += readable;
    score += (cjk + kana + hangul + latin).min(300);
    score -= suspicious * 20;
    score
}

fn contains_cjk_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3400..=0x4dbf
            | 0x4e00..=0x9fff
            | 0xf900..=0xfaff
            | 0x20000..=0x2a6df
            | 0x2a700..=0x2b73f
            | 0x2b740..=0x2b81f
            | 0x2b820..=0x2ceaf
    )
}

fn contains_kana_char(ch: char) -> bool {
    matches!(ch as u32, 0x3040..=0x30ff | 0x31f0..=0x31ff)
}

fn contains_hangul_char(ch: char) -> bool {
    matches!(ch as u32, 0xac00..=0xd7af | 0x1100..=0x11ff)
}

#[derive(Debug, Clone, Copy)]
enum TextImportRuleRole {
    Group,
    Chapter,
}

struct TextImportRule {
    role: TextImportRuleRole,
    regex: Regex,
}

fn default_text_import_filename_patterns() -> Vec<String> {
    vec!["《$title》.*作者：$author".to_string(), "《$title》.*".to_string()]
}

pub(super) fn default_text_import_rules_input() -> TextImportRulesInput {
    TextImportRulesInput {
        group_patterns: vec![
            r"^\s*第\s*[0-9一二三四五六七八九十零〇百千万两壹贰叁肆伍陆柒捌玖拾佰仟]+\s*[卷部集篇](?:\s+.+)?$"
                .to_string(),
            r"(?i)^\s*(Book|Part|Volume)\s+(?:[0-9]+|[IVXLCDM]+)(?:\s+.+)?$".to_string(),
        ],
        chapter_patterns: vec![
            r"^\s*第\s*[0-9一二三四五六七八九十零〇百千万两壹贰叁肆伍陆柒捌玖拾佰仟]+\s*[章回节](?:\s+.+)?$"
                .to_string(),
            r"^\s*(简介|序言|序|序章|前言|自序|楔子|后记|尾声|附录)(?:\s+.+)?$".to_string(),
            r"^\s*番外(?:\s*[0-9一二三四五六七八九十零〇百千万两壹贰叁肆伍陆柒捌玖拾佰仟]+)?(?:\s+.+)?$".to_string(),
            r"(?i)^\s*Chapter\s+(?:[0-9]+|[IVXLCDM]+)(?:\s+.+)?$".to_string(),
        ],
        filename_patterns: default_text_import_filename_patterns(),
    }
}

fn compile_text_import_rules(input: Option<&TextImportRulesInput>) -> Vec<TextImportRule> {
    let defaults;
    let input = match input {
        Some(input) => input,
        None => {
            defaults = default_text_import_rules_input();
            &defaults
        }
    };

    input
        .group_patterns
        .iter()
        .map(|pattern| (TextImportRuleRole::Group, pattern))
        .chain(
            input
                .chapter_patterns
                .iter()
                .map(|pattern| (TextImportRuleRole::Chapter, pattern)),
        )
        .filter_map(|(role, pattern)| {
            let pattern = pattern.trim();
            if pattern.is_empty() {
                return None;
            }

            Regex::new(pattern).ok().map(|regex| TextImportRule { role, regex })
        })
        .collect()
}

pub(super) fn parse_text_import_document<'a>(
    text: &'a str,
    title: &str,
    rules_input: Option<&TextImportRulesInput>,
) -> TextImportDocument<'a> {
    const TARGET_SECTION_CHARS: usize = 12_000;
    const MAX_SECTION_CHARS: usize = 40_000;

    let rules = compile_text_import_rules(rules_input);
    let mut sections = Vec::new();
    let mut current_parent: Option<String> = None;
    let mut current_title: Option<String> = None;
    let mut paragraphs: Vec<&'a str> = Vec::new();
    let mut found_heading = false;

    let flush_section = |sections: &mut Vec<TextImportSection<'a>>,
                         current_parent: &Option<String>,
                         current_title: &Option<String>,
                         paragraphs: &mut Vec<&'a str>| {
        if paragraphs.is_empty() {
            return;
        }
        if current_title.is_none()
            && let Some(group) = sections.last_mut().filter(|section| section.is_group)
        {
            group.paragraphs = std::mem::take(paragraphs);
            return;
        }
        let title = current_title
            .clone()
            .or_else(|| current_parent.clone())
            .unwrap_or_else(|| title.to_string());
        sections.push(TextImportSection {
            title,
            parent: current_parent.clone(),
            paragraphs: std::mem::take(paragraphs),
            is_group: false,
        });
    };

    for raw_line in text.split(['\r', '\n']) {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }

        if let Some(rule) = rules.iter().find(|rule| rule.regex.is_match(line)) {
            found_heading = true;
            flush_section(&mut sections, &current_parent, &current_title, &mut paragraphs);
            match rule.role {
                TextImportRuleRole::Group => {
                    sections.push(TextImportSection {
                        title: line.to_string(),
                        parent: None,
                        paragraphs: Vec::new(),
                        is_group: true,
                    });
                    current_parent = Some(line.to_string());
                    current_title = None;
                }
                TextImportRuleRole::Chapter => {
                    current_title = Some(line.to_string());
                }
            }
            continue;
        }

        paragraphs.push(line);
    }

    flush_section(&mut sections, &current_parent, &current_title, &mut paragraphs);

    if !found_heading || sections.is_empty() {
        let paragraphs = if !found_heading {
            sections.pop().map(|section| section.paragraphs).unwrap_or_default()
        } else {
            // Heading-only input has no body section; retain its source lines.
            text.split(['\r', '\n'])
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .collect()
        };
        let mut generated_sections =
            split_paragraphs_into_sections(title, None, paragraphs, TARGET_SECTION_CHARS, MAX_SECTION_CHARS);
        if generated_sections.is_empty() {
            generated_sections.push(TextImportSection {
                title: title.to_string(),
                parent: None,
                paragraphs: Vec::new(),
                is_group: false,
            });
        }
        let generated_chapters = text_sections_to_chapter_previews(&generated_sections);
        return TextImportDocument {
            title: title.to_string(),
            creator: String::new(),
            sections: generated_sections,
            chapters: generated_chapters,
        };
    }

    let sections = sections
        .into_iter()
        .flat_map(|section| {
            if section.is_group {
                vec![section]
            } else {
                split_paragraphs_into_sections(
                    &section.title,
                    section.parent,
                    section.paragraphs,
                    TARGET_SECTION_CHARS,
                    MAX_SECTION_CHARS,
                )
            }
        })
        .collect::<Vec<_>>();

    let chapters = text_sections_to_chapter_previews(&sections);

    TextImportDocument {
        title: title.to_string(),
        creator: String::new(),
        sections,
        chapters,
    }
}

fn text_sections_to_chapter_previews(sections: &[TextImportSection]) -> Vec<TextImportChapterPreview> {
    let mut chapters = Vec::new();

    for section in sections {
        chapters.push(TextImportChapterPreview {
            title: section.title.clone(),
            level: if section.is_group || section.parent.is_none() {
                1
            } else {
                2
            },
            role: if section.is_group {
                "group".to_string()
            } else {
                "chapter".to_string()
            },
        });
    }

    chapters
}

fn split_paragraphs_into_sections<'a>(
    title: &str,
    parent: Option<String>,
    paragraphs: Vec<&'a str>,
    target_chars: usize,
    max_chars: usize,
) -> Vec<TextImportSection<'a>> {
    let total_chars = paragraphs.iter().map(|p| p.chars().count()).sum::<usize>();
    if total_chars <= max_chars {
        return vec![TextImportSection {
            title: title.to_string(),
            parent,
            paragraphs,
            is_group: false,
        }];
    }

    let mut sections = Vec::new();
    let mut current = Vec::new();
    let mut current_chars = 0usize;
    let mut index = 1usize;

    for paragraph in paragraphs {
        let paragraph_chars = paragraph.chars().count();
        if !current.is_empty() && current_chars + paragraph_chars > target_chars {
            sections.push(TextImportSection {
                title: split_section_title(title, index),
                parent: parent.clone(),
                paragraphs: std::mem::take(&mut current),
                is_group: false,
            });
            index += 1;
            current_chars = 0;
        }
        current_chars += paragraph_chars;
        current.push(paragraph);
    }

    if !current.is_empty() {
        sections.push(TextImportSection {
            title: split_section_title(title, index),
            parent,
            paragraphs: current,
            is_group: false,
        });
    }

    sections
}

fn split_section_title(title: &str, index: usize) -> String {
    if index <= 1 {
        title.to_string()
    } else {
        format!("{title}（{index}）")
    }
}

fn text_import_file_title(path: &Path, filename: &str) -> String {
    path.file_stem()
        .map(|name| name.to_string_lossy().to_string())
        .filter(|title| !title.is_empty())
        .unwrap_or_else(|| filename.trim_end_matches(".txt").to_string())
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct TextImportFilenameMetadata {
    pub(super) title: String,
    pub(super) creator: String,
}

fn expand_text_import_filename_pattern(pattern: &str) -> Option<(String, bool)> {
    let mut expanded = String::with_capacity(pattern.len() + 32);
    let mut offset = 0;
    let mut in_character_class = false;
    let mut has_title = false;
    let mut has_author = false;

    while offset < pattern.len() {
        let rest = &pattern[offset..];
        let ch = rest.chars().next()?;
        let ch_len = ch.len_utf8();

        if ch == '\\' {
            expanded.push(ch);
            offset += ch_len;
            if offset < pattern.len() {
                let escaped = pattern[offset..].chars().next()?;
                expanded.push(escaped);
                offset += escaped.len_utf8();
            }
            continue;
        }

        if ch == '[' {
            in_character_class = true;
            expanded.push(ch);
            offset += ch_len;
            continue;
        }
        if ch == ']' && in_character_class {
            in_character_class = false;
            expanded.push(ch);
            offset += ch_len;
            continue;
        }
        if ch != '$' || in_character_class {
            expanded.push(ch);
            offset += ch_len;
            continue;
        }

        if rest.starts_with("$$") {
            expanded.push_str(r"\$");
            offset += 2;
            continue;
        }

        let (name, consumed) = if let Some(variable) = rest.strip_prefix("${") {
            let closing = variable.find('}')?;
            (&variable[..closing], closing + 3)
        } else {
            let name_len = rest[1..]
                .bytes()
                .take_while(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
                .count();
            if name_len == 0 {
                expanded.push('$');
                offset += 1;
                continue;
            }
            (&rest[1..1 + name_len], name_len + 1)
        };

        match name {
            "title" if !has_title => {
                expanded.push_str("(?<title>.+?)");
                has_title = true;
            }
            "author" if !has_author => {
                expanded.push_str("(?<author>.+?)");
                has_author = true;
            }
            _ => return None,
        }
        offset += consumed;
    }

    has_title.then(|| (format!(r"\A(?:{expanded})\z"), has_author))
}

pub(super) fn text_import_filename_metadata(
    path: &Path,
    rules: Option<&TextImportRulesInput>,
) -> TextImportFilenameMetadata {
    let filename = path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "book.txt".to_string());
    let fallback_title = text_import_file_title(path, &filename);
    let match_text = path
        .file_stem()
        .map(|name| name.to_string_lossy().to_string())
        .filter(|title| !title.is_empty())
        .unwrap_or_else(|| fallback_title.clone());
    let defaults;
    let patterns = match rules {
        Some(rules) => &rules.filename_patterns,
        None => {
            defaults = default_text_import_filename_patterns();
            &defaults
        }
    };

    for pattern in patterns {
        let Some((expanded, has_author)) = expand_text_import_filename_pattern(pattern.trim()) else {
            continue;
        };
        let Ok(regex) = Regex::new(&expanded) else {
            continue;
        };
        let Some(captures) = regex.captures(&match_text) else {
            continue;
        };
        let Some(whole_match) = captures.get(0) else {
            continue;
        };
        if whole_match.start() != 0 || whole_match.end() != match_text.len() {
            continue;
        }
        let Some(title) = captures.name("title").map(|value| value.as_str().trim()) else {
            continue;
        };
        if title.is_empty() {
            continue;
        }
        let creator = captures
            .name("author")
            .map(|value| value.as_str().trim())
            .unwrap_or_default();
        if has_author && creator.is_empty() {
            continue;
        }

        return TextImportFilenameMetadata {
            title: title.to_string(),
            creator: creator.to_string(),
        };
    }

    TextImportFilenameMetadata {
        title: fallback_title,
        creator: String::new(),
    }
}

pub(super) fn create_skipped_text_import_preview(prepared: &PreparedTextImport) -> TextImportPreview {
    TextImportPreview {
        path: path_to_client_string(&prepared.source.path),
        filename: prepared.source.filename.clone(),
        title: prepared.source.fallback_title.clone(),
        creator: prepared.source.fallback_creator.clone(),
        encoding: "auto".to_string(),
        encoding_label: "Auto".to_string(),
        confidence: "high".to_string(),
        status: TextImportStatus::Skipped.as_str().to_string(),
        selected: false,
        message: None,
        sample: String::new(),
        chapters: Vec::new(),
    }
}

fn normalized_text_import_encoding(encoding: Option<&str>) -> String {
    encoding
        .map(str::trim)
        .filter(|encoding| !encoding.is_empty())
        .unwrap_or("auto")
        .to_string()
}

fn text_import_rules_hash(rules: Option<&TextImportRulesInput>) -> String {
    let mut hasher = Sha256::new();
    if let Some(rules) = rules {
        for pattern in &rules.group_patterns {
            hasher.update(b"group\0");
            hasher.update(pattern.as_bytes());
            hasher.update(b"\0");
        }
        for pattern in &rules.chapter_patterns {
            hasher.update(b"chapter\0");
            hasher.update(pattern.as_bytes());
            hasher.update(b"\0");
        }
        for pattern in &rules.filename_patterns {
            hasher.update(b"filename\0");
            hasher.update(pattern.as_bytes());
            hasher.update(b"\0");
        }
    }
    let digest = hasher.finalize();
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn text_import_modified_nanos(metadata: &fs::Metadata) -> u128 {
    metadata
        .modified()
        .ok()
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or_default()
}

fn text_import_prepared_key_from_metadata(
    path: &Path,
    encoding: Option<&str>,
    rules: Option<&TextImportRulesInput>,
    metadata: &fs::Metadata,
) -> TextImportPreparedKey {
    TextImportPreparedKey {
        identity: format!(
            "{}:{}:{}:{}:{}",
            path_to_client_string(path),
            metadata.len(),
            text_import_modified_nanos(metadata),
            normalized_text_import_encoding(encoding),
            text_import_rules_hash(rules)
        ),
    }
}

pub(super) fn text_import_prepared_key(
    path: &Path,
    encoding: Option<&str>,
    rules: Option<&TextImportRulesInput>,
) -> Result<TextImportPreparedKey, String> {
    let metadata = fs::metadata(path).map_err(|error| error.to_string())?;
    Ok(text_import_prepared_key_from_metadata(path, encoding, rules, &metadata))
}

fn hash_text_import_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(super) fn create_text_import_error_preview(
    path: &Path,
    message: String,
    rules: Option<&TextImportRulesInput>,
) -> TextImportPreview {
    let filename = path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "book.txt".to_string());
    let metadata = text_import_filename_metadata(path, rules);

    TextImportPreview {
        path: path_to_client_string(path),
        filename,
        title: metadata.title,
        creator: metadata.creator,
        encoding: "auto".to_string(),
        encoding_label: "Auto".to_string(),
        confidence: "failed".to_string(),
        status: TextImportStatus::Error.as_str().to_string(),
        selected: false,
        message: Some(message),
        sample: String::new(),
        chapters: Vec::new(),
    }
}

fn prepare_text_import_entry(
    path: &Path,
    encoding: Option<&str>,
    rules: Option<&TextImportRulesInput>,
    key: TextImportPreparedKey,
) -> Result<Arc<PreparedTextImport>, String> {
    let bytes = fs::read(path).map_err(|error| error.to_string())?;
    let hash = hash_text_import_bytes(&bytes);
    let (decoded, original_bytes) = decode_import_source(bytes, encoding);
    let source = prepared_text_source(path, encoding, rules, key, hash, &decoded.encoding)?;
    Ok(Arc::new(PreparedTextImport {
        source,
        original_bytes,
        decoded,
    }))
}

fn prepared_text_source(
    path: &Path,
    encoding: Option<&str>,
    rules: Option<&TextImportRulesInput>,
    key: TextImportPreparedKey,
    hash: String,
    detected_encoding: &str,
) -> Result<TextImportSource, String> {
    let metadata = fs::metadata(path).map_err(|error| error.to_string())?;
    let latest_key = text_import_prepared_key_from_metadata(path, encoding, rules, &metadata);
    if latest_key != key {
        return Err("Text file changed while preparing import".to_string());
    }

    let filename = path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "book.txt".to_string());
    let filename_metadata = text_import_filename_metadata(path, rules);
    Ok(TextImportSource {
        path: path.to_path_buf(),
        filename,
        fallback_title: filename_metadata.title,
        fallback_creator: filename_metadata.creator,
        size: metadata.len(),
        hash,
        encoding: detected_encoding.to_string(),
    })
}

fn scan_referenced_text(path: &Path, encoding: Option<&str>) -> io::Result<(String, &'static str)> {
    let mut file = fs::File::open(path)?;
    let mut prefix = Vec::with_capacity(3);
    (&mut file).take(3).read_to_end(&mut prefix)?;
    file.rewind()?;
    let known_encoding = encoding
        .and_then(text_encoding_by_id)
        .map(|(id, _, _)| id)
        .or_else(|| Encoding::for_bom(&prefix).and_then(|(encoding, _)| text_encoding_id_by_label(encoding.name())));
    let mut buffer = [0u8; 64 * 1024];
    let mut hasher = Sha256::new();
    let mut size = 0;
    let mut check_utf8 = known_encoding.is_none();
    let mut carry = 0;
    loop {
        let read = file.read(&mut buffer[carry..])?;
        if read == 0 {
            break;
        }
        let end = carry + read;
        hasher.update(&buffer[carry..end]);
        size += read as u64;
        if check_utf8 {
            match std::str::from_utf8(&buffer[..end]) {
                Ok(_) => carry = 0,
                Err(error) if error.error_len().is_none() => {
                    // A UTF-8 character can straddle reads. Hash each byte only on its first read.
                    carry = end - error.valid_up_to();
                    buffer.copy_within(error.valid_up_to()..end, 0);
                }
                Err(_) => {
                    check_utf8 = false;
                    carry = 0;
                }
            }
        }
    }
    let id = if let Some(id) = known_encoding {
        id
    } else if check_utf8 && carry == 0 {
        "utf-8"
    } else {
        let sample = sample_text_bytes(&mut file, size)?;
        select_encoding_from_sample(&sample)
            .ok_or_else(|| io::Error::other("Unable to decode text file"))?
            .0
    };
    Ok((format!("{:x}", hasher.finalize()), id))
}

fn decode_import_source(bytes: Vec<u8>, encoding: Option<&str>) -> (DecodedText, Option<Vec<u8>>) {
    // Plain UTF-8 can serve as both the decoded text and the exact source to save.
    let bytes = if matches!(encoding, None | Some("auto" | "utf-8")) && !bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
        match String::from_utf8(bytes) {
            Ok(text) => return (DecodedText::utf8(text), None),
            Err(error) => error.into_bytes(),
        }
    } else {
        bytes
    };
    (decode_text_bytes(&bytes, encoding), Some(bytes))
}

pub(super) fn create_text_import_preview_from_prepared(
    prepared: &PreparedTextImport,
    rules: Option<&TextImportRulesInput>,
) -> TextImportPreview {
    let text = &prepared.decoded.text;
    let chapters = parse_text_import_document(text, &prepared.source.fallback_title, rules).chapters;
    let sample: String = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .take(8)
        .enumerate()
        .flat_map(|(index, line)| (index > 0).then_some('\n').into_iter().chain(line.chars()))
        .take(2048)
        .collect();
    let status = if sample.is_empty() || prepared.decoded.confidence == TextEncodingConfidence::Failed {
        TextImportStatus::Error
    } else if prepared.decoded.confidence == TextEncodingConfidence::Low {
        TextImportStatus::NeedsReview
    } else {
        TextImportStatus::Ready
    };

    TextImportPreview {
        path: path_to_client_string(&prepared.source.path),
        filename: prepared.source.filename.clone(),
        title: prepared.source.fallback_title.clone(),
        creator: prepared.source.fallback_creator.clone(),
        encoding: prepared.decoded.encoding.clone(),
        encoding_label: prepared.decoded.encoding_label.clone(),
        confidence: match prepared.decoded.confidence {
            TextEncodingConfidence::High => "high",
            TextEncodingConfidence::Medium => "medium",
            TextEncodingConfidence::Low => "low",
            TextEncodingConfidence::Failed => "failed",
        }
        .to_string(),
        status: status.as_str().to_string(),
        selected: status == TextImportStatus::Ready,
        message: if status == TextImportStatus::Error {
            Some("Unable to decode text file".to_string())
        } else if chapters.is_empty() {
            Some("No chapters detected; sections will be generated by length".to_string())
        } else {
            None
        },
        sample,
        chapters,
    }
}

pub(super) fn should_skip_prepared_text_import_preview(
    storage: &AppStorage,
    prepared: &PreparedTextImport,
) -> Result<bool, String> {
    let state = storage.lock_state()?;

    Ok(state.library.books.iter().any(|book| {
        book.scope == BookScope::Library
            && !has_unexported_book_changes(book)
            && same_source_path(&book.source_path, &prepared.source.path)
            && !book.source_hash.is_empty()
            && book.source_hash == prepared.source.hash
    }))
}

pub(super) fn prepare_text_import(
    storage: &AppStorage,
    tasks: &TaskService,
    path: &Path,
    encoding: Option<&str>,
    rules: Option<&TextImportRulesInput>,
) -> Result<Arc<PreparedTextImport>, String> {
    run_text_prepare(storage, tasks, path, encoding, rules, TaskKind::TxtPreview, |key| {
        prepare_text_import_entry(path, encoding, rules, key)
    })
}

pub(super) fn prepare_text_selection(
    storage: &AppStorage,
    tasks: &TaskService,
    path: &Path,
    encoding: Option<&str>,
    rules: Option<&TextImportRulesInput>,
    copy_source_file: bool,
) -> Result<PreparedTextSelection, String> {
    let materialize = eager_import_materialization_enabled();
    if copy_source_file || materialize {
        let document = prepare_text_import(storage, tasks, path, encoding, rules)?;
        if document.decoded.confidence == TextEncodingConfidence::Failed {
            return Err("Unable to decode text file".to_string());
        }
        return Ok(PreparedTextSelection::Document {
            document,
            source_storage: copy_source_file.into(),
            materialize,
        });
    }
    run_text_prepare(storage, tasks, path, encoding, rules, TaskKind::TxtReference, |key| {
        let (hash, id) = scan_referenced_text(path, encoding).map_err(|error| error.to_string())?;
        prepared_text_source(path, encoding, rules, key, hash, id).map(Arc::new)
    })
    .map(PreparedTextSelection::Referenced)
}

fn run_text_prepare<T: Clone + Send + Sync + 'static>(
    storage: &AppStorage,
    tasks: &TaskService,
    path: &Path,
    encoding: Option<&str>,
    rules: Option<&TextImportRulesInput>,
    kind: TaskKind,
    prepare: impl FnOnce(TextImportPreparedKey) -> Result<T, String>,
) -> Result<T, String> {
    let key = text_import_prepared_key(path, encoding, rules)?;
    let task_key = TaskKey::new(kind, key.task_identity().to_string());
    tasks.get_or_run(task_key, TaskPriority::Foreground, move || {
        tasks.run_cpu(TaskPriority::Foreground, || {
            storage.note_text_import_prepare_run();
            storage.begin_text_import_prepare();
            let prepared = prepare(key);
            storage.end_text_import_prepare();
            prepared
        })
    })
}

fn materialize_text_publication(
    storage: &AppStorage,
    id: &str,
    prepared: &PreparedTextImport,
    metadata: &Value,
    rules: Option<&TextImportRulesInput>,
    cover: Option<&CoverInput>,
) -> Result<PathBuf, String> {
    let title = metadata.get("title").and_then(Value::as_str).unwrap_or_default();
    let creator = metadata.get("creator").and_then(Value::as_str).unwrap_or_default();
    let document = parse_text_import_document(&prepared.decoded.text, title, rules);
    let language = text_language_from_encoding(&prepared.decoded.encoding);
    let unpacked_dir = storage.book_dir(id).join(UNPACKED_DIR);
    if unpacked_dir.exists() {
        fs::remove_dir_all(&unpacked_dir).map_err(|error| error.to_string())?;
    }

    let meta_inf = unpacked_dir.join("META-INF");
    let oebps = unpacked_dir.join("OEBPS");
    let images_dir = oebps.join("Images");
    let text_dir = oebps.join("Text");
    let styles_dir = oebps.join("Styles");
    fs::create_dir_all(&meta_inf).map_err(|error| error.to_string())?;
    fs::create_dir_all(&images_dir).map_err(|error| error.to_string())?;
    fs::create_dir_all(&text_dir).map_err(|error| error.to_string())?;
    fs::create_dir_all(&styles_dir).map_err(|error| error.to_string())?;
    fs::write(unpacked_dir.join("mimetype"), "application/epub+zip").map_err(|error| error.to_string())?;

    fs::write(
        meta_inf.join("container.xml"),
        r#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#,
    )
    .map_err(|error| error.to_string())?;

    fs::write(styles_dir.join("txt.css"), text_import_css()).map_err(|error| error.to_string())?;
    if document.sections.iter().any(|section| section.is_group) {
        fs::write(styles_dir.join("volumn-bg.css"), text_import_volume_background_css())
            .map_err(|error| error.to_string())?;
    }
    if let Some(cover) = cover {
        write_text_cover_to_unpacked(storage, id, cover)?;
    }

    let mut volume_number = None;
    for (index, section) in document.sections.iter().enumerate() {
        if section.is_group {
            volume_number = Some(volume_number.unwrap_or(0) + 1);
        }
        fs::write(
            text_dir.join(format!("part{:04}.xhtml", index + 1)),
            text_section_xhtml_for_volume(section, volume_number, language),
        )
        .map_err(|error| error.to_string())?;
    }

    fs::write(oebps.join("nav.xhtml"), text_nav_xhtml(&document, language)).map_err(|error| error.to_string())?;
    let opf = if creator == document.creator {
        text_content_opf(&document, &prepared.decoded.encoding_label, language)
    } else {
        text_content_opf_with_metadata(
            &document,
            &document.title,
            creator,
            &prepared.decoded.encoding_label,
            language,
        )
    };
    fs::write(oebps.join("content.opf"), opf).map_err(|error| error.to_string())?;

    Ok(unpacked_dir.join("OEBPS/content.opf"))
}

pub(super) fn materialize_library_text_publication(storage: &AppStorage, book: &StoredBook) -> Result<PathBuf, String> {
    let source_path = available_book_source_path(storage, book)?;
    let encoding = source_encoding_id_from_metadata(&book.metadata);
    let rules = Some(storage.text_import_rules()?);
    let key = text_import_prepared_key(&source_path, encoding.as_deref(), rules.as_ref())?;
    let prepared = prepare_text_import_entry(&source_path, encoding.as_deref(), rules.as_ref(), key)?;
    let cover = fs::read(storage.book_dir(&book.id).join("cover.svg"))
        .ok()
        .filter(|data| !data.is_empty())
        .map(|data| CoverInput {
            mime_type: "image/svg+xml".to_string(),
            extension: "svg".to_string(),
            data,
        })
        .or_else(|| create_text_cover_input(&book.metadata, None));
    materialize_text_publication(
        storage,
        &book.id,
        &prepared,
        &book.metadata,
        rules.as_ref(),
        cover.as_ref(),
    )
}

pub(super) fn text_import_css() -> &'static str {
    r#"html,
body {
  margin: 0;
  padding: 0;
}

.flow-txt-volume-page {
  box-sizing: border-box;
  min-height: 100vh;
}

.flow-txt-volume,
.flow-txt-chapter {
  font-weight: 700;
  line-height: 1.5;
  text-align: center;
  text-indent: 0;
}

.flow-txt-volume-label,
.flow-txt-volume-title,
.flow-txt-chapter-label,
.flow-txt-chapter-title {
  display: block;
}

.flow-txt-volume {
  position: relative;
  top: 25vh;
  margin: 0;
  font-size: 1.45em;
}

.flow-txt-chapter {
  margin: 1em 0 0.75em;
  font-size: 1.25em;
}

/* Optional chapter artwork.
Add images to Images/ and the OPF manifest, then copy the desired rules outside this comment.
Use has-chapter-art on pages with artwork; v1, v2, etc. select per-volume images.

.has-chapter-art .flow-txt-chapter {
  padding-top: 37.5%;
  padding-top: calc(37.5% + 1em);
  padding-top: calc(min(37.5%, 10em) + 1em);
  background-position: center top;
  background-size: 90% auto;
  background-size: min(90%, 24em) auto;
  background-repeat: no-repeat;
  background-image: url("../Images/chapter.png");
}

.has-chapter-art.v1 .flow-txt-chapter {
  background-image: url("../Images/chapter-1.png");
}
*/

.flow-txt-body {
  line-height: 1.5;
  text-align: justify;
  text-indent: 2em;
}

.flow-txt-body p {
  margin: 0 0 0.75em;
  text-align: justify;
  text-indent: 2em;
}

.flow-txt-volume-page .flow-txt-body {
  position: relative;
  top: 25vh;
  margin-top: 1.4em;
}

.flow-txt-volume-page .flow-txt-body,
.flow-txt-volume-page .flow-txt-body p {
  text-align: center !important;
  text-indent: 0 !important;
}
"#
}

fn text_import_volume_background_css() -> &'static str {
    r#"/* Optional volume backgrounds. Link this file from volume pages only.
Add images to Images/ and the OPF manifest, then copy the desired rules outside this comment.
Use a shared image or override it for v1, v2, etc.

.flow-txt-volume-page {
  background-position: center;
  background-size: cover;
  background-repeat: no-repeat;
  background-image: url("../Images/volume.jpg");
}

.flow-txt-volume-page.v1 {
  background-image: url("../Images/volume-1.jpg");
}
*/
"#
}

static TEXT_GROUP_TITLE_PARTS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^(?P<label>第[0-9一二三四五六七八九十零〇百千万两壹贰叁肆伍陆柒捌玖拾佰仟]+[卷部集篇]|(?:Book|Part|Volume)\s+(?:[0-9]+|[IVXLCDM]+))\s+(?P<title>.+)$",
    )
    .expect("valid TXT group title-parts regex")
});

static TEXT_CHAPTER_TITLE_PARTS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^(?P<label>第[0-9一二三四五六七八九十零〇百千万两壹贰叁肆伍陆柒捌玖拾佰仟]+[章回节]|简介|序言|序章|前言|自序|楔子|后记|尾声|附录|序|番外[0-9一二三四五六七八九十零〇百千万两壹贰叁肆伍陆柒捌玖拾佰仟]*|Chapter\s+(?:[0-9]+|[IVXLCDM]+))\s+(?P<title>.+)$",
    )
    .expect("valid TXT chapter title-parts regex")
});

fn text_heading_parts(title: &str, is_group: bool) -> Option<(&str, &str)> {
    let captures = if is_group {
        TEXT_GROUP_TITLE_PARTS.captures(title)
    } else {
        TEXT_CHAPTER_TITLE_PARTS.captures(title)
    }?;
    Some((captures.name("label")?.as_str(), captures.name("title")?.as_str()))
}

fn text_heading_xhtml(section: &TextImportSection) -> String {
    let (tag, class, label_class, title_class) = if section.is_group {
        (
            "h1",
            "flow-txt-volume",
            "flow-txt-volume-label",
            "flow-txt-volume-title",
        )
    } else {
        (
            "h2",
            "flow-txt-chapter",
            "flow-txt-chapter-label",
            "flow-txt-chapter-title",
        )
    };

    if let Some((label, title)) = text_heading_parts(&section.title, section.is_group) {
        let separator = &section.title[label.len()..section.title.len() - title.len()];
        format!(
            "  <{tag} class=\"{class}\"><span class=\"{label_class}\">{}</span>{separator}<span class=\"{title_class}\">{}</span></{tag}>\n",
            escape_xml(label),
            escape_xml(title)
        )
    } else {
        format!(
            "  <{tag} class=\"{class}\">\n    {}\n  </{tag}>\n",
            escape_xml(&section.title)
        )
    }
}

#[cfg(test)]
pub(super) fn text_section_xhtml(section: &TextImportSection) -> String {
    text_section_xhtml_for_volume(section, None, None)
}

fn text_xhtml_lang_attribute(language: Option<&str>) -> String {
    language
        .map(|tag| format!(" lang=\"{}\"", escape_xml(tag)))
        .unwrap_or_default()
}

pub(super) fn text_section_xhtml_for_volume(
    section: &TextImportSection,
    volume_number: Option<usize>,
    language: Option<&str>,
) -> String {
    let heading = section.title.clone();
    let mut body = text_heading_xhtml(section);
    let lang = text_xhtml_lang_attribute(language);

    if !section.paragraphs.is_empty() {
        body.push_str("  <div class=\"flow-txt-body\" data-flow-body-text=\"true\">\n");
        for paragraph in &section.paragraphs {
            body.push_str(&format!("    <p>{}</p>\n", escape_xml(paragraph)));
        }
        body.push_str("  </div>\n");
    }

    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml"{lang}>
<head>
  <title>{}</title>
  <link rel="stylesheet" type="text/css" href="../Styles/txt.css"/>{}
</head>
<body class="{}{}{}">
{}</body>
</html>"#,
        escape_xml(&heading),
        if section.is_group {
            "\n  <link rel=\"stylesheet\" type=\"text/css\" href=\"../Styles/volumn-bg.css\"/>"
        } else {
            ""
        },
        if section.is_group {
            "flow-txt-volume-page"
        } else {
            "flow-txt-chapter-page"
        },
        if !section.is_group && volume_number.is_some() {
            " has-chapter-art"
        } else {
            ""
        },
        volume_number.map(|number| format!(" v{number}")).unwrap_or_default(),
        body
    )
}

pub(super) fn text_nav_xhtml(document: &TextImportDocument, language: Option<&str>) -> String {
    let mut nav = String::new();
    let mut group_open = false;
    let mut group_index = 0usize;
    let lang = text_xhtml_lang_attribute(language);

    for (index, section) in document.sections.iter().enumerate() {
        if section.is_group {
            if group_open {
                nav.push_str("</ol></li>");
            }
            group_index += 1;
            group_open = true;
            nav.push_str(&format!(
                r#"<li id="txt-group-{group_index:04}"><a href="Text/part{:04}.xhtml">{}</a><ol>"#,
                index + 1,
                escape_xml(&section.title)
            ));
            continue;
        }

        if section.parent.is_none() && group_open {
            nav.push_str("</ol></li>");
            group_open = false;
        }

        nav.push_str(&format!(
            r#"<li><a href="Text/part{:04}.xhtml">{}</a></li>"#,
            index + 1,
            escape_xml(&section.title)
        ));
    }

    if group_open {
        nav.push_str("</ol></li>");
    }

    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"{lang}>
<head>
  <title>{}</title>
</head>
<body>
  <nav epub:type="toc" id="toc">
    <h1>{}</h1>
    <ol>{}</ol>
  </nav>
</body>
</html>"#,
        escape_xml(&document.title),
        escape_xml(&document.title),
        nav
    )
}

pub(super) fn text_content_opf(document: &TextImportDocument, encoding_label: &str, language: Option<&str>) -> String {
    text_content_opf_with_metadata(document, &document.title, &document.creator, encoding_label, language)
}

fn text_content_opf_with_metadata(
    document: &TextImportDocument,
    title: &str,
    creator: &str,
    encoding_label: &str,
    language: Option<&str>,
) -> String {
    let language = escape_xml(language.unwrap_or("und"));
    let manifest_items = document
        .sections
        .iter()
        .enumerate()
        .map(|(index, _)| {
            format!(
                r#"<item id="part{0:04}" href="Text/part{0:04}.xhtml" media-type="application/xhtml+xml"/>"#,
                index + 1
            )
        })
        .collect::<Vec<_>>()
        .join("\n    ");
    let spine_items = document
        .sections
        .iter()
        .enumerate()
        .map(|(index, _)| format!(r#"<itemref idref="part{:04}"/>"#, index + 1))
        .collect::<Vec<_>>()
        .join("\n    ");

    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="book-id">{}</dc:identifier>
    <dc:title>{}</dc:title>
    <dc:creator>{}</dc:creator>
    <dc:language>{language}</dc:language>
    <meta name="cover" content="cover-image"/>
    <meta property="source-format">txt</meta>
    <meta property="source-encoding">{}</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="style" href="Styles/txt.css" media-type="text/css"/>{}
    <item id="cover-image" href="Images/cover.svg" media-type="image/svg+xml" properties="cover-image"/>
    {}
  </manifest>
  <spine>
    {}
  </spine>
</package>"#,
        escape_xml(title),
        escape_xml(title),
        escape_xml(creator),
        escape_xml(encoding_label),
        if document.sections.iter().any(|section| section.is_group) {
            "\n    <item id=\"volumn-bg\" href=\"Styles/volumn-bg.css\" media-type=\"text/css\"/>"
        } else {
            ""
        },
        manifest_items,
        spine_items
    )
}

pub(super) fn write_text_cover_to_unpacked(storage: &AppStorage, id: &str, cover: &CoverInput) -> Result<(), String> {
    if cover.mime_type != "image/svg+xml" || cover.data.is_empty() {
        return Ok(());
    }

    let unpacked_dir = storage.book_dir(id).join(UNPACKED_DIR);
    if !unpacked_dir.exists() {
        return Ok(());
    }
    let images_dir = unpacked_dir.join("OEBPS").join("Images");
    fs::create_dir_all(&images_dir).map_err(|error| error.to_string())?;
    fs::write(images_dir.join("cover.svg"), &cover.data).map_err(|error| error.to_string())
}

fn escape_xml(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for (source, character) in text_characters(value, false) {
        match (source.len() > character.len_utf8(), character) {
            (true, _) => escaped.push_str(source),
            (_, '&') => escaped.push_str("&amp;"),
            (_, '<') => escaped.push_str("&lt;"),
            (_, '>') => escaped.push_str("&gt;"),
            (_, '"') => escaped.push_str("&quot;"),
            _ => escaped.push(character),
        }
    }

    escaped
}

fn numeric_character_reference(value: &str) -> Option<(usize, char)> {
    let reference = value.strip_prefix("&#")?;
    let (radix, prefix_len, digits) = if let Some(hex_digits) = reference.strip_prefix('x') {
        (16, 1, hex_digits)
    } else {
        (10, 0, reference)
    };
    let digit_len = digits
        .bytes()
        .take_while(|byte| byte.is_ascii_digit() || (radix == 16 && byte.is_ascii_hexdigit()))
        .count();
    if digit_len == 0 || digits.as_bytes().get(digit_len) != Some(&b';') {
        return None;
    }

    let codepoint = u32::from_str_radix(&digits[..digit_len], radix).ok()?;
    if !matches!(codepoint, 0x9 | 0xa | 0xd | 0x20..=0xd7ff | 0xe000..=0xfffd | 0x10000..=0x10ffff) {
        return None;
    }
    Some((2 + prefix_len + digit_len + 1, char::from_u32(codepoint)?))
}

// Match the single entity-decoding pass performed when generated XHTML is parsed.
pub(super) fn text_characters(mut value: &str, xml_entities: bool) -> impl Iterator<Item = (&str, char)> {
    std::iter::from_fn(move || {
        let character = value.chars().next()?;
        let reference = numeric_character_reference(value).or_else(|| {
            if !xml_entities || character != '&' {
                return None;
            }
            [
                ("&amp;", '&'),
                ("&lt;", '<'),
                ("&gt;", '>'),
                ("&quot;", '"'),
                ("&apos;", '\''),
                ("&nbsp;", '\u{a0}'),
            ]
            .into_iter()
            .find_map(|(entity, character)| value.starts_with(entity).then_some((entity.len(), character)))
        });
        let (len, character) = reference.unwrap_or((character.len_utf8(), character));
        let (source, remaining) = value.split_at(len);
        value = remaining;
        Some((source, character))
    })
}

fn escape_svg(value: &str) -> String {
    value.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

pub(super) fn import_text_path_impl(
    storage: &AppStorage,
    tasks: &TaskService,
    prepared: PreparedTextSelection,
    import: &TextImportSelection,
    rules: Option<&TextImportRulesInput>,
    import_index: Option<&mut BookImportLookupIndex>,
) -> Result<Option<(BookRecord, ImportFinalizer)>, String> {
    let _import_guard = if import_index.is_none() {
        Some(storage.lock_import()?)
    } else {
        None
    };
    let source = prepared.source();
    let id = import_support::import_book_id(storage, import_index.as_deref(), &source.path, &source.hash)?;
    let size = source.size;
    tasks.run_book_exclusive(&id, TaskPriority::Foreground, || {
        let _cache_flush_guard = storage
            .inner
            .derived_cache_flush_lock
            .lock()
            .map_err(|_| "derived cache flush lock poisoned".to_string())?;
        // A reader can hold the book lock while waiting for an I/O permit.
        tasks.run_io_observed(storage.root(), size, TaskPriority::Foreground, || {
            import_text_path_locked(storage, prepared, import, rules, import_index)
        })
    })
}

fn import_text_path_locked(
    storage: &AppStorage,
    prepared: PreparedTextSelection,
    import: &TextImportSelection,
    rules: Option<&TextImportRulesInput>,
    mut import_index: Option<&mut BookImportLookupIndex>,
) -> Result<Option<(BookRecord, ImportFinalizer)>, String> {
    fs::create_dir_all(books_root(storage.root())).map_err(|error| error.to_string())?;

    let source = prepared.source();
    let path = &source.path;
    let source_path = path.to_path_buf();
    let source_storage = match &prepared {
        PreparedTextSelection::Referenced(_) => SourceStorage::Referenced,
        PreparedTextSelection::Document { source_storage, .. } => *source_storage,
    };

    let hash = source.hash.clone();
    let size = source.size;
    let name = source.filename.clone();
    let fallback_title = source.fallback_title.clone();
    let title = import
        .title
        .as_deref()
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .map(str::to_string)
        .unwrap_or(fallback_title);
    let creator = import
        .creator
        .as_deref()
        .map(|creator| creator.trim().to_string())
        .unwrap_or_else(|| source.fallback_creator.clone());

    let metadata = json!({
        "title": title,
        "creator": creator,
        "sourceEncodingId": source.encoding,
    });

    let (mut book, id, should_copy, adopt_source_only, is_new) = {
        let state = storage.lock_state()?;
        let existing = existing_book_import(import_index.as_deref(), &state.library.books, &source_path, &hash);

        if let Some(ExistingBookImport::SameContent(index)) = existing {
            let mut book = state.library.books[index].clone();
            let source_changed = book.name != name || book.source_path != source_path;
            book.name = name.clone();
            book.size = size;
            book.source_path = source_path.clone();
            if source_changed {
                book.updated_at = Some(now_ms());
            }
            let id = book.id.clone();
            (book, id, false, false, false)
        } else if let Some(ExistingBookImport::AdoptSource(index)) = existing {
            let mut book = state.library.books[index].clone();
            book.name = name.clone();
            adopt_book_source_fields(&mut book, hash.clone(), size)?;
            book.source_storage = source_storage;
            book.source_path = source_path.clone();
            book.updated_at = Some(now_ms());
            let id = book.id.clone();
            (book, id, false, true, false)
        } else if let Some(ExistingBookImport::ReplaceContent(index)) = existing {
            let mut book = state.library.books[index].clone();
            book.name = name.clone();
            adopt_book_source_fields(&mut book, hash.clone(), size)?;
            book.generated_cover = true;
            book.content_mode = BookContentMode::Normal;
            book.source_storage = source_storage;
            book.source_path = source_path.clone();
            book.updated_at = Some(now_ms());
            book.metadata["sourceEncodingId"] = Value::String(source.encoding.clone());
            let id = book.id.clone();
            (book, id, true, false, false)
        } else if matches!(existing, Some(ExistingBookImport::Skip)) {
            return Ok(None);
        } else {
            let created_at = now_ms();
            let id = id_from_hash(&hash);
            let book = StoredBook {
                id: id.clone(),
                scope: BookScope::Library,
                name: name.clone(),
                size,
                reading_status: None,
                source_format: BookSourceFormat::Txt,
                generated_cover: true,
                content_edited_at: None,
                word_count: None,
                source_hash: hash.clone(),
                source_revision: 1,
                revision: 1,
                latest_export_revision: None,
                latest_export_hash: None,
                content_mode: BookContentMode::Normal,
                editable: true,
                source_storage,
                source_path: source_path.clone(),
                metadata: metadata.clone(),
                created_at,
                updated_at: None,
                last_read_at: None,
                cfi: None,
                percentage: None,
                tag_ids: Vec::new(),
            };
            (book, id, true, false, true)
        }
    };
    let effective_metadata = book.metadata.clone();

    let mut file_transaction = None;
    let result = (|| -> Result<Option<(BookRecord, ImportFinalizer)>, String> {
        if adopt_source_only {
            storage.remove_derived_memory_cache_data(&id);
            remove_book_derived_cache_files(storage, &id)?;
        }
        if should_copy {
            storage.remove_derived_memory_cache_data(&id);
            file_transaction = Some(ImportFileTransaction::begin(storage, &id)?);
            let cover = create_text_cover_input(&effective_metadata, path.file_stem().and_then(|name| name.to_str()));
            if let PreparedTextSelection::Document {
                document, materialize, ..
            } = &prepared
            {
                if source_storage == SourceStorage::Managed {
                    let bytes = document
                        .original_bytes
                        .as_deref()
                        .unwrap_or(document.decoded.text.as_bytes());
                    fs::write(storage.book_dir(&id).join(SOURCE_TEXT_FILE), bytes)
                        .map_err(|error| error.to_string())?;
                }
                if *materialize {
                    materialize_text_publication(storage, &id, document, &effective_metadata, rules, cover.as_ref())?;
                }
            }
            write_cover(storage, &id, cover)?;
        }

        let record = {
            let mut state = storage.lock_state()?;
            let stored_index = import_support::commit_imported_book_record(
                &mut state.library.books,
                &mut book,
                is_new,
                import_index.as_deref(),
            )?;
            let record = storage.compose_book(&book)?;
            if let Some(index) = import_index.as_deref_mut() {
                index.remember(stored_index, &book);
            }
            record
        };

        storage.mark_library_dirty();
        Ok(Some((record, ImportFinalizer::new(file_transaction.take(), is_new))))
    })();

    if let Err(original_error) = &result
        && let Some(transaction) = file_transaction
        && let Err(error) = transaction.rollback()
    {
        return Err(format!(
            "{original_error}; failed to roll back text import files: {error}"
        ));
    }
    result
}

pub fn is_epub_file(path: &Path) -> bool {
    path.is_file()
        && path
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("epub"))
}

pub fn is_txt_file(path: &Path) -> bool {
    path.is_file()
        && path
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("txt"))
}
