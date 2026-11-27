use skrifa::{
    FontRef, MetadataProvider,
    attribute::Style,
    raw::{FileRef, TableProvider, tables::meta::DLNG},
    string::{LocalizedString, StringId},
};
use std::{collections::BTreeMap, fs::File, path::Path};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFont {
    name: String,
    #[serde(skip)]
    postscript: String,
    source: FontSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    weight: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    style: Option<&'static str>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
enum FontSource {
    Family(String),
    Local(String),
}

impl SystemFont {
    fn sort_key(&self) -> (&str, bool, &str) {
        (
            &self.name,
            matches!(self.source, FontSource::Local(_)),
            &self.postscript,
        )
    }
}

fn visit_fonts(mut visit: impl FnMut(&FontRef, &Path, u32)) {
    let mut files = platform::files();
    files.sort();
    files.dedup();
    for path in files {
        let Ok(file) = File::open(&path) else { continue };
        // Map installed fonts read-only. Only metadata pages need to be faulted in.
        let Ok(data) = (unsafe { memmap2::Mmap::map(&file) }) else {
            continue;
        };
        let Ok(collection) = FileRef::new(&data) else { continue };
        for (index, font) in collection.fonts().enumerate() {
            if let Ok(font) = font {
                visit(&font, &path, index as u32);
            }
        }
    }
}

pub fn list() -> Vec<SystemFont> {
    let mut fonts = Vec::new();
    visit_fonts(|font, _path, _index| {
        fonts.extend(font_option(font, || {
            #[cfg(windows)]
            {
                platform::render_family(_path, _index).ok()
            }
            #[cfg(not(windows))]
            {
                None
            }
        }));
    });
    // Stable sort preserves file and collection index order for identical metadata.
    fonts.sort_by(|a, b| a.sort_key().cmp(&b.sort_key()));
    fonts.dedup_by(|a, b| a.name == b.name);
    fonts
}

#[derive(Default)]
struct Names {
    family: String,
    style: String,
    full: String,
    typographic_family: String,
    typographic_style: String,
}

impl Names {
    fn family(&self) -> &str {
        if self.typographic_family.is_empty() {
            &self.family
        } else {
            &self.typographic_family
        }
    }

    fn display(&self, variable: bool) -> Option<String> {
        if !variable && !self.full.is_empty() {
            return Some(self.full.clone());
        }
        let family = self.family();
        if family.is_empty() {
            return None;
        }
        let style = if self.typographic_family.is_empty() {
            &self.style
        } else {
            &self.typographic_style
        };
        if variable || style.is_empty() || style.eq_ignore_ascii_case("regular") || family.ends_with(style.as_str()) {
            Some(family.to_owned())
        } else {
            Some(format!("{family} {style}"))
        }
    }
}

fn design_languages<'a>(font: &FontRef<'a>) -> Option<&'a str> {
    let table = font.meta().ok()?;
    let map = table.data_maps().iter().find(|map| map.tag() == DLNG)?;
    let start = map.data_offset().to_u32() as usize;
    let bytes = table
        .offset_data()
        .as_bytes()
        .get(start..)?
        .get(..map.data_length() as usize)?;
    std::str::from_utf8(bytes).ok()
}

fn matches_design(language: &str, design: &str) -> bool {
    if language.is_empty() {
        return false;
    }
    let primary = language.split('-').next().unwrap_or(language);
    design.split(',').map(str::trim).any(|tag| match tag {
        "Hans" => matches!(language, "zh-CN" | "zh-SG") || language.contains("-Hans"),
        "Hant" => matches!(language, "zh-TW" | "zh-HK" | "zh-MO") || language.contains("-Hant"),
        "Jpan" | "Kana" | "Hira" | "Hrkt" => primary == "ja",
        "Kore" | "Hang" => primary == "ko",
        _ => {
            language.eq_ignore_ascii_case(tag)
                || primary.eq_ignore_ascii_case(tag)
                || language.split('-').skip(1).any(|part| part.eq_ignore_ascii_case(tag))
        }
    })
}

// Only called for a saved selection missing from the current catalog.
pub fn resolve_legacy(value: &str) -> Option<String> {
    #[cfg(windows)]
    if let Some(name) = platform::legacy_variable_family(value) {
        return Some(name);
    }
    let value = value.to_lowercase();
    let mut best = None;
    let mut resolved = None;
    visit_fonts(|font, _, _| {
        let Some(rank) = legacy_match(font, &value) else { return };
        if best.is_some_and(|previous| previous < rank) {
            return;
        }
        let Some(candidate) = font_option(font, || None) else {
            return;
        };
        if best != Some(rank) {
            best = Some(rank);
            resolved = Some(candidate.name);
        } else if resolved.as_ref() != Some(&candidate.name) {
            resolved = None;
        }
    });
    resolved
}

fn legacy_match(font: &FontRef, value: &str) -> Option<u8> {
    let english = |id| {
        font.localized_strings(id)
            .filter(|record| record.language().is_some_and(|tag| tag.split('-').next() == Some("en")))
    };
    if english(StringId::FULL_NAME).any(|n| n.to_string().trim().to_lowercase() == value) {
        return Some(0);
    }
    let mut suffixes = std::collections::HashSet::new();
    let variable = font.fvar().is_ok();
    let mut rank = None;
    for id in [StringId::FAMILY_NAME, StringId::TYPOGRAPHIC_FAMILY_NAME] {
        for n in font.localized_strings(id) {
            let family = n.to_string().trim().to_lowercase();
            if family.is_empty() {
                continue;
            }
            if family == value && n.language().is_some_and(|tag| tag.split('-').next() == Some("en")) {
                let attrs = font.attributes();
                rank = Some(if attrs.weight.value() == 400.0 && attrs.style == Style::Normal {
                    1
                } else {
                    2
                });
            } else if variable && let Some(style) = value.strip_prefix(&family).and_then(|s| s.strip_prefix(' ')) {
                suffixes.insert(style);
            }
        }
    }
    if !suffixes.is_empty() {
        let table = font.name().ok()?;
        let ids: std::collections::HashSet<_> = font.named_instances().iter().map(|i| i.subfamily_name_id()).collect();
        if table.name_record().iter().any(|r| {
            ids.contains(&r.name_id())
                && suffixes.contains(LocalizedString::new(&table, r).to_string().to_lowercase().as_str())
        }) {
            return Some(0);
        }
    }
    rank
}

fn font_option(font: &FontRef, system_family: impl FnOnce() -> Option<String>) -> Option<SystemFont> {
    let variable = font.fvar().is_ok();
    let mut names = BTreeMap::<String, Names>::new();
    let table = font.name().ok()?;
    // A legacy record can repeat a Unicode name with an incorrect encoding declaration.
    for unicode in [true, false] {
        for record in table.name_record().iter().filter(|r| r.is_unicode() == unicode) {
            let field: fn(&mut Names) -> &mut String = match record.name_id() {
                StringId::FULL_NAME => |n| &mut n.full,
                StringId::FAMILY_NAME => |n| &mut n.family,
                StringId::SUBFAMILY_NAME => |n| &mut n.style,
                StringId::TYPOGRAPHIC_FAMILY_NAME => |n| &mut n.typographic_family,
                StringId::TYPOGRAPHIC_SUBFAMILY_NAME => |n| &mut n.typographic_style,
                _ => continue,
            };
            let localized = LocalizedString::new(&table, record);
            let field = field(names.entry(localized.language().unwrap_or("").to_owned()).or_default());
            if field.is_empty() {
                *field = localized.to_string().trim().to_owned();
            }
        }
    }
    names.retain(|_, n| !n.family().is_empty() || (!variable && !n.full.is_empty()));
    let design = design_languages(font).unwrap_or("");
    let non_english: std::collections::BTreeSet<_> = names
        .keys()
        .filter_map(|tag| tag.split('-').next())
        .filter(|lang| !lang.is_empty() && *lang != "en")
        .collect();
    let selected = names.iter().min_by_key(|(tag, _)| {
        let primary = tag.split('-').next().unwrap_or("");
        if matches_design(tag, design) {
            0
        } else if non_english.len() == 1 && non_english.contains(primary) {
            1
        } else if *tag == "en-US" {
            2
        } else if primary == "en" {
            3
        } else {
            4
        }
    });
    let ps = font
        .localized_strings(StringId::POSTSCRIPT_NAME)
        .english_or_first()
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty());
    let name = selected.and_then(|(_, n)| n.display(variable)).or_else(|| ps.clone())?;
    let english_family = names
        .get("en-US")
        .or_else(|| names.get("en"))
        .map(Names::family)
        .filter(|s| !s.is_empty());
    // Named VF instances are not individually loadable via CSS local() on all WebViews.
    let source = if variable {
        FontSource::Family(system_family().unwrap_or_else(|| english_family.unwrap_or(&name).to_owned()))
    } else {
        FontSource::Local(ps.as_deref().unwrap_or(&name).to_owned())
    };
    let attrs = font.attributes();
    let style = match attrs.style {
        Style::Italic if !variable => Some("italic"),
        Style::Oblique(_) if !variable => Some("oblique"),
        _ => None,
    };
    Some(SystemFont {
        name,
        source,
        weight: (!variable).then(|| attrs.weight.value() as i32),
        style,
        postscript: ps.unwrap_or_default(),
    })
}

#[cfg(target_os = "windows")]
mod platform {
    use std::{ffi::OsString, os::windows::ffi::OsStringExt, path::PathBuf};
    use windows::{
        Win32::Graphics::DirectWrite::{
            DWRITE_FACTORY_TYPE_SHARED, DWriteCreateFactory, IDWriteFactory3, IDWriteFontFile,
            IDWriteLocalFontFileLoader,
        },
        core::Interface,
    };

    unsafe fn path(file: IDWriteFontFile) -> windows::core::Result<PathBuf> {
        unsafe {
            let loader: IDWriteLocalFontFileLoader = file.GetLoader()?.cast()?;
            let mut key = std::ptr::null_mut();
            let mut size = 0;
            file.GetReferenceKey(&mut key, &mut size)?;
            let len = loader.GetFilePathLengthFromKey(key, size)? as usize;
            let mut path = vec![0; len + 1];
            loader.GetFilePathFromKey(key, size, &mut path)?;
            Ok(OsString::from_wide(&path[..len]).into())
        }
    }

    // Query the WSS family of the file's default instance, including its collection index.
    pub fn render_family(path: &std::path::Path, index: u32) -> windows::core::Result<String> {
        use windows::Win32::Graphics::DirectWrite::{
            DWRITE_FONT_FAMILY_MODEL_WEIGHT_STRETCH_STYLE, DWRITE_FONT_SIMULATIONS_NONE, IDWriteFontFace6,
        };
        use windows::core::HSTRING;

        unsafe {
            let factory = DWriteCreateFactory::<IDWriteFactory3>(DWRITE_FACTORY_TYPE_SHARED)?;
            let reference = factory.CreateFontFaceReference2(
                &HSTRING::from(path.as_os_str()),
                None,
                index,
                DWRITE_FONT_SIMULATIONS_NONE,
            )?;
            let face: IDWriteFontFace6 = reference.CreateFontFace()?.cast()?;
            let names = face.GetFamilyNames(DWRITE_FONT_FAMILY_MODEL_WEIGHT_STRETCH_STYLE)?;
            let len = names.GetStringLength(0)? as usize;
            let mut buffer = vec![0; len + 1];
            names.GetString(0, &mut buffer)?;
            Ok(String::from_utf16_lossy(&buffer[..len]))
        }
    }

    // v0.1.7 saved LOGFONT face names. Resolve that exact input before collapsing a VF.
    pub fn legacy_variable_family(value: &str) -> Option<String> {
        use skrifa::{FontRef, raw::TableProvider};
        use windows::Win32::Graphics::Gdi::LOGFONTW;

        let mut request = LOGFONTW::default();
        let units: Vec<_> = value.encode_utf16().collect();
        if units.is_empty() || units.contains(&0) || units.len() >= request.lfFaceName.len() {
            return None;
        }
        request.lfFaceName[..units.len()].copy_from_slice(&units);
        let (path, index) = unsafe {
            let factory = DWriteCreateFactory::<IDWriteFactory3>(DWRITE_FACTORY_TYPE_SHARED).ok()?;
            let face = factory
                .GetGdiInterop()
                .ok()?
                .CreateFontFromLOGFONT(&request)
                .ok()?
                .CreateFontFace()
                .ok()?;
            let mut count = 1;
            let mut file = None;
            face.GetFiles(&mut count, Some(&mut file)).ok()?;
            (path(file?).ok()?, face.GetIndex())
        };
        let file = std::fs::File::open(path).ok()?;
        let data = unsafe { memmap2::Mmap::map(&file) }.ok()?;
        let font = FontRef::from_index(&data, index).ok()?;
        font.fvar().ok()?;
        Some(super::font_option(&font, || None)?.name)
    }

    pub fn files() -> Vec<PathBuf> {
        unsafe {
            let Ok(factory) = DWriteCreateFactory::<IDWriteFactory3>(DWRITE_FACTORY_TYPE_SHARED) else {
                return vec![];
            };
            let Ok(set) = factory.GetSystemFontSet() else {
                return vec![];
            };
            (0..set.GetFontCount())
                .filter_map(|i| path(set.GetFontFaceReference(i).ok()?.GetFontFile().ok()?).ok())
                .collect()
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use std::{
        ffi::{CStr, OsStr, c_void},
        os::unix::ffi::OsStrExt,
        path::PathBuf,
    };
    type Ref = *const c_void;
    #[link(name = "CoreText", kind = "framework")]
    unsafe extern "C" {
        fn CTFontManagerCopyAvailableFontURLs() -> Ref;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFArrayGetCount(array: Ref) -> isize;
        fn CFArrayGetValueAtIndex(array: Ref, index: isize) -> Ref;
        fn CFURLGetFileSystemRepresentation(url: Ref, resolve: u8, buffer: *mut u8, size: isize) -> u8;
        fn CFRelease(value: Ref);
    }
    pub fn files() -> Vec<PathBuf> {
        let mut paths = Vec::new();
        unsafe {
            let urls = CTFontManagerCopyAvailableFontURLs();
            if urls.is_null() {
                return paths;
            }
            for i in 0..CFArrayGetCount(urls) {
                let mut buffer = [0; 1024]; // Darwin MAXPATHLEN, including the terminator.
                if CFURLGetFileSystemRepresentation(
                    CFArrayGetValueAtIndex(urls, i),
                    1,
                    buffer.as_mut_ptr(),
                    buffer.len() as isize,
                ) != 0
                {
                    paths.push(OsStr::from_bytes(CStr::from_ptr(buffer.as_ptr().cast()).to_bytes()).into());
                }
            }
            CFRelease(urls);
        }
        paths
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use std::ffi::{CStr, c_char, c_int, c_void};
    use std::{os::unix::ffi::OsStrExt, path::PathBuf};

    #[repr(C)]
    struct FontSet {
        count: c_int,
        capacity: c_int,
        fonts: *mut *mut c_void,
    }

    #[link(name = "fontconfig")]
    unsafe extern "C" {
        fn FcPatternCreate() -> *mut c_void;
        fn FcPatternDestroy(pattern: *mut c_void);
        fn FcObjectSetCreate() -> *mut c_void;
        fn FcObjectSetAdd(set: *mut c_void, object: *const c_char) -> c_int;
        fn FcObjectSetDestroy(set: *mut c_void);
        fn FcFontList(config: *mut c_void, pattern: *mut c_void, objects: *mut c_void) -> *mut FontSet;
        fn FcFontSetDestroy(set: *mut FontSet);
        fn FcPatternGetString(pattern: *mut c_void, object: *const c_char, index: c_int, value: *mut *mut u8) -> c_int;
    }

    pub fn files() -> Vec<PathBuf> {
        let mut files = Vec::new();
        // A null config uses Fontconfig's system configuration. All owned objects
        // are released here; font strings remain borrowed until the set is destroyed.
        unsafe {
            let pattern = FcPatternCreate();
            if pattern.is_null() {
                return files;
            }
            let objects = FcObjectSetCreate();
            if objects.is_null() {
                FcPatternDestroy(pattern);
                return files;
            }
            if FcObjectSetAdd(objects, c"file".as_ptr()) != 0 {
                let set = FcFontList(std::ptr::null_mut(), pattern, objects);
                if !set.is_null() {
                    for index in 0..(*set).count {
                        let font = *(*set).fonts.add(index as usize);
                        let mut value = std::ptr::null_mut();
                        if FcPatternGetString(font, c"file".as_ptr(), 0, &mut value) == 0 && !value.is_null() {
                            files.push(PathBuf::from(std::ffi::OsStr::from_bytes(
                                CStr::from_ptr(value.cast()).to_bytes(),
                            )));
                        }
                    }
                    FcFontSetDestroy(set);
                }
            }
            FcObjectSetDestroy(objects);
            FcPatternDestroy(pattern);
        }
        files
    }
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
mod platform {
    pub fn files() -> Vec<std::path::PathBuf> {
        Vec::new()
    }
}
