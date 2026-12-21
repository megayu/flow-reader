use super::book_assets::read_cover;
use super::checkpoint::{BookStateCheckpoint, BookStateCheckpointInput, persist_book_states_and_flush};
use super::commands::{
    BookImportResult, delete_tags_impl, get_book_impl, import_epub_paths_impl, merge_tags_impl,
    preview_text_import_paths_impl, revealable_book_source_path,
};
use super::editing::{SourceTextUpdate, replace_xhtml_text, replace_xhtml_text_node, write_source_text_update};
use super::epub_import::read_bounded_bytes;
use super::publication::parent_zip_path;
use super::settings::{flush_settings_impl, update_settings_impl};
use super::temp_root;
use super::text_import::{text_import_filename_metadata, text_section_xhtml_for_volume};
use super::{
    AppStorage, BOOK_FILE, BOOK_STATE_VERSION, BOOKS_DIR, BookContentMode, BookExportFormat, BookModeSwitchConflict,
    BookModeSwitchResolution, BookReaderSourceMode, BookRecord, BookScope, BookSourceFormat, BookSourceStatus,
    BookState, BookTextReplaceTarget, ExistingBookImport, FolderImportTagAssignment, IMAGE_INDEX_CACHE_VERSION,
    ImageIndexCache, ImageIndexEntry, ImageIndexSection, LIBRARY_VERSION, Library, LibraryPins, LibraryTagRecord,
    ReadingStatus, SEARCH_TEXT_CACHE_VERSION, SOURCE_TEXT_FILE, STATE_FILE, SearchTextCache, SearchTextSection,
    SourceStorage, StorageState, StoredBook, TextImportRulesInput, TextImportSelection, UNPACKED_DIR,
    apply_folder_import_tags_impl, check_book_content_mode_switch_impl, check_book_source_statuses_impl,
    cleanup_external_book_heavy_files, decode_compressed_json, decode_text_bytes, empty_object, encode_compressed_json,
    ensure_book_package_path_with_unpacker, existing_book_import, export_book_impl, get_book_reader_source_impl,
    hash_file, id_from_hash, library_path, load_or_build_search_text_cache, mark_book_content_updated_fields,
    mark_library_book_content_updated, materialize_epub_package, normalize_epub_creator,
    normalize_non_square_pixel_png, normalize_publication_date, normalize_unpacked_epub_structure,
    open_external_epub_path_impl, parse_text_import_document, path_to_client_string, read_image_index_cache,
    read_json_or_default, read_json_value_or_default, read_search_text_sections_from_unpacked, relative_zip_path,
    rename_books_for_deletion, replace_book_text_impl, search_text_in_cache, settings_path,
    switch_book_content_mode_impl, text_content_opf, text_nav_xhtml, text_section_xhtml,
    visible_search_text_from_xhtml, write_cover, write_epub_from_original_and_unpacked, write_epub_from_unpacked_dir,
    write_image_index_cache_if_current,
};
use crate::tasks::TaskService;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs,
    io::{Cursor, Read, Write},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use zip::{CompressionMethod, ZipArchive, ZipWriter, write::SimpleFileOptions};

fn imported_books_or_first_error(result: BookImportResult) -> Result<Vec<BookRecord>, String> {
    if let Some(failure) = result.failures.into_iter().next() {
        return Err(failure.error);
    }
    Ok(result.books)
}

#[test]
fn json_save_preserves_unrelated_staging_files() {
    let root = temp_root("flow-reader-json-staging");
    fs::create_dir_all(&root).unwrap();
    for durable in [false, true] {
        let path = root.join(if durable { "book.json" } else { "settings.json" });
        let unrelated = path.with_extension("tmp");
        fs::write(&path, b"old data").unwrap();
        fs::write(&unrelated, b"unrelated data").unwrap();
        let value = json!({"saved": true});
        if durable {
            super::write_json_durable(&path, &value).unwrap();
        } else {
            super::write_json(&path, &value).unwrap();
        }
        assert_eq!(read_json_value_or_default(&path).unwrap(), value);
        assert_eq!(fs::read(&unrelated).unwrap(), b"unrelated data");
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn text_updates_validate_ranges_and_preserve_untouched_content() {
    let root = temp_root("flow-reader-text-atomic");
    fs::create_dir_all(&root).unwrap();
    let path = root.join("source.txt");
    let previous = root.join("previous.txt");
    for (update, expected) in [
        (
            SourceTextUpdate::Patch {
                offset: 2,
                bytes: b"XY".to_vec(),
            },
            Some("abXYef"),
        ),
        (
            SourceTextUpdate::Splice {
                offset: 2,
                old_len: 2,
                bytes: b"XYZ".to_vec(),
            },
            Some("abXYZef"),
        ),
        (
            SourceTextUpdate::Patch {
                offset: 5,
                bytes: b"XY".to_vec(),
            },
            None,
        ),
        (
            SourceTextUpdate::Splice {
                offset: 7,
                old_len: 0,
                bytes: b"X".to_vec(),
            },
            None,
        ),
        (
            SourceTextUpdate::Splice {
                offset: 1,
                old_len: u64::MAX,
                bytes: b"X".to_vec(),
            },
            None,
        ),
    ] {
        fs::write(&path, b"abcdef").unwrap();
        fs::hard_link(&path, &previous).unwrap();
        let result = write_source_text_update(&path, &update);
        assert_eq!(result.is_ok(), expected.is_some(), "{result:?}");
        assert_eq!(fs::read_to_string(&path).unwrap(), expected.unwrap_or("abcdef"));
        if expected.is_none() || matches!(update, SourceTextUpdate::Splice { .. }) {
            assert_eq!(fs::read(&previous).unwrap(), b"abcdef");
        }
        fs::remove_file(&previous).unwrap();
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn settings_update_honors_explicit_flush_policy() {
    let root = temp_root("flow-reader-settings-flush-test");
    let storage = test_storage_with_books(&root, Vec::new());
    let path = settings_path(&root).unwrap();
    let settings = json!({"locale": "zh-CN"});

    update_settings_impl(&storage, settings.clone(), false).unwrap();

    assert_eq!(storage.inner.state.lock().unwrap().settings, settings);
    assert!(!path.exists());

    flush_settings_impl(&storage).unwrap();

    assert_eq!(read_json_value_or_default(&path).unwrap(), settings);

    let immediate_settings = json!({"locale": "en"});
    update_settings_impl(&storage, immediate_settings.clone(), true).unwrap();

    assert_eq!(read_json_value_or_default(&path).unwrap(), immediate_settings);
    fs::remove_dir_all(root).unwrap();
}

fn import_single_epub_for_test(storage: &AppStorage, path: &Path) -> Result<BookRecord, String> {
    let result = import_epub_paths_impl(
        storage,
        &TaskService::default(),
        vec![path.to_string_lossy().to_string()],
        None,
    )?;
    imported_books_or_first_error(result)?
        .into_iter()
        .next()
        .ok_or_else(|| "EPUB import produced no book".to_string())
}

#[test]
fn publication_sources_resolve_exact_names_before_decoded_candidates() {
    use super::publication::{ArchivePublicationSource, PublicationSource, UnpackedPublicationSource};

    let root = temp_root("flow-reader-publication-paths");
    fs::create_dir_all(root.join("OPS")).unwrap();
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    for (name, body) in [
        ("OPS/第一章.xhtml", "unicode"),
        ("OPS/%E7%AC%AC%E4%B8%80%E7%AB%A0.xhtml", "literal"),
        ("OPS/第二章.xhtml", "decoded"),
        ("OPS/100%.xhtml", "percent"),
    ] {
        fs::write(root.join(name), body).unwrap();
        writer.start_file(name, SimpleFileOptions::default()).unwrap();
        writer.write_all(body.as_bytes()).unwrap();
    }
    let archive = ZipArchive::new(writer.finish().unwrap()).unwrap();
    let mut packed = ArchivePublicationSource::new(archive);
    let mut unpacked = UnpackedPublicationSource::new(&root);
    for (path, expected) in [
        ("OPS/第一章.xhtml", Some("unicode")),
        ("OPS/100%25.xhtml", Some("percent")),
        ("OPS/100%.xhtml", Some("percent")),
        ("OPS/%E7%AC%AC%E4%B8%80%E7%AB%A0.xhtml", Some("literal")),
        ("OPS/%E7%AC%AC%E4%BA%8C%E7%AB%A0.xhtml", Some("decoded")),
        ("OPS/missing.xhtml", None),
        ("OPS/%ZZ.xhtml", None),
    ] {
        for source in [&mut packed as &mut dyn PublicationSource, &mut unpacked] {
            let bytes = source.read_bytes(path, 1024, "chapter");
            let length = source.byte_length(path);
            if let Some(expected) = expected {
                assert_eq!(bytes.unwrap(), expected.as_bytes(), "{path}");
                assert_eq!(length.unwrap(), expected.len() as u64, "{path}");
            } else {
                assert!(bytes.is_err(), "{path}");
                assert!(length.is_err(), "{path}");
            }
        }
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn epub_access_rejects_compression_methods_the_application_cannot_read() {
    let root = temp_root("flow-reader-compression-access");
    fs::create_dir_all(&root).unwrap();
    let path = root.join("input.epub");
    for method in [0u16, 8, 12, 99] {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        let compression = if method == 8 {
            CompressionMethod::Deflated
        } else {
            CompressionMethod::Stored
        };
        writer
            .start_file(
                "chapter.xhtml",
                SimpleFileOptions::default().compression_method(compression),
            )
            .unwrap();
        writer.write_all(b"<p>synthetic chapter</p>").unwrap();
        let mut bytes = writer.finish().unwrap().into_inner();
        if !matches!(method, 0 | 8) {
            let central = bytes.windows(4).position(|window| window == b"PK\x01\x02").unwrap();
            bytes[8..10].copy_from_slice(&method.to_le_bytes());
            bytes[central + 10..central + 12].copy_from_slice(&method.to_le_bytes());
        }
        fs::write(&path, bytes).unwrap();
        let result = super::inspect_epub_access(&path);
        assert_eq!(result.is_ok(), matches!(method, 0 | 8), "method {method}: {result:?}");
    }
    fs::remove_dir_all(root).unwrap();
}

fn import_text_paths_strict_for_test(
    storage: &AppStorage,
    tasks: &TaskService,
    imports: Vec<TextImportSelection>,
    rules: Option<TextImportRulesInput>,
) -> Result<Vec<BookRecord>, String> {
    let result = super::commands::import_text_paths_impl(storage, tasks, imports, None, rules, None)?;
    imported_books_or_first_error(result)
}

fn synthetic_non_square_pixel_png() -> Vec<u8> {
    let width = 4u32;
    let height = 2u32;
    let mut pixels = Vec::new();
    for row in 0..height {
        for column in 0..width {
            pixels.extend_from_slice(&[(column * 50) as u8, (row * 100) as u8, 160]);
        }
    }
    let mut output = Vec::new();
    let mut encoder = png::Encoder::new(&mut output, width, height);
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.set_pixel_dims(Some(png::PixelDimensions {
        xppu: 2,
        yppu: 1,
        unit: png::Unit::Meter,
    }));
    let mut writer = encoder.write_header().unwrap();
    writer.write_image_data(&pixels).unwrap();
    drop(writer);
    output
}

fn png_dimensions(bytes: &[u8]) -> (u32, u32) {
    assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n");
    (
        u32::from_be_bytes(bytes[16..20].try_into().unwrap()),
        u32::from_be_bytes(bytes[20..24].try_into().unwrap()),
    )
}

#[test]
fn book_cover_assets_bound_lossy_webp_dimensions_and_preserve_svg() {
    let root = temp_root("flow-reader-cover-asset-test");
    let storage = test_storage_with_book(&root, test_library_book(BookSourceFormat::Epub));
    fs::create_dir_all(storage.book_dir("book")).unwrap();

    for ((width, height), expected, extension, has_alpha) in [
        ((640, 960), (320, 480), "jpg", false),
        ((1200, 1600), (320, 427), "png", false),
        ((200, 300), (200, 300), "webp", false),
        ((400, 801), (240, 480), "webp", false),
        ((801, 400), (320, 160), "webp", true),
    ] {
        let data = if has_alpha {
            let pixels = vec![128; (width * height * 4) as usize];
            webp::Encoder::from_rgba(&pixels, width, height).encode(90.0).to_vec()
        } else if extension == "webp" {
            let pixels = vec![0; (width * height * 3) as usize];
            webp::Encoder::from_rgb(&pixels, width, height).encode(90.0).to_vec()
        } else {
            let format = if extension == "jpg" {
                image::ImageFormat::Jpeg
            } else {
                image::ImageFormat::Png
            };
            let mut data = Cursor::new(Vec::new());
            image::DynamicImage::new_rgb8(width, height)
                .write_to(&mut data, format)
                .unwrap();
            data.into_inner()
        };

        write_cover(
            &storage,
            "book",
            Some(super::CoverInput {
                mime_type: format!("image/{extension}"),
                extension: extension.to_string(),
                data,
            }),
        )
        .unwrap();

        let cover = fs::read(storage.book_dir("book").join("cover.webp")).unwrap();
        if !has_alpha {
            assert_eq!(&cover[12..16], b"VP8 ");
        }
        let decoded = webp::Decoder::new(&cover).decode().unwrap();
        assert_eq!((decoded.width(), decoded.height()), expected);
        assert_eq!(decoded.is_alpha(), has_alpha);
        if has_alpha {
            let (pixels, _) = decoded.as_chunks::<4>();
            assert!(pixels.iter().all(|pixel| pixel[3] == 128));
        }
        assert!(!storage.book_dir("book").join("cover.jpg").exists());
        assert!(!storage.book_dir("book").join("cover.png").exists());
    }

    let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%"></svg>"#;
    write_cover(
        &storage,
        "book",
        Some(super::CoverInput {
            mime_type: "image/svg+xml".to_string(),
            extension: "svg".to_string(),
            data: svg.to_vec(),
        }),
    )
    .unwrap();

    assert_eq!(fs::read(storage.book_dir("book").join("cover.svg")).unwrap(), svg);
    assert!(!storage.book_dir("book").join("cover.webp").exists());
    fs::remove_dir_all(root).unwrap();
}

impl AppStorage {
    fn mark_library_dirty(&self) {
        self.inner.state.lock().unwrap().library_dirty = true;
    }
}

fn test_storage_with_book(root: &Path, book: StoredBook) -> AppStorage {
    test_storage_with_books(root, vec![book])
}

fn test_storage_with_books(root: &Path, books: Vec<StoredBook>) -> AppStorage {
    let initial_states = books
        .iter()
        .filter(|book| book.cfi.is_some() || book.percentage.is_some())
        .map(|book| {
            (
                book.id.clone(),
                BookState {
                    cfi: book.cfi.clone(),
                    percentage: book.percentage,
                    ..Default::default()
                },
            )
        })
        .collect::<Vec<_>>();
    let storage = AppStorage::from_state(
        root.to_path_buf(),
        StorageState::new(
            Library {
                version: LIBRARY_VERSION,
                books,
                tags: Vec::new(),
                pins: LibraryPins::default(),
                recent_book_ids: Vec::new(),
            },
            json!({"importSourceStorage": "managed"}),
        ),
    );
    for (id, state) in initial_states {
        storage.write_book_state(&id, &state).unwrap();
    }
    storage
}

fn test_storage_from_disk(root: &Path) -> AppStorage {
    AppStorage::from_state(
        root.to_path_buf(),
        StorageState::new(
            read_json_or_default::<Library>(&library_path(root).unwrap()).unwrap(),
            json!({"importSourceStorage": "managed"}),
        ),
    )
}

fn external_promotion_state() -> BookState {
    BookState {
        version: BOOK_STATE_VERSION,
        cfi: Some("epubcfi(/6/4!/4/2)".to_string()),
        percentage: Some(0.42),
        definitions: vec!["term".to_string()],
        annotations: vec![json!({"text": "note"})],
        configuration: Some(json!({"theme": "sepia", "spread": {"page": 2}})),
        ..Default::default()
    }
}

fn assert_external_promoted(storage: &AppStorage, imported: &BookRecord, external_id: &str, source: &Path) {
    assert!(matches!(imported.scope, BookScope::Library));
    assert_eq!(imported.id, external_id);
    assert!(storage.book_dir(&imported.id).join(BOOK_FILE).exists());
    assert_eq!(
        hash_file(source).unwrap(),
        hash_file(&storage.book_dir(&imported.id).join(BOOK_FILE)).unwrap()
    );
    assert_eq!(
        fs::read_to_string(storage.book_dir(&imported.id).join("promotion-marker.txt")).unwrap(),
        "preserved"
    );
    let state = storage.inner.state.lock().unwrap();
    assert_eq!(state.library.books.len(), 1);
    assert_eq!(state.library.books[0].scope, BookScope::Library);
    drop(state);
    let promoted_state: BookState = read_json_or_default(&storage.book_dir(&imported.id).join(STATE_FILE)).unwrap();
    assert_eq!(promoted_state.version, BOOK_STATE_VERSION);
    assert_eq!(promoted_state.cfi.as_deref(), Some("epubcfi(/6/4!/4/2)"));
    assert_eq!(promoted_state.percentage, Some(0.42));
    assert_eq!(promoted_state.definitions, vec!["term".to_string()]);
    assert_eq!(promoted_state.annotations, vec![json!({"text": "note"})]);
    assert_eq!(
        promoted_state.configuration,
        Some(json!({"theme": "sepia", "spread": {"page": 2}}))
    );
    assert_eq!(
        imported.metadata.get("title").and_then(Value::as_str),
        Some("Edited External")
    );
    assert_eq!(imported.metadata.get("custom").and_then(Value::as_str), Some("kept"));
}

fn test_library_book_with_id(id: &str, source_format: BookSourceFormat) -> StoredBook {
    let mut book = test_library_book(source_format);
    book.id = id.to_string();
    book.name = format!("{id}.epub");
    book
}

#[test]
fn a_blocked_generated_publication_cover_does_not_prevent_saving_the_title() {
    let root = temp_root("flow-reader-blocked-publication-cover");
    let storage = test_storage_with_book(&root, test_library_book(BookSourceFormat::Txt));
    let dir = storage.book_dir("book");
    fs::create_dir_all(dir.join(UNPACKED_DIR).join("OEBPS/Images/cover.svg")).unwrap();

    let changes = json!({"metadata": {"title": "Changed"}});
    let cover = super::commands::update_book_impl(&storage, "book".into(), changes).unwrap();
    assert!(cover.unwrap().cover.is_some());
    let book = test_storage_from_disk(&root).library_book("book").unwrap();
    assert_eq!(book.metadata["title"], "Changed");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn rejected_metadata_update_keeps_both_generated_covers() {
    let root = temp_root("flow-reader-rejected-metadata");
    let book = test_library_book(BookSourceFormat::Txt);
    let storage = test_storage_with_book(&root, book.clone());
    let dir = storage.book_dir("book");
    let cover = dir.join("cover.svg");
    let unpacked = dir.join(UNPACKED_DIR).join("OEBPS/Images/cover.svg");
    fs::create_dir_all(unpacked.parent().unwrap()).unwrap();
    fs::write(&cover, "shelf").unwrap();
    fs::write(&unpacked, "publication").unwrap();
    fs::create_dir(library_path(&root).unwrap()).unwrap();

    let changes = json!({"metadata": {"title": "Changed"}});
    assert!(super::commands::update_book_impl(&storage, "book".into(), changes).is_err());
    assert_eq!(fs::read_to_string(cover).unwrap(), "shelf");
    assert_eq!(fs::read_to_string(unpacked).unwrap(), "publication");
    assert_eq!(storage.library_book("book").unwrap().metadata, book.metadata);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn folder_import_tags_reuse_existing_names_and_deduplicate_repeated_directories() {
    let root = temp_root("flow-reader-folder-tag-test");
    fs::create_dir_all(&root).unwrap();
    let storage = test_storage_with_book(&root, test_library_book_with_id("book-a", BookSourceFormat::Epub));
    storage.inner.state.lock().unwrap().library.tags.push(LibraryTagRecord {
        id: "tag-rust".to_string(),
        name: "rust".to_string(),
        created_at: 1,
        updated_at: None,
    });

    let result = apply_folder_import_tags_impl(
        &storage,
        vec![FolderImportTagAssignment {
            book_id: "book-a".to_string(),
            tag_names: vec!["Rust".to_string(), "a".to_string(), "b".to_string(), "A".to_string()],
        }],
    )
    .unwrap();

    assert_eq!(
        result
            .tags
            .iter()
            .filter(|tag| tag.name.eq_ignore_ascii_case("rust"))
            .count(),
        1
    );
    assert_eq!(
        result
            .tags
            .iter()
            .filter(|tag| tag.name.eq_ignore_ascii_case("a"))
            .count(),
        1
    );
    assert_eq!(
        result
            .tags
            .iter()
            .filter(|tag| tag.name.eq_ignore_ascii_case("b"))
            .count(),
        1
    );
    let book = result.books.iter().find(|book| book.id == "book-a").unwrap();
    assert_eq!(book.tag_ids.len(), 3);
    assert!(book.tag_ids.iter().any(|tag_id| tag_id == "tag-rust"));

    fs::remove_dir_all(root).unwrap();
}

#[test]
fn tag_management_operations_preserve_book_and_pin_references() {
    let root = temp_root("flow-reader-tag-management-test");
    fs::create_dir_all(&root).unwrap();
    let mut first = test_library_book_with_id("book-a", BookSourceFormat::Epub);
    first.tag_ids = vec!["tag-a".to_string(), "tag-b".to_string()];
    let mut second = test_library_book_with_id("book-b", BookSourceFormat::Epub);
    second.tag_ids = vec!["tag-b".to_string(), "tag-c".to_string()];
    let storage = test_storage_with_books(&root, vec![first, second]);
    {
        let mut state = storage.inner.state.lock().unwrap();
        state.library.tags = [
            ("tag-a", "Alpha"),
            ("tag-b", "Beta"),
            ("tag-c", "Gamma"),
            ("tag-orphan", "Orphan"),
        ]
        .into_iter()
        .enumerate()
        .map(|(index, (id, name))| LibraryTagRecord {
            id: id.to_string(),
            name: name.to_string(),
            created_at: index as u64 + 1,
            updated_at: None,
        })
        .collect();
        state.library.pins.tag_ids = vec!["tag-b".to_string(), "tag-orphan".to_string()];
    }

    assert_eq!(
        merge_tags_impl(&storage, vec!["tag-a".to_string()], None, Some("Alpha".to_string())).unwrap_err(),
        "at least two tags are required"
    );
    assert_eq!(
        merge_tags_impl(
            &storage,
            vec!["tag-a".to_string(), "tag-missing".to_string()],
            None,
            Some("Combined".to_string()),
        )
        .unwrap_err(),
        "selected tag does not exist"
    );
    assert_eq!(
        merge_tags_impl(
            &storage,
            vec!["tag-a".to_string(), "tag-b".to_string()],
            Some("tag-c".to_string()),
            None,
        )
        .unwrap_err(),
        "merge target must be selected"
    );
    assert_eq!(
        merge_tags_impl(
            &storage,
            vec!["tag-a".to_string(), "tag-b".to_string()],
            None,
            Some(" ".to_string()),
        )
        .unwrap_err(),
        "merge target name is required"
    );
    assert_eq!(
        merge_tags_impl(
            &storage,
            vec!["tag-a".to_string(), "tag-b".to_string()],
            None,
            Some("Gamma".to_string()),
        )
        .unwrap_err(),
        "merge target name already exists"
    );

    let merged = merge_tags_impl(
        &storage,
        vec!["tag-a".to_string(), "tag-b".to_string()],
        Some("tag-a".to_string()),
        None,
    )
    .unwrap();
    assert_eq!(merged.tag.id, "tag-a");
    {
        let state = storage.inner.state.lock().unwrap();
        assert!(!state.library.tags.iter().any(|tag| tag.id == "tag-b"));
        assert_eq!(state.library.books[0].tag_ids, vec!["tag-a"]);
        assert_eq!(state.library.books[1].tag_ids, vec!["tag-c", "tag-a"]);
        assert_eq!(state.library.pins.tag_ids, vec!["tag-a", "tag-orphan"]);
    }

    delete_tags_impl(&storage, vec!["tag-orphan".to_string(), "tag-c".to_string()]).unwrap();
    {
        let state = storage.inner.state.lock().unwrap();
        assert_eq!(
            state.library.tags.iter().map(|tag| tag.id.as_str()).collect::<Vec<_>>(),
            vec!["tag-a"]
        );
        assert_eq!(state.library.books[1].tag_ids, vec!["tag-a"]);
        assert_eq!(state.library.pins.tag_ids, vec!["tag-a"]);
    }

    fs::remove_dir_all(root).unwrap();
}

fn write_book_dir(storage: &AppStorage, id: &str, marker: &str) {
    let dir = storage.book_dir(id);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("marker.txt"), marker).unwrap();
}

#[test]
fn delete_books_rejects_ids_outside_the_library_without_touching_the_path() {
    let root = temp_root("flow-reader-delete-boundary-test");
    let storage = test_storage_with_book(&root, test_library_book_with_id("book-a", BookSourceFormat::Epub));
    let outside = root.with_extension("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("marker.txt"), "keep").unwrap();

    let result = rename_books_for_deletion(&storage, &[outside.to_string_lossy().into_owned()]);

    assert!(result.is_err());
    assert!(outside.join("marker.txt").exists());
    assert_eq!(storage.inner.state.lock().unwrap().library.books.len(), 1);

    let _ = fs::remove_dir_all(root);
    let _ = fs::remove_dir_all(outside);
}

#[test]
fn failed_deletion_restores_files_and_cannot_be_replayed_by_a_later_flush() {
    let root = temp_root("flow-reader-delete-rollback");
    let storage = test_storage_with_book(&root, test_library_book(BookSourceFormat::Txt));
    write_book_dir(&storage, "book", "original");
    let library = library_path(&root).unwrap();
    fs::create_dir_all(&library).unwrap();
    storage.mark_library_dirty();

    assert!(super::delete_books_impl(&storage, &TaskService::default(), vec!["book".into()]).is_err());
    assert!(storage.library_book("book").is_ok());
    assert_eq!(
        fs::read_to_string(storage.book_dir("book").join("marker.txt")).unwrap(),
        "original"
    );
    fs::remove_dir(library).unwrap();
    storage.flush_content_dirty().unwrap();
    assert!(test_storage_from_disk(&root).library_book("book").is_ok());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn delete_books_renames_all_book_directories_in_place_before_cleanup() {
    let root = temp_root("flow-reader-deferred-delete-test");
    let storage = test_storage_with_books(
        &root,
        vec![
            test_library_book_with_id("book-a", BookSourceFormat::Epub),
            test_library_book_with_id("book-b", BookSourceFormat::Txt),
        ],
    );
    write_book_dir(&storage, "book-a", "A");
    write_book_dir(&storage, "book-b", "B");
    storage.inner.derived_cache_states.lock().unwrap().insert(
        "book-a".to_string(),
        super::DerivedCacheState {
            search: Some(Arc::new(SearchTextCache {
                version: SEARCH_TEXT_CACHE_VERSION,
                source_revision: 1,
                revision: 1,
                sections: Vec::new(),
            })),
            ..super::DerivedCacheState::active(true)
        },
    );

    let pending_deletes = rename_books_for_deletion(&storage, &["book-a".to_string(), "book-b".to_string()]).unwrap();

    {
        let state = storage.inner.state.lock().unwrap();
        assert!(state.library.books.is_empty());
    }
    assert!(!storage.book_dir("book-a").exists());
    assert!(!storage.book_dir("book-b").exists());
    assert_eq!(pending_deletes.len(), 2);
    assert!(pending_deletes.iter().all(|path| {
        path.parent() == Some(root.join(BOOKS_DIR).as_path())
            && path
                .file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with(".del-"))
    }));
    assert!(pending_deletes.iter().any(|path| path.join("marker.txt").exists()));
    assert!(
        !storage
            .inner
            .derived_cache_states
            .lock()
            .unwrap()
            .contains_key("book-a")
    );

    let _ = fs::remove_dir_all(root);
}

#[test]
fn cache_clear_preserves_working_content_without_relying_on_saved_edit_revisions() {
    let root = temp_root("flow-reader-cache-boundary");
    let cases = [
        // Equal revisions also represent a restart after body write but before library save.
        ("editable-epub", BookSourceFormat::Epub, true, 1, None, true),
        ("managed-txt", BookSourceFormat::Txt, true, 1, None, true),
        ("referenced-txt", BookSourceFormat::Txt, false, 1, None, true),
        ("exported-epub", BookSourceFormat::Epub, true, 2, Some(2), true),
        ("legacy-edited", BookSourceFormat::Epub, false, 2, Some(2), true),
        ("active-epub", BookSourceFormat::Epub, false, 1, None, true),
        ("readonly-epub", BookSourceFormat::Epub, false, 1, None, false),
        ("external-epub", BookSourceFormat::Epub, false, 1, None, false),
    ];
    let books = cases
        .iter()
        .map(|(id, format, editable, revision, exported, _)| {
            let mut book = test_library_book_with_id(id, *format);
            book.editable = *editable;
            book.revision = *revision;
            book.latest_export_revision = *exported;
            book.source_path = root.join(format!("{id}-missing-source"));
            if *id == "referenced-txt" {
                book.source_storage = SourceStorage::Referenced;
            }
            if *id == "external-epub" {
                book.scope = BookScope::External;
                fs::create_dir_all(&root).unwrap();
                fs::write(&book.source_path, b"external source").unwrap();
            }
            book
        })
        .collect();
    let storage = test_storage_with_books(&root, books);
    let tasks = TaskService::default();
    for (id, _, _, _, _, _) in &cases {
        let dir = storage.book_dir(id);
        fs::create_dir_all(dir.join(UNPACKED_DIR)).unwrap();
        fs::write(dir.join(UNPACKED_DIR).join("body.xhtml"), b"current working text").unwrap();
        fs::write(dir.join(SOURCE_TEXT_FILE), b"managed text source").unwrap();
        fs::write(dir.join(STATE_FILE), b"saved reading state").unwrap();
    }
    storage.set_derived_cache_active("active-epub", true).unwrap();
    let cache_names = [
        "search-text.v2.s1.r1.json.zst",
        "image-index.v1.s1.r1.json.zst",
        "reading-metrics.v1.s1.json.zst",
    ];
    // Both ordinary clearing and the discard option must preserve content with no known unexported changes.
    for discard in [false, true] {
        for (id, _, _, _, _, _) in &cases {
            for name in cache_names {
                fs::write(storage.book_dir(id).join(name), b"derived index").unwrap();
            }
        }
        let updated =
            super::deletion::clear_book_caches_impl(&storage, &tasks, discard, Default::default(), |_, _| {}).unwrap();
        assert!(updated.is_empty());
        for (id, _, _, _, _, preserved) in &cases {
            let dir = storage.book_dir(id);
            let body = dir.join(UNPACKED_DIR).join("body.xhtml");
            if *preserved {
                assert_eq!(
                    fs::read(&body).unwrap_or_else(|error| panic!("{id}, discard={discard}: {error}")),
                    b"current working text"
                );
            } else {
                assert!(!dir.join(UNPACKED_DIR).exists(), "disposable content retained: {id}");
            }
            for name in cache_names {
                assert!(!dir.join(name).exists(), "derived cache retained: {id}/{name}");
            }
            assert_eq!(fs::read(dir.join(SOURCE_TEXT_FILE)).unwrap(), b"managed text source");
            assert_eq!(fs::read(dir.join(STATE_FILE)).unwrap(), b"saved reading state");
        }
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn cache_clear_preserves_annotated_external_books_with_missing_sources() {
    let root = temp_root("flow-reader-cache-missing");
    let books = [
        "missing-external",
        "existing-external",
        "missing-library",
        "open-external",
        "annotated-external",
    ]
    .map(|id| {
        let mut book = test_library_book_with_id(id, BookSourceFormat::Epub);
        if id != "missing-library" {
            book.scope = BookScope::External;
        }
        book.source_path = root.join(format!("{id}.epub"));
        book
    });
    let storage = test_storage_with_books(&root, books.to_vec());
    let note = json!({"text": "excerpt", "notes": "keep this note"});
    for book in &books {
        let mut state = BookState::default();
        if book.id == "annotated-external" {
            state.annotations.push(note.clone());
        }
        storage.write_book_state(&book.id, &state).unwrap();
    }
    fs::write(&books[1].source_path, b"external source").unwrap();
    storage.mark_library_dirty();
    storage.flush_content_dirty().unwrap();
    let tasks = TaskService::default();
    let open = [books[3].id.clone()].into();
    super::deletion::clear_book_caches_impl(&storage, &tasks, false, open, |_, _| {}).unwrap();
    let remaining = storage.inner.state.lock().unwrap().library.books.clone();
    assert_eq!(
        remaining.iter().map(|book| book.id.as_str()).collect::<Vec<_>>(),
        [
            "existing-external",
            "missing-library",
            "open-external",
            "annotated-external"
        ]
    );
    assert!(!storage.book_dir("missing-external").exists());
    assert!(storage.book_dir("existing-external").join(STATE_FILE).exists());
    assert!(storage.book_dir("missing-library").join(STATE_FILE).exists());
    assert!(storage.book_dir("open-external").join(STATE_FILE).exists());
    assert!(books[1].source_path.exists());
    let persisted = test_storage_from_disk(&root);
    assert_eq!(persisted.lock_state().unwrap().library.books.len(), remaining.len());
    let annotated = persisted.stored_book("annotated-external").unwrap();
    assert_eq!(persisted.compose_book(&annotated).unwrap().annotations, [note]);
    assert!(persisted.stored_book("missing-external").is_err());
    let _ = fs::remove_dir_all(root);
}

#[test]
fn rejected_cache_discard_keeps_the_edited_text_and_working_copy() {
    let root = temp_root("flow-reader-rejected-discard");
    let mut book = test_library_book(BookSourceFormat::Txt);
    book.revision = 2;
    book.source_path = root.join("original.txt");
    let storage = test_storage_with_book(&root, book.clone());
    let dir = storage.book_dir("book");
    fs::create_dir_all(dir.join(UNPACKED_DIR)).unwrap();
    fs::write(&book.source_path, "original").unwrap();
    fs::write(dir.join(SOURCE_TEXT_FILE), "edited").unwrap();
    let body = dir.join(UNPACKED_DIR).join("body.xhtml");
    fs::write(&body, "edited body").unwrap();
    fs::create_dir(library_path(&root).unwrap()).unwrap();

    assert!(
        super::deletion::clear_book_caches_impl(&storage, &TaskService::default(), true, Default::default(), |_, _| {})
            .is_err()
    );
    assert_eq!(fs::read(dir.join(SOURCE_TEXT_FILE)).unwrap(), b"edited");
    assert_eq!(fs::read(body).unwrap(), b"edited body");
    assert!(super::has_unexported_book_changes(
        &storage.library_book("book").unwrap()
    ));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn cache_clear_discards_only_closed_edits_without_requiring_active_sources() {
    let root = temp_root("flow-reader-cache-discard");
    let books = ["closed", "active"].map(|id| {
        let mut book = test_library_book_with_id(id, BookSourceFormat::Txt);
        book.revision = 2;
        book.source_path = root.join(format!("{id}-original.txt"));
        book
    });
    let storage = test_storage_with_books(&root, books.to_vec());
    let tasks = TaskService::default();
    for book in &books {
        let dir = storage.book_dir(&book.id);
        fs::create_dir_all(dir.join(UNPACKED_DIR)).unwrap();
        fs::write(dir.join(UNPACKED_DIR).join("body.xhtml"), b"edited working text").unwrap();
        fs::write(dir.join(SOURCE_TEXT_FILE), b"edited text source").unwrap();
    }
    fs::write(&books[0].source_path, b"original text").unwrap();
    // The active book's original has disappeared; its working copy is still in use.
    storage.set_derived_cache_active("active", true).unwrap();
    let updated =
        super::deletion::clear_book_caches_impl(&storage, &tasks, true, Default::default(), |completed, _| {
            if completed == 1 {
                let restored = storage.library_book("closed").unwrap();
                assert!(
                    restored.source_revision > books[0].source_revision,
                    "released content still has its old revision"
                );
                assert!(!super::has_unexported_book_changes(&restored));
            }
        })
        .unwrap();
    assert_eq!(updated.len(), 1);
    assert_eq!(updated[0].id, "closed");
    assert_eq!(
        fs::read(storage.book_dir("closed").join(SOURCE_TEXT_FILE)).unwrap(),
        b"original text"
    );
    assert!(!storage.book_dir("closed").join(UNPACKED_DIR).exists());
    let restored = storage.library_book("closed").unwrap();
    assert!(!super::has_unexported_book_changes(&restored));
    assert_eq!(restored.source_hash, hash_file(&books[0].source_path).unwrap());
    assert_eq!(
        fs::read(storage.book_dir("active").join(UNPACKED_DIR).join("body.xhtml")).unwrap(),
        b"edited working text"
    );
    assert_eq!(
        fs::read(storage.book_dir("active").join(SOURCE_TEXT_FILE)).unwrap(),
        b"edited text source"
    );
    assert!(super::has_unexported_book_changes(
        &storage.library_book("active").unwrap()
    ));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn startup_cleanup_recovers_only_unambiguous_uncommitted_deletes() {
    let root = temp_root("flow-reader-startup-cleanup-test");
    let storage = test_storage_with_books(
        &root,
        ["book-a", "book-b", "book-c", "book-d", "book-e"]
            .map(|id| test_library_book_with_id(id, BookSourceFormat::Epub))
            .to_vec(),
    );
    storage.mark_library_dirty();
    storage.flush_content_dirty().unwrap();
    // Memory may already reflect a deletion whose library write failed.
    storage.inner.state.lock().unwrap().library.books.clear();
    let books = root.join(BOOKS_DIR);
    for name in [
        ".del-book-a.0",
        ".del-book-b.0",
        ".del-book-c.0",
        ".del-book-c.1",
        ".del-book-d",
        ".del-removed.0",
        ".del-book-e",
        ".del-book-e-1",
        ".del-unknown-garbage",
        ".del-.import-backup-1-0-book-a",
        ".import-backup-1-0-book-a",
        "book-b",
    ] {
        let path = books.join(name);
        fs::create_dir_all(&path).unwrap();
        fs::write(path.join("marker.txt"), name).unwrap();
    }
    let pending_delete = books.join(".del-removed.0");
    let cleanup = super::deletion::recover_pending_delete_paths(&storage).unwrap();
    assert_eq!(
        fs::read_to_string(books.join("book-a/marker.txt")).unwrap(),
        ".del-book-a.0"
    );
    assert_eq!(
        fs::read_to_string(books.join("book-d/marker.txt")).unwrap(),
        ".del-book-d"
    );
    assert_eq!(fs::read_to_string(books.join("book-b/marker.txt")).unwrap(), "book-b");
    assert_eq!(cleanup, vec![pending_delete.clone()]);
    for name in [
        ".del-book-b.0",
        ".del-book-c.0",
        ".del-book-c.1",
        ".del-book-e",
        ".del-book-e-1",
        ".del-unknown-garbage",
        ".del-.import-backup-1-0-book-a",
        ".import-backup-1-0-book-a",
    ] {
        assert_eq!(fs::read_to_string(books.join(name).join("marker.txt")).unwrap(), name);
    }
    // Missing/corrupt persisted state is not evidence that a delete committed.
    fs::create_dir_all(&pending_delete).unwrap();
    fs::write(pending_delete.join("marker.txt"), "keep").unwrap();
    fs::remove_file(library_path(&root).unwrap()).unwrap();
    assert!(super::deletion::recover_pending_delete_paths(&storage).is_err());
    fs::write(library_path(&root).unwrap(), b"{").unwrap();
    assert!(super::deletion::recover_pending_delete_paths(&storage).is_err());
    fs::write(library_path(&root).unwrap(), br#"{"version":1}"#).unwrap();
    assert!(super::deletion::recover_pending_delete_paths(&storage).is_err());
    assert_eq!(fs::read(pending_delete.join("marker.txt")).unwrap(), b"keep");

    let _ = fs::remove_dir_all(root);
}

#[test]
fn text_preview_does_not_retain_full_document_for_later_import() {
    let root = temp_root("flow-reader-text-prepare-reuse-test");
    let source = root.join("novel.txt");
    fs::create_dir_all(&root).unwrap();
    let original = format!(
        "\u{feff}第1章 开始\r\n{}\r\n第2章 后续\r\n&#128064; &amp; 👩‍💻\r\n",
        "👀".repeat(8000)
    );
    let original_bytes = original.as_bytes();
    fs::write(&source, original_bytes).unwrap();
    let storage = test_storage_with_books(&root, Vec::new());
    let tasks = TaskService::default();

    let previews = preview_text_import_paths_impl(
        &storage,
        &tasks,
        vec![source.to_string_lossy().to_string()],
        HashMap::new(),
        None,
    )
    .unwrap();
    assert_eq!(previews.len(), 1);
    assert_eq!(previews[0].sample.chars().count(), 2048);
    assert!(previews[0].sample.starts_with("第1章 开始\n👀"));
    assert_eq!(previews[0].chapters.last().unwrap().title, "第2章 后续");
    assert_eq!(storage.text_import_prepare_run_count(), 1);

    let books = import_text_paths_strict_for_test(
        &storage,
        &tasks,
        vec![TextImportSelection {
            path: source.to_string_lossy().to_string(),
            encoding: Some(previews[0].encoding.clone()),
            title: Some(previews[0].title.clone()),
            creator: Some("作者".to_string()),
        }],
        None,
    )
    .unwrap();

    assert_eq!(books.len(), 1);
    assert_eq!(storage.text_import_prepare_run_count(), 2);
    assert_eq!(
        fs::read(storage.book_dir(&books[0].id).join(SOURCE_TEXT_FILE)).unwrap(),
        original_bytes
    );

    let _ = fs::remove_dir_all(root);
}

#[test]
fn text_reimport_replaces_submitted_title_and_creator_even_when_blank() {
    let root = temp_root("flow-reader-text-reimport-metadata");
    fs::create_dir_all(&root).unwrap();
    let source = root.join("novel.txt");
    let storage = test_storage_with_books(&root, Vec::new());
    let tasks = TaskService::default();
    let import = |content: &str, title: &str, creator: &str| {
        fs::write(&source, content).unwrap();
        import_text_paths_strict_for_test(
            &storage,
            &tasks,
            vec![TextImportSelection {
                path: source.to_string_lossy().into_owned(),
                encoding: None,
                title: Some(title.into()),
                creator: Some(creator.into()),
            }],
            None,
        )
        .unwrap()
    };

    let original = import("First edition", "Original title", "Original author");
    let id = &original[0].id;
    import("Second edition", " New title ", "");
    let book = test_storage_from_disk(&root).library_book(id).unwrap();
    assert_eq!(book.metadata["title"], "New title");
    assert_eq!(book.metadata["creator"], "");

    import("Third edition", "  ", " New author ");
    let book = test_storage_from_disk(&root).library_book(id).unwrap();
    assert_eq!(book.metadata["title"], "");
    assert_eq!(book.metadata["creator"], "New author");
    let opf_path = super::ensure_book_package_path(&storage, &tasks, &book).unwrap();
    let opf = fs::read_to_string(opf_path).unwrap();
    assert!(opf.contains("<dc:title>novel</dc:title>"));
    assert!(opf.contains(r#"<dc:identifier id="book-id">novel</dc:identifier>"#));

    fs::remove_dir_all(root).unwrap();
}

#[test]
fn failed_text_import_does_not_mutate_existing_library_record() {
    let root = temp_root("flow-reader-text-import-rollback-test");
    let source = root.join("novel.txt");
    fs::create_dir_all(&root).unwrap();
    fs::write(&source, "Chapter 1\nSynthetic paragraph.\n").unwrap();
    let mut existing = test_library_book_with_id("book", BookSourceFormat::Txt);
    existing.name = "novel.txt".to_string();
    existing.source_path = source.clone();
    existing.source_hash = "before-import".to_string();
    existing.metadata = json!({"title": "Before import"});
    let storage = test_storage_with_book(&root, existing);
    fs::create_dir_all(root.join(BOOKS_DIR)).unwrap();
    fs::write(storage.book_dir("book"), "blocks the book directory").unwrap();
    let before = serde_json::to_value(&storage.inner.state.lock().unwrap().library.books[0]).unwrap();

    let result = import_text_paths_strict_for_test(
        &storage,
        &TaskService::default(),
        vec![TextImportSelection {
            path: source.to_string_lossy().to_string(),
            encoding: None,
            title: None,
            creator: None,
        }],
        None,
    );

    assert!(result.is_err());
    let after = serde_json::to_value(&storage.inner.state.lock().unwrap().library.books[0]).unwrap();
    assert_eq!(after, before);

    let _ = fs::remove_dir_all(root);
}

#[test]
fn managed_text_source_adoption_does_not_rewrite_current_internal_content() {
    let root = temp_root("flow-reader-text-adopt-source-test");
    let source = root.join("exported.txt");
    let content = b"Chapter 1\nExported content.\n";
    fs::create_dir_all(&root).unwrap();
    fs::write(&source, content).unwrap();
    let export_hash = hash_file(&source).unwrap();

    let mut book = test_library_book(BookSourceFormat::Txt);
    book.name = "exported.txt".to_string();
    book.source_path = source.clone();
    book.source_hash = "original".to_string();
    book.source_revision = 1;
    book.revision = 2;
    book.latest_export_revision = Some(2);
    book.latest_export_hash = Some(export_hash.clone());
    let storage = test_storage_with_book(&root, book);
    let internal_source = storage.book_dir("book").join(SOURCE_TEXT_FILE);
    let unpacked = storage.book_dir("book").join(UNPACKED_DIR);
    fs::create_dir_all(&unpacked).unwrap();
    fs::write(&internal_source, content).unwrap();
    let original_permissions = fs::metadata(&internal_source).unwrap().permissions();
    let mut permissions = original_permissions.clone();
    permissions.set_readonly(true);
    fs::set_permissions(&internal_source, permissions).unwrap();

    let imported = import_text_paths_strict_for_test(
        &storage,
        &TaskService::default(),
        vec![TextImportSelection {
            path: source.to_string_lossy().to_string(),
            encoding: None,
            title: None,
            creator: None,
        }],
        None,
    )
    .unwrap();

    assert_eq!(imported.len(), 1);
    assert_eq!(imported[0].source_revision, 3);
    assert_eq!(imported[0].revision, 2);
    assert_eq!(imported[0].source_hash, export_hash);
    assert_eq!(fs::read(&internal_source).unwrap(), content);
    assert!(unpacked.exists());

    fs::set_permissions(&internal_source, original_permissions).unwrap();
    let _ = fs::remove_dir_all(root);
}

#[test]
fn referenced_text_import_materializes_on_epub_export() {
    let root = temp_root("flow-reader-text-reference-import-test");
    let source = root.join("referenced.txt");
    fs::create_dir_all(&root).unwrap();
    fs::write(&source, "第1章 开始\n第一段。\n第二段。\n").unwrap();
    let storage = test_storage_with_books(&root, Vec::new());
    use_referenced_import_sources(&storage);
    let tasks = TaskService::default();

    let books = import_text_paths_strict_for_test(
        &storage,
        &tasks,
        vec![TextImportSelection {
            path: source.to_string_lossy().to_string(),
            encoding: None,
            title: None,
            creator: None,
        }],
        None,
    )
    .unwrap();
    let book = &books[0];
    let book_dir = storage.book_dir(&book.id);

    assert!(!book_dir.join(SOURCE_TEXT_FILE).exists());
    assert!(!book_dir.join(UNPACKED_DIR).exists());
    let persisted = serde_json::to_value(book).unwrap();
    assert!(persisted.get("managed").is_none());
    assert!(persisted.get("sourceStorage").is_none());
    assert_eq!(
        persisted.get("sourcePath").and_then(Value::as_str),
        Some(path_to_client_string(&source).as_str())
    );

    let txt_error = export_book_impl(
        &storage,
        book.id.clone(),
        BookExportFormat::Txt,
        root.join("blocked.txt"),
    )
    .unwrap_err();
    assert!(txt_error.contains("referenced TXT"));

    let container = book_dir.join(UNPACKED_DIR).join("META-INF");
    fs::create_dir_all(&container).unwrap();
    fs::write(
        container.join("container.xml"),
        r#"<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>"#,
    )
    .unwrap();
    let output = root.join("referenced.epub");
    let exported = export_book_impl(&storage, book.id.clone(), BookExportFormat::Epub, output.clone())
        .unwrap()
        .unwrap();
    assert!(output.exists());
    assert_eq!(exported.latest_export_revision, Some(1));
    assert_eq!(exported.latest_export_hash, None);
    assert!(book_dir.join(UNPACKED_DIR).join("OEBPS/content.opf").exists());

    let _ = fs::remove_dir_all(root);
}

#[test]
fn text_import_reprepares_when_prepared_file_metadata_changes() {
    let root = temp_root("flow-reader-text-prepare-stale-test");
    let source = root.join("novel.txt");
    fs::create_dir_all(&root).unwrap();
    fs::write(&source, "第1章 旧内容\n旧段落。\n").unwrap();
    let storage = test_storage_with_books(&root, Vec::new());
    let tasks = TaskService::default();

    let previews = preview_text_import_paths_impl(
        &storage,
        &tasks,
        vec![source.to_string_lossy().to_string()],
        HashMap::new(),
        None,
    )
    .unwrap();
    assert_eq!(storage.text_import_prepare_run_count(), 1);

    fs::write(&source, "第1章 新内容\n新段落。\n新增段落。\n").unwrap();

    let books = import_text_paths_strict_for_test(
        &storage,
        &tasks,
        vec![TextImportSelection {
            path: source.to_string_lossy().to_string(),
            encoding: Some(previews[0].encoding.clone()),
            title: Some(previews[0].title.clone()),
            creator: None,
        }],
        None,
    )
    .unwrap();

    assert_eq!(books.len(), 1);
    assert_eq!(storage.text_import_prepare_run_count(), 2);
    assert_eq!(
        fs::read_to_string(storage.book_dir(&books[0].id).join(SOURCE_TEXT_FILE)).unwrap(),
        "第1章 新内容\n新段落。\n新增段落。\n"
    );

    let _ = fs::remove_dir_all(root);
}

#[test]
fn text_preview_prepares_files_concurrently() {
    let root = temp_root("flow-reader-text-prepare-concurrent-test");
    let first = root.join("first.txt");
    let second = root.join("second.txt");
    fs::create_dir_all(&root).unwrap();
    fs::write(&first, "第1章 第一\n第一段。\n").unwrap();
    fs::write(&second, "第1章 第二\n第二段。\n").unwrap();
    let storage = test_storage_with_books(&root, Vec::new());
    storage.set_text_import_prepare_delay(Duration::from_millis(80));
    let tasks = TaskService::default();

    let previews = preview_text_import_paths_impl(
        &storage,
        &tasks,
        vec![
            first.to_string_lossy().to_string(),
            second.to_string_lossy().to_string(),
        ],
        HashMap::new(),
        None,
    )
    .unwrap();

    assert_eq!(previews.len(), 2);
    assert!(storage.text_import_prepare_max_active() > 1);

    let _ = fs::remove_dir_all(root);
}

#[test]
fn text_import_prepares_files_concurrently_before_ordered_commit() {
    let root = temp_root("flow-reader-text-import-concurrent-test");
    let first = root.join("first.txt");
    let second = root.join("second.txt");
    fs::create_dir_all(&root).unwrap();
    fs::write(&first, "第1章 第一\n第一段。\n").unwrap();
    fs::write(&second, "第1章 第二\n第二段。\n").unwrap();
    let storage = test_storage_with_books(&root, Vec::new());
    storage.set_text_import_prepare_delay(Duration::from_millis(80));
    let tasks = TaskService::default();

    let books = import_text_paths_strict_for_test(
        &storage,
        &tasks,
        vec![
            TextImportSelection {
                path: first.to_string_lossy().to_string(),
                encoding: None,
                title: None,
                creator: None,
            },
            TextImportSelection {
                path: second.to_string_lossy().to_string(),
                encoding: None,
                title: None,
                creator: None,
            },
        ],
        None,
    )
    .unwrap();

    assert_eq!(books.len(), 2);
    assert_eq!(books[0].name, "first.txt");
    assert_eq!(books[1].name, "second.txt");
    assert!(storage.text_import_prepare_max_active() > 1);

    let _ = fs::remove_dir_all(root);
}

#[test]
fn text_import_materializes_prepared_files_with_bounded_handoff() {
    let root = temp_root("flow-reader-text-import-bounded-handoff-test");
    fs::create_dir_all(&root).unwrap();
    let worker_limit = std::thread::available_parallelism()
        .map(|cpus| cpus.get())
        .unwrap_or(1)
        .saturating_mul(2)
        .max(1);
    let file_count = worker_limit + 4;
    let imports = (0..file_count)
        .map(|index| {
            let path = root.join(format!("book-{index:03}.txt"));
            fs::write(&path, format!("第1章 标题{index}\n正文{index}。\n")).unwrap();
            TextImportSelection {
                path: path.to_string_lossy().to_string(),
                encoding: None,
                title: None,
                creator: None,
            }
        })
        .collect::<Vec<_>>();
    let storage = test_storage_with_books(&root, Vec::new());
    let tasks = TaskService::default();

    let books = import_text_paths_strict_for_test(&storage, &tasks, imports, None).unwrap();

    assert_eq!(books.len(), file_count);
    assert_eq!(books[0].name, "book-000.txt");
    assert_eq!(books[file_count - 1].name, format!("book-{:03}.txt", file_count - 1));
    let max_handoff = storage.text_import_prepared_handoff_max_active();
    assert!(max_handoff > 0);
    assert!(max_handoff <= worker_limit + 1);
    assert!(max_handoff < file_count);

    let _ = fs::remove_dir_all(root);
}

#[test]
fn text_import_does_not_build_search_cache_in_visible_path() {
    let root = temp_root("flow-reader-text-import-no-search-cache-test");
    let source = root.join("novel.txt");
    fs::create_dir_all(&root).unwrap();
    fs::write(&source, "第1章 开始\n第一段。\n第二段。\n").unwrap();
    let storage = test_storage_with_books(&root, Vec::new());
    let tasks = TaskService::default();

    let books = import_text_paths_strict_for_test(
        &storage,
        &tasks,
        vec![TextImportSelection {
            path: source.to_string_lossy().to_string(),
            encoding: None,
            title: None,
            creator: None,
        }],
        None,
    )
    .unwrap();

    assert_eq!(books.len(), 1);
    assert!(
        !storage
            .search_text_cache_path(&books[0].id, books[0].source_revision, books[0].revision)
            .exists()
    );

    let _ = fs::remove_dir_all(root);
}

fn write_minimal_unpacked_package(root: &Path, marker: &str) {
    let meta_inf = root.join("META-INF");
    let oebps = root.join("OEBPS");
    fs::create_dir_all(&meta_inf).unwrap();
    fs::create_dir_all(&oebps).unwrap();
    fs::write(
            meta_inf.join("container.xml"),
            r#"<?xml version="1.0" encoding="UTF-8"?><container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>"#,
        )
        .unwrap();
    fs::write(
        oebps.join("content.opf"),
        format!(r#"<?xml version="1.0" encoding="UTF-8"?><package>{marker}</package>"#),
    )
    .unwrap();
}

#[test]
fn unchanged_unpacked_package_is_not_reported_as_normalized() {
    let root = std::env::temp_dir().join(format!("flow-reader-normalize-noop-test-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    write_minimal_unpacked_package(&root, "unchanged");

    assert!(!normalize_unpacked_epub_structure(&root).unwrap());

    fs::remove_dir_all(root).unwrap();
}

pub(super) fn write_minimal_epub_file(path: &Path, title: &str, body: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    let file = fs::File::create(path).unwrap();
    let mut writer = ZipWriter::new(file);
    let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    let deflated = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    writer.start_file("mimetype", stored).unwrap();
    writer.write_all(b"application/epub+zip").unwrap();
    writer.start_file("META-INF/container.xml", deflated).unwrap();
    writer
        .write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#,
        )
        .unwrap();
    writer.start_file("OEBPS/content.opf", deflated).unwrap();
    writer
        .write_all(
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" version="3.0">
  <metadata>
    <dc:title>{title}</dc:title>
    <dc:creator>Author</dc:creator>
  </metadata>
  <manifest>
    <item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="chapter"/>
  </spine>
</package>"#
            )
            .as_bytes(),
        )
        .unwrap();
    writer.start_file("OEBPS/chapter.xhtml", deflated).unwrap();
    writer
        .write_all(
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body><p>{body}</p></body></html>"#
            )
            .as_bytes(),
        )
        .unwrap();
    writer.finish().unwrap();
}

fn use_referenced_import_sources(storage: &AppStorage) {
    storage.inner.state.lock().unwrap().settings = json!({
        "importSourceStorage": "referenced",
    });
}

fn begin_minimal_epub(path: &Path) -> (ZipWriter<fs::File>, SimpleFileOptions) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    let file = fs::File::create(path).unwrap();
    let mut writer = ZipWriter::new(file);
    let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    let deflated = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    writer.start_file("mimetype", stored).unwrap();
    writer.write_all(b"application/epub+zip").unwrap();
    writer.start_file("META-INF/container.xml", deflated).unwrap();
    writer
        .write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<container>
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#,
        )
        .unwrap();
    writer.start_file("OEBPS/content.opf", deflated).unwrap();
    (writer, deflated)
}

fn write_minimal_epub_with_invalid_windows_entry(path: &Path) {
    let (mut writer, deflated) = begin_minimal_epub(path);
    writer
        .write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <metadata><dc:title>Archive Only</dc:title></metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="chap1" href="Text/chapter.xhtml" media-type="application/xhtml+xml"/>
    <item id="chap2" href="Text/invalid:path.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="chap1"/>
    <itemref idref="chap2"/>
  </spine>
</package>"#,
        )
        .unwrap();
    writer.start_file("OEBPS/nav.xhtml", deflated).unwrap();
    writer
        .write_all(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body><nav epub:type="toc"><ol>
  <li><a href="Text/chapter.xhtml">正常章节</a></li>
  <li><a href="Text/invalid:path.xhtml">兼容章节</a></li>
</ol></nav></body></html>"#
                .as_bytes(),
        )
        .unwrap();
    writer.start_file("OEBPS/Text/chapter.xhtml", deflated).unwrap();
    writer
        .write_all(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>正常章节</h1><p>普通正文 keyword。</p></body></html>"#
                .as_bytes(),
        )
        .unwrap();
    writer.start_file("OEBPS/Text/invalid:path.xhtml", deflated).unwrap();
    writer
        .write_all(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>兼容章节</h1><p>非法路径章节 keyword。</p></body></html>"#
                .as_bytes(),
        )
        .unwrap();
    writer.finish().unwrap();
}

fn write_minimal_epub_with_percent_encoded_cover(path: &Path, cover_bytes: &[u8]) {
    let (mut writer, deflated) = begin_minimal_epub(path);
    writer
        .write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <metadata>
    <dc:title>Encoded Cover</dc:title>
    <meta name="cover" content="cover.jpg"/>
  </metadata>
  <manifest>
    <item id="cover.jpg" href="Images/%2Acover.jpg" media-type="image/jpeg"/>
    <item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="chapter"/>
  </spine>
</package>"#,
        )
        .unwrap();
    writer.start_file("OEBPS/Images/*cover.jpg", deflated).unwrap();
    writer.write_all(cover_bytes).unwrap();
    writer.start_file("OEBPS/chapter.xhtml", deflated).unwrap();
    writer
        .write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body><p>body</p></body></html>"#,
        )
        .unwrap();
    writer.finish().unwrap();
}

fn write_minimal_epub_with_xhtml_cover_image(
    path: &Path,
    cover_page_body: &str,
    cover_path: &str,
    cover_media_type: &str,
    cover_bytes: &[u8],
) {
    let (mut writer, deflated) = begin_minimal_epub(path);
    writer
        .write_all(
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <metadata>
    <dc:title>XHTML Cover</dc:title>
  </metadata>
  <manifest>
    <item id="x_coverpage" href="Text/cover.xhtml" media-type="application/xhtml+xml"/>
    <item id="chapter" href="Text/chapter.xhtml" media-type="application/xhtml+xml"/>
    <item id="image-cover" href="Images/{cover_path}" media-type="{cover_media_type}"/>
  </manifest>
  <spine>
    <itemref idref="x_coverpage" linear="yes"/>
    <itemref idref="chapter"/>
  </spine>
</package>"#
            )
            .as_bytes(),
        )
        .unwrap();
    writer.start_file("OEBPS/Text/cover.xhtml", deflated).unwrap();
    writer
        .write_all(
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body>{cover_page_body}</body></html>"#
            )
            .as_bytes(),
        )
        .unwrap();
    writer.start_file("OEBPS/Text/chapter.xhtml", deflated).unwrap();
    writer
        .write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body><p>body</p></body></html>"#,
        )
        .unwrap();
    writer
        .start_file(format!("OEBPS/Images/{cover_path}"), deflated)
        .unwrap();
    writer.write_all(cover_bytes).unwrap();
    writer.finish().unwrap();
}

fn write_minimal_epub_with_first_image_spine_page(path: &Path, cover_bytes: &[u8]) {
    let (mut writer, deflated) = begin_minimal_epub(path);
    writer
        .write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <metadata>
    <dc:title>First Image Page</dc:title>
  </metadata>
  <manifest>
    <item id="preface" href="Text/part0000.xhtml" media-type="application/xhtml+xml"/>
    <item id="chapter" href="Text/chapter.xhtml" media-type="application/xhtml+xml"/>
    <item id="item27" href="Images/image00220.jpeg" media-type="image/jpeg"/>
  </manifest>
  <spine>
    <itemref idref="preface" linear="yes"/>
    <itemref idref="chapter"/>
  </spine>
</package>"#,
        )
        .unwrap();
    writer.start_file("OEBPS/Text/part0000.xhtml", deflated).unwrap();
    writer
        .write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body><p><img src="../Images/image00220.jpeg" alt=""/></p></body></html>"#,
        )
        .unwrap();
    writer.start_file("OEBPS/Text/chapter.xhtml", deflated).unwrap();
    writer
        .write_all(
            br#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body><p>body</p></body></html>"#,
        )
        .unwrap();
    writer.start_file("OEBPS/Images/image00220.jpeg", deflated).unwrap();
    writer.write_all(cover_bytes).unwrap();
    writer.finish().unwrap();
}

#[test]
fn epub_import_copies_source_without_unpacking_or_indexing() {
    let root = temp_root("flow-reader-epub-stream-import-test");
    let source = root.join("streamed.epub");
    write_minimal_epub_file(&source, "Streamed Book", "streamed body");
    let storage = test_storage_with_books(&root, Vec::new());

    let book = import_single_epub_for_test(&storage, &source).unwrap();

    let book_dir = storage.book_dir(&book.id);
    assert_eq!(
        hash_file(&source).unwrap(),
        hash_file(&book_dir.join(BOOK_FILE)).unwrap()
    );
    assert_eq!(
        book.metadata.get("title").and_then(Value::as_str),
        Some("Streamed Book")
    );
    assert!(!book_dir.join(UNPACKED_DIR).exists());
    assert!(
        !storage
            .search_text_cache_path(&book.id, book.source_revision, book.revision)
            .exists()
    );
    let persisted = serde_json::to_value(&book).unwrap();
    assert_eq!(
        persisted.get("sourcePath").and_then(Value::as_str),
        Some(path_to_client_string(&source).as_str())
    );
    assert_eq!(persisted.get("managed").and_then(Value::as_bool), Some(true));
    assert!(persisted.get("sourceStorage").is_none());

    let _ = fs::remove_dir_all(root);
}

#[test]
fn referenced_epub_import_materializes_on_first_open() {
    let root = temp_root("flow-reader-epub-reference-import-test");
    let source = root.join("referenced.epub");
    write_minimal_epub_file(&source, "Referenced Book", "referenced body");
    let storage = test_storage_with_books(&root, Vec::new());
    use_referenced_import_sources(&storage);
    storage.inner.state.lock().unwrap().settings["defaultEpubMode"] = json!("unpacked");

    let book = import_single_epub_for_test(&storage, &source).unwrap();
    let book_dir = storage.book_dir(&book.id);

    assert!(!book_dir.join(BOOK_FILE).exists());
    assert!(!book_dir.join(UNPACKED_DIR).exists());
    let persisted = serde_json::to_value(&book).unwrap();
    assert!(persisted.get("managed").is_none());
    assert!(persisted.get("sourceStorage").is_none());
    assert_eq!(
        persisted.get("sourcePath").and_then(Value::as_str),
        Some(path_to_client_string(&source).as_str())
    );

    let tasks = TaskService::default();
    let reader_book = storage.stored_book(&book.id).unwrap();
    let reader_source = get_book_reader_source_impl(&storage, &tasks, &reader_book).unwrap();
    assert_eq!(reader_source.mode, BookReaderSourceMode::Opf);
    assert!(reader_source.path.ends_with("/unpacked/OEBPS/content.opf"));
    assert!(book_dir.join(UNPACKED_DIR).join("OEBPS/content.opf").exists());

    let _ = fs::remove_dir_all(root);
}

#[test]
fn external_epub_open_creates_external_record_without_library_entry() {
    let root = temp_root("flow-reader-external-open-test");
    let source = root.join("external.epub");
    write_minimal_epub_file(&source, "External Book", "external body");
    let storage = test_storage_with_books(&root, Vec::new());

    let book = open_external_epub_path_impl(&storage, &source).unwrap();

    assert_eq!(book.id, id_from_hash(&hash_file(&source).unwrap()));
    assert!(matches!(book.scope, BookScope::External));
    assert_eq!(book.content_mode, BookContentMode::Normal);
    assert!(!book.editable);
    assert_eq!(
        book.metadata.get("title").and_then(Value::as_str),
        Some("External Book")
    );
    let state = storage.inner.state.lock().unwrap();
    assert_eq!(state.library.books.len(), 1);
    assert_eq!(state.library.books[0].scope, BookScope::External);
    drop(state);

    let book_dir = storage.book_dir(&book.id);
    assert!(!book_dir.join(BOOK_FILE).exists());
    assert!(!book_dir.join(UNPACKED_DIR).exists());

    let loaded = get_book_impl(&storage, book.id.clone())
        .unwrap()
        .expect("external book should load by id");
    assert_eq!(loaded.id, book.id);
    assert!(matches!(loaded.scope, BookScope::External));

    let tasks = TaskService::default();
    let reader_book = storage.stored_book(&book.id).unwrap();
    let source = get_book_reader_source_impl(&storage, &tasks, &reader_book).unwrap();
    assert_eq!(source.mode, BookReaderSourceMode::Opf);
    assert!(source.path.ends_with(&format!("/{}/OEBPS/content.opf", book.id)));

    let _ = fs::remove_dir_all(root);
}

#[test]
fn referenced_archive_only_epub_fails_after_source_disappears() {
    let root = temp_root("flow-reader-archive-reference-missing-test");
    let source = root.join("archive-only.epub");
    write_minimal_epub_with_invalid_windows_entry(&source);
    let storage = test_storage_with_books(&root, Vec::new());
    use_referenced_import_sources(&storage);

    let imported = import_single_epub_for_test(&storage, &source).unwrap();
    assert!(!storage.book_dir(&imported.id).join(BOOK_FILE).exists());
    let available = check_book_source_statuses_impl(&storage, vec![imported.id.clone()]).unwrap();
    assert_eq!(available.len(), 1);
    assert_eq!(available[0].status, BookSourceStatus::Available);
    fs::remove_file(&source).unwrap();

    let missing = check_book_source_statuses_impl(&storage, vec![imported.id.clone()]).unwrap();
    assert_eq!(missing.len(), 1);
    assert_eq!(missing[0].status, BookSourceStatus::Missing);

    let tasks = TaskService::default();
    let book = storage.stored_book(&imported.id).unwrap();
    let error = get_book_reader_source_impl(&storage, &tasks, &book).unwrap_err();

    assert_eq!(error, "BOOK_SOURCE_MISSING");
    let _ = fs::remove_dir_all(root);
}

#[test]
fn failed_storage_migration_restores_open_archive_resources() {
    let root = temp_root("migration-open-archive");
    let source = root.join("source");
    let target = root.join("target");
    fs::create_dir_all(&target).unwrap();
    let path = root.join("original.epub");
    write_minimal_epub_file(&path, "Book", "still readable");
    let storage = test_storage_with_books(&source, Vec::new());
    let id = import_single_epub_for_test(&storage, &path).unwrap().id;
    let book = storage.library_book(&id).unwrap();
    get_book_reader_source_impl(&storage, &TaskService::default(), &book).unwrap();
    let chapter = storage.read_archive_resource(&id, "OEBPS/chapter.xhtml").unwrap();

    let error = super::migration::relocate_storage(
        &storage,
        &target,
        &root.join("location.json"),
        |_| {},
        || Err("publish failed".into()),
    )
    .unwrap_err();
    assert_eq!(error, "publish failed");
    assert_eq!(
        storage.read_archive_resource(&id, "OEBPS/chapter.xhtml").unwrap(),
        chapter
    );
    storage.release_archive_resource(&id);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn reopening_a_revised_reference_searches_the_current_archive() {
    let root = temp_root("epub-reference-revised");
    let path = root.join("revised.epub");
    write_minimal_epub_file(&path, "Book", "old paragraph");
    let storage = test_storage_with_books(&root, Vec::new());
    use_referenced_import_sources(&storage);
    let tasks = TaskService::default();
    let imported = import_single_epub_for_test(&storage, &path).unwrap();
    let id = &imported.id;
    let original = storage.library_book(id).unwrap();
    get_book_reader_source_impl(&storage, &tasks, &original).unwrap();
    let cache = load_or_build_search_text_cache(&storage, &tasks, &original).unwrap();
    assert_eq!(search_text_in_cache(&cache, "old paragraph", None).len(), 1);
    storage.set_derived_cache_active(id, false).unwrap();
    storage.release_archive_resource(id);
    storage.flush_content_dirty().unwrap();

    let modified = fs::metadata(&path).unwrap().modified().unwrap();
    write_minimal_epub_file(&path, "Book", "new paragraph");
    fs::OpenOptions::new()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(modified)
        .unwrap();
    let disk = test_storage_from_disk(&root);
    let opened = get_book_reader_source_impl(&disk, &tasks, &disk.library_book(id).unwrap()).unwrap();
    let current = disk.library_book(id).unwrap();
    let cache = load_or_build_search_text_cache(&disk, &tasks, &current).unwrap();
    assert_eq!(search_text_in_cache(&cache, "new paragraph", None).len(), 1);
    assert!(search_text_in_cache(&cache, "old paragraph", None).is_empty());
    assert_eq!(opened.updated_book.unwrap().source_hash, hash_file(&path).unwrap());
    assert!(current.source_revision > original.source_revision);
    disk.release_archive_resource(id);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn referenced_archive_only_epub_accepts_changed_source() {
    let root = temp_root("flow-reader-archive-reference-changed-test");
    let source = root.join("archive-only.epub");
    write_minimal_epub_with_invalid_windows_entry(&source);
    let storage = test_storage_with_books(&root, Vec::new());
    use_referenced_import_sources(&storage);

    let imported = import_single_epub_for_test(&storage, &source).unwrap();
    fs::OpenOptions::new()
        .append(true)
        .open(&source)
        .unwrap()
        .write_all(b"changed")
        .unwrap();

    let statuses = check_book_source_statuses_impl(&storage, vec![imported.id.clone()]).unwrap();
    assert_eq!(statuses.len(), 1);
    assert_eq!(statuses[0].status, BookSourceStatus::Available);

    let tasks = TaskService::default();
    let book = storage.stored_book(&imported.id).unwrap();
    let reader_source = get_book_reader_source_impl(&storage, &tasks, &book).unwrap();
    assert_eq!(reader_source.mode, BookReaderSourceMode::Opf);

    let _ = fs::remove_dir_all(root);
}

#[test]
fn external_epub_cleanup_keeps_metadata_and_state_for_later_promotion() {
    let root = temp_root("flow-reader-external-cleanup-test");
    let source = root.join("external-cleanup.epub");
    write_minimal_epub_file(&source, "External Cleanup", "external body");
    let storage = test_storage_with_books(&root, Vec::new());
    let book = open_external_epub_path_impl(&storage, &source).unwrap();
    let book_dir = storage.book_dir(&book.id);

    fs::create_dir_all(book_dir.join(UNPACKED_DIR)).unwrap();
    fs::write(book_dir.join(UNPACKED_DIR).join("stale"), "stale").unwrap();
    storage
        .write_book_state(
            &book.id,
            &BookState {
                cfi: Some("epubcfi(/6/2)".to_string()),
                ..Default::default()
            },
        )
        .unwrap();

    cleanup_external_book_heavy_files(&storage, &book.id).unwrap();

    assert!(!book_dir.join(BOOK_FILE).exists());
    assert!(!book_dir.join(UNPACKED_DIR).exists());
    assert!(book_dir.join(STATE_FILE).exists());
    let library = read_json_value_or_default(&library_path(storage.root()).unwrap()).unwrap();
    assert_eq!(
        library.pointer("/books/0/metadata/title").and_then(Value::as_str),
        Some("External Cleanup")
    );

    let imported = import_single_epub_for_test(&storage, &source).unwrap();
    assert!(read_cover(&storage, &imported.id).unwrap().is_some());
    assert!(storage.book_dir(&imported.id).join(BOOK_FILE).exists());

    let _ = fs::remove_dir_all(root);
}

#[test]
fn editable_reference_relinks_only_before_first_unpack() {
    let root = temp_root("editable-reference-relink");
    let original = root.join("original.epub");
    let moved = root.join("moved.epub");
    write_minimal_epub_file(&original, "Book", "original body");
    let storage = test_storage_with_books(&root, Vec::new());
    use_referenced_import_sources(&storage);
    storage.inner.state.lock().unwrap().settings["defaultEpubMode"] = json!("unpacked");
    let imported = import_single_epub_for_test(&storage, &original).unwrap();

    fs::rename(&original, &moved).unwrap();
    write_minimal_epub_file(&original, "Other", "unrelated body");
    let opened = open_external_epub_path_impl(&storage, &moved).unwrap();
    assert_eq!(opened.id, imported.id);
    let book = storage.library_book(&opened.id).unwrap();
    assert_eq!(book.source_path, moved);
    get_book_reader_source_impl(&storage, &TaskService::default(), &book).unwrap();

    let other = root.join("other.epub");
    fs::rename(&moved, &other).unwrap();
    open_external_epub_path_impl(&storage, &other).unwrap();
    assert_eq!(storage.library_book(&opened.id).unwrap().source_path, moved);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn external_open_relinks_a_moved_reference_without_redirecting_a_healthy_copy() {
    let root = temp_root("epub-moved-reference");
    let original = root.join("original.epub");
    let moved = root.join("moved.epub");
    write_minimal_epub_file(&original, "Book", "original body");
    let storage = test_storage_with_books(&root, Vec::new());
    use_referenced_import_sources(&storage);
    let imported = import_single_epub_for_test(&storage, &original).unwrap();
    let state = external_promotion_state();
    storage.write_book_state(&imported.id, &state).unwrap();

    fs::copy(&original, &moved).unwrap();
    open_external_epub_path_impl(&storage, &moved).unwrap();
    assert_eq!(storage.library_book(&imported.id).unwrap().source_path, original);

    fs::remove_file(&original).unwrap();
    let opened = open_external_epub_path_impl(&storage, &moved).unwrap();
    assert_eq!(opened.id, imported.id);
    assert_eq!(opened.annotations, state.annotations);
    let disk = test_storage_from_disk(&root);
    let book = disk.library_book(&opened.id).unwrap();
    assert_eq!(book.source_path, moved);
    get_book_reader_source_impl(&disk, &TaskService::default(), &book).unwrap();
    disk.release_archive_resource(&opened.id);

    fs::rename(&moved, &original).unwrap();
    write_minimal_epub_file(&moved, "Other", "unrelated body");
    open_external_epub_path_impl(&storage, &original).unwrap();
    assert_eq!(storage.library_book(&imported.id).unwrap().source_path, original);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn external_epub_open_prefers_existing_library_book_by_hash() {
    let root = temp_root("flow-reader-external-existing-library-test");
    let source = root.join("existing.epub");
    write_minimal_epub_file(&source, "Existing Library", "existing body");
    let storage = test_storage_with_books(&root, Vec::new());
    let imported = import_single_epub_for_test(&storage, &source).unwrap();

    let opened = open_external_epub_path_impl(&storage, &source).unwrap();

    assert_eq!(opened.id, imported.id);
    assert!(matches!(opened.scope, BookScope::Library));
    let state = storage.inner.state.lock().unwrap();
    assert_eq!(state.library.books.len(), 1);

    let _ = fs::remove_dir_all(root);
}

#[test]
fn opening_managed_book_epub_uses_existing_book_without_hash_matching() {
    let root = temp_root("flow-reader-managed-open-test");
    let source = root.join("source.epub");
    write_minimal_epub_file(&source, "Managed Original", "original body");
    let storage = test_storage_with_books(&root, Vec::new());
    let imported = import_single_epub_for_test(&storage, &source).unwrap();
    let managed_epub = storage.book_dir(&imported.id).join(BOOK_FILE);
    write_minimal_epub_file(&managed_epub, "Managed Edited", "edited body");
    {
        let mut state = storage.inner.state.lock().unwrap();
        state
            .library
            .books
            .iter_mut()
            .find(|book| book.id == imported.id)
            .unwrap()
            .metadata = json!({"title": "Edited Metadata", "custom": "kept"});
    }

    let opened = open_external_epub_path_impl(&storage, &managed_epub).unwrap();

    assert_eq!(opened.id, imported.id);
    assert!(matches!(opened.scope, BookScope::Library));
    assert_eq!(
        opened.metadata.get("title").and_then(Value::as_str),
        Some("Edited Metadata")
    );
    assert_eq!(opened.metadata.get("custom").and_then(Value::as_str), Some("kept"));
    let state = storage.inner.state.lock().unwrap();
    assert_eq!(state.library.books.len(), 1);

    let _ = fs::remove_dir_all(root);
}

#[test]
fn importing_open_external_epub_promotes_metadata_and_state_in_place() {
    let root = temp_root("flow-reader-external-promote-open-test");
    let source = root.join("promote-open.epub");
    write_minimal_epub_file(&source, "Promote Open", "promote body");
    let storage = test_storage_with_books(&root, Vec::new());
    let external = open_external_epub_path_impl(&storage, &source).unwrap();
    assert_eq!(external.id, id_from_hash(&hash_file(&source).unwrap()));
    {
        let state = storage.inner.state.lock().unwrap();
        let persisted = serde_json::to_value(&state.library.books[0]).unwrap();
        assert_eq!(persisted["sourceFormat"], "epub");
        assert!(persisted.get("lastReadAt").is_some());
        assert!(persisted.get("lastOpenedAt").is_none());
    }
    {
        let mut state = storage.inner.state.lock().unwrap();
        state
            .library
            .books
            .iter_mut()
            .find(|book| book.id == external.id && book.scope == BookScope::External)
            .unwrap()
            .metadata = json!({"title": "Edited External", "custom": "kept"});
    }
    storage
        .write_book_state(&external.id, &external_promotion_state())
        .unwrap();
    fs::write(storage.book_dir(&external.id).join("promotion-marker.txt"), "preserved").unwrap();
    let moved_source = root.join("moved/promoted.epub");
    fs::create_dir_all(moved_source.parent().unwrap()).unwrap();
    fs::rename(&source, &moved_source).unwrap();

    let imported = import_single_epub_for_test(&storage, &moved_source).unwrap();

    assert_eq!(imported.id, external.id);
    assert_eq!(imported.name, "promoted.epub");
    assert_eq!(imported.source_path, path_to_client_string(&moved_source));
    assert_eq!(imported.content_mode, BookContentMode::Normal);
    assert_external_promoted(&storage, &imported, &external.id, &moved_source);

    let _ = fs::remove_dir_all(root);
}

#[test]
fn first_unpack_preserves_positions_of_a_closed_external_epub() {
    let root = temp_root("flow-reader-closed-external-split");
    let source = root.join("external.epub");
    let package = super::epub_import::tests::split_test_root("closed-external");
    super::epub_import::tests::write_split_fixture(&package, 3);
    fs::write(package.join("mimetype"), "application/epub+zip").unwrap();
    write_epub_from_unpacked_dir(&package, &source, None).unwrap();
    fs::remove_dir_all(package).unwrap();

    let storage = test_storage_with_books(&root, Vec::new());
    let external = open_external_epub_path_impl(&storage, &source).unwrap();
    let state = BookState {
        cfi: Some("epubcfi(/4/2!/4/14/1:3)".into()),
        annotations: vec![json!({
            "cfi": "epubcfi(/4/2!/4/14,/1:0,/1:7)",
            "spine": {"index": 0, "href": "Text/part0000.xhtml"}
        })],
        ..Default::default()
    };
    storage.write_book_state(&external.id, &state).unwrap();
    cleanup_external_book_heavy_files(&storage, &external.id).unwrap();
    storage.inner.state.lock().unwrap().settings["defaultEpubMode"] = json!("unpacked");
    let imported = import_single_epub_for_test(&storage, &source).unwrap();
    let book = storage.library_book(&imported.id).unwrap();
    let reader = get_book_reader_source_impl(&storage, &TaskService::default(), &book).unwrap();
    let saved = storage.read_book_state(&book.id).unwrap();
    assert_eq!(saved.cfi, state.cfi);
    assert_eq!(saved.annotations, state.annotations);
    let section = Path::new(&reader.path).parent().unwrap().join("Text/part0000.xhtml");
    assert!(fs::read_to_string(section).unwrap().contains("Section 2"));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn importing_persisted_external_epub_promotes_disk_metadata_and_state() {
    let root = temp_root("flow-reader-external-promote-disk-test");
    let source = root.join("promote-disk.epub");
    write_minimal_epub_with_xhtml_cover_image(
        &source,
        r#"<img src="../Images/real-cover.png"/>"#,
        "real-cover.png",
        "image/png",
        &synthetic_non_square_pixel_png(),
    );
    let storage = test_storage_with_books(&root, Vec::new());
    let external = open_external_epub_path_impl(&storage, &source).unwrap();
    {
        let mut state = storage.inner.state.lock().unwrap();
        state
            .library
            .books
            .iter_mut()
            .find(|book| book.id == external.id && book.scope == BookScope::External)
            .unwrap()
            .metadata = json!({"title": "Edited External", "custom": "kept"});
    }
    storage
        .write_book_state(&external.id, &external_promotion_state())
        .unwrap();
    fs::write(storage.book_dir(&external.id).join("promotion-marker.txt"), "preserved").unwrap();
    storage.mark_library_dirty();
    storage.flush_content_dirty().unwrap();

    let reloaded = test_storage_from_disk(&root);
    let imported = import_single_epub_for_test(&reloaded, &source).unwrap();

    assert_external_promoted(&reloaded, &imported, &external.id, &source);
    let cover = fs::read(read_cover(&reloaded, &imported.id).unwrap().unwrap()).unwrap();
    let thumbnail = webp::Decoder::new(&cover).decode().unwrap();
    assert_eq!((thumbnail.width(), thumbnail.height()), (2, 2));

    let _ = fs::remove_dir_all(root);
}

#[test]
fn failed_external_epub_cover_replacement_preserves_original_cover() {
    let root = temp_root("flow-reader-external-cover-rollback");
    let source = root.join("book.epub");
    write_minimal_epub_with_xhtml_cover_image(
        &source,
        r#"<img src="../Images/real-cover.png"/>"#,
        "real-cover.png",
        "image/png",
        &synthetic_non_square_pixel_png(),
    );
    let storage = test_storage_with_books(&root, Vec::new());
    let external = open_external_epub_path_impl(&storage, &source).unwrap();
    fs::remove_file(read_cover(&storage, &external.id).unwrap().unwrap()).unwrap();
    let dir = storage.book_dir(&external.id);
    let original = synthetic_non_square_pixel_png();
    fs::write(dir.join("cover.png"), &original).unwrap();
    let destination = dir.join("cover.webp");
    fs::create_dir(&destination).unwrap();

    assert!(import_single_epub_for_test(&storage, &source).is_err());
    let restored = read_cover(&storage, &external.id).unwrap().expect("original cover");
    assert_eq!(fs::read(restored).unwrap(), original);
    assert_eq!(
        storage.inner.state.lock().unwrap().library.books[0].scope,
        BookScope::External
    );
    fs::remove_dir(&destination).unwrap();
    assert!(import_single_epub_for_test(&storage, &source).is_ok());
    fs::remove_dir_all(root).unwrap();
}

fn epub_import_extracts_cover_from_percent_encoded_zip_path() {
    let root = temp_root("flow-reader-epub-encoded-cover-test");
    let source = root.join("encoded-cover.epub");
    let cover_bytes = b"encoded-cover-bytes";
    write_minimal_epub_with_percent_encoded_cover(&source, cover_bytes);
    let storage = test_storage_with_books(&root, Vec::new());

    let book = import_single_epub_for_test(&storage, &source).unwrap();

    let book_dir = storage.book_dir(&book.id);
    assert_eq!(fs::read(book_dir.join("cover.jpg")).unwrap(), cover_bytes);
    assert!(!book_dir.join("cover.svg").exists());

    let _ = fs::remove_dir_all(root);
}

#[test]
fn normalizes_non_square_pixel_png_dimensions() {
    let source_cover = synthetic_non_square_pixel_png();
    let normalized = normalize_non_square_pixel_png(&source_cover).unwrap();
    assert_eq!(png_dimensions(&normalized), (2, 2));
}

#[test]
fn epub_export_preserves_the_repaired_cover_in_the_recorded_revision() {
    let root = temp_root("epub-export-repaired-cover");
    let source = root.join("source.epub");
    write_minimal_epub_with_xhtml_cover_image(
        &source,
        r#"<img src="../Images/front%20image.png"/>"#,
        "front image.png",
        "image/png",
        &synthetic_non_square_pixel_png(),
    );
    let storage = test_storage_with_books(&root, Vec::new());
    storage.inner.state.lock().unwrap().settings["defaultEpubMode"] = json!("unpacked");
    let book = import_single_epub_for_test(&storage, &source).unwrap();
    let stored = storage.stored_book(&book.id).unwrap();
    get_book_reader_source_impl(&storage, &TaskService::default(), &stored).unwrap();
    let path = "OEBPS/Images/front image.png";
    let repaired = fs::read(storage.book_dir(&book.id).join(UNPACKED_DIR).join(path)).unwrap();
    assert_eq!(png_dimensions(&repaired), (2, 2));

    let output = root.join("export.epub");
    let exported = export_book_impl(&storage, book.id, BookExportFormat::Epub, output.clone())
        .unwrap()
        .unwrap();
    assert_eq!(exported.latest_export_revision, Some(exported.revision));
    let mut archive = ZipArchive::new(Cursor::new(fs::read(output).unwrap())).unwrap();
    let mut cover = Vec::new();
    archive.by_name(path).unwrap().read_to_end(&mut cover).unwrap();
    assert_eq!(cover, repaired);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn epub_materialization_repairs_plain_png_cover_when_another_resource_is_encrypted() {
    let root = temp_root("flow-reader-encrypted-resource-cover-test");
    let source = root.join("source.epub");
    let unpacked = root.join("unpacked");
    write_minimal_epub_with_xhtml_cover_image(
        &source,
        r#"<img src="../Images/real-cover.png"/>"#,
        "real-cover.png",
        "image/png",
        &synthetic_non_square_pixel_png(),
    );
    let file = fs::OpenOptions::new().read(true).write(true).open(&source).unwrap();
    let mut writer = ZipWriter::new_append(file).unwrap();
    let deflated = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    writer.start_file("META-INF/encryption.xml", deflated).unwrap();
    writer
        .write_all(
            br#"<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData>
    <enc:EncryptionMethod Algorithm="urn:example:unrelated-resource"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/protected.bin"/></enc:CipherData>
  </enc:EncryptedData>
</encryption>"#,
        )
        .unwrap();
    writer.start_file("OEBPS/protected.bin", deflated).unwrap();
    writer.write_all(b"encrypted resource").unwrap();
    writer.finish().unwrap();

    assert!(materialize_epub_package(&source, &unpacked).unwrap());
    assert_eq!(
        png_dimensions(&fs::read(unpacked.join("OEBPS/Images/real-cover.png")).unwrap()),
        (2, 2)
    );

    fs::remove_dir_all(root).unwrap();
}

fn epub_import_extracts_cover_from_xhtml_img_cover_page() {
    let root = temp_root("flow-reader-epub-xhtml-img-cover-test");
    let source = root.join("xhtml-img-cover.epub");
    let cover_bytes = b"xhtml-img-cover-bytes";
    write_minimal_epub_with_xhtml_cover_image(
        &source,
        r#"<div><img src="../Images/real-cover.jpeg" alt=""/></div>"#,
        "real-cover.jpeg",
        "image/jpeg",
        cover_bytes,
    );
    let storage = test_storage_with_books(&root, Vec::new());

    let book = import_single_epub_for_test(&storage, &source).unwrap();

    let book_dir = storage.book_dir(&book.id);
    assert_eq!(fs::read(book_dir.join("cover.jpeg")).unwrap(), cover_bytes);
    assert!(!book_dir.join("cover.svg").exists());

    let _ = fs::remove_dir_all(root);
}

fn epub_import_extracts_cover_from_xhtml_svg_image_cover_page() {
    let root = temp_root("flow-reader-epub-xhtml-svg-cover-test");
    let source = root.join("xhtml-svg-cover.epub");
    let cover_bytes = b"xhtml-svg-cover-bytes";
    write_minimal_epub_with_xhtml_cover_image(
        &source,
        r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="../Images/real-cover.jpeg"/></svg>"#,
        "real-cover.jpeg",
        "image/jpeg",
        cover_bytes,
    );
    let storage = test_storage_with_books(&root, Vec::new());

    let book = import_single_epub_for_test(&storage, &source).unwrap();

    let book_dir = storage.book_dir(&book.id);
    assert_eq!(fs::read(book_dir.join("cover.jpeg")).unwrap(), cover_bytes);
    assert!(!book_dir.join("cover.svg").exists());

    let _ = fs::remove_dir_all(root);
}

fn epub_import_uses_first_image_spine_page_when_cover_metadata_is_missing() {
    let root = temp_root("flow-reader-epub-first-image-cover-test");
    let source = root.join("first-image-page.epub");
    let cover_bytes = b"first-image-cover-bytes";
    write_minimal_epub_with_first_image_spine_page(&source, cover_bytes);
    let storage = test_storage_with_books(&root, Vec::new());

    let book = import_single_epub_for_test(&storage, &source).unwrap();

    let book_dir = storage.book_dir(&book.id);
    assert_eq!(fs::read(book_dir.join("cover.jpeg")).unwrap(), cover_bytes);
    assert!(!book_dir.join("cover.svg").exists());

    let _ = fs::remove_dir_all(root);
}

#[test]
fn epub_import_extracts_covers_across_supported_package_variants() {
    epub_import_extracts_cover_from_percent_encoded_zip_path();
    epub_import_extracts_cover_from_xhtml_img_cover_page();
    epub_import_extracts_cover_from_xhtml_svg_image_cover_page();
    epub_import_uses_first_image_spine_page_when_cover_metadata_is_missing();
}

#[test]
fn import_progress_reports_the_published_book_and_preserves_concurrent_reading_state() {
    let root = temp_root("flow-reader-import-interleaved");
    let source = root.join("replace.epub");
    write_minimal_epub_file(&source, "Book", "old body");
    let storage = test_storage_with_books(&root, Vec::new());
    let original = import_single_epub_for_test(&storage, &source).unwrap();
    write_minimal_epub_file(&source, "Book", "new body");

    let other = storage.clone();
    let id = original.id.clone();
    let progress = tauri::ipc::Channel::new(move |_| {
        super::checkpoint::apply_book_state_checkpoints(
            &other,
            vec![BookStateCheckpointInput {
                id: id.clone(),
                state: BookStateCheckpoint {
                    cfi: Some("reading-position".into()),
                    percentage: Some(0.4),
                    definitions: vec![],
                    annotations: vec![],
                    configuration: None,
                },
                state_updated_at: None,
                last_read_at: Some(200),
            }],
        )
        .unwrap();
        apply_folder_import_tags_impl(
            &other,
            vec![FolderImportTagAssignment {
                book_id: id.clone(),
                tag_names: vec!["History".into()],
            }],
        )
        .unwrap();
        let disk = test_storage_from_disk(other.root());
        assert!(disk.library_book(&id).unwrap().source_revision > original.source_revision);
        Ok(())
    });

    import_epub_paths_impl(
        &storage,
        &TaskService::default(),
        vec![path_to_client_string(&source)],
        Some(progress),
    )
    .unwrap();
    let disk = test_storage_from_disk(&root);
    for store in [&storage, &disk] {
        let book = store.library_book(&original.id).unwrap();
        assert_eq!(book.source_hash, hash_file(&source).unwrap());
        assert_eq!(book.cfi.as_deref(), Some("reading-position"));
        assert_eq!(book.tag_ids, [store.lock_state().unwrap().library.tags[0].id.clone()]);
    }
    let _ = fs::remove_dir_all(root);
}

#[test]
fn completed_imports_survive_a_failed_batch_write_and_can_be_flushed_later() {
    let root = temp_root("flow-reader-import-publish-failure");
    let source = root.join("replace.epub");
    let other = root.join("other.epub");
    write_minimal_epub_file(&source, "Replacement", "new");
    write_minimal_epub_file(&other, "Other", "other");
    let mut book = test_library_book(BookSourceFormat::Epub);
    book.source_path = source.clone();
    let storage = test_storage_with_book(&root, book);
    let original = storage.book_dir("book").join(BOOK_FILE);
    write_minimal_epub_file(&original, "Original", "old");
    let library = library_path(&root).unwrap();
    let block = library.clone();
    let progress = tauri::ipc::Channel::new(move |_| {
        fs::create_dir_all(&block).unwrap();
        Ok(())
    });
    let result = import_epub_paths_impl(
        &storage,
        &TaskService::default(),
        vec![path_to_client_string(&source), path_to_client_string(&other)],
        Some(progress),
    );
    assert!(result.unwrap().library_save_failed);
    assert_eq!(fs::read(original).unwrap(), fs::read(&source).unwrap());
    let other_id = id_from_hash(&hash_file(&other).unwrap());
    assert!(storage.library_book(&other_id).is_ok());
    fs::remove_dir(library).unwrap();
    storage.flush_content_dirty().unwrap();
    let disk = test_storage_from_disk(&root);
    assert_eq!(
        disk.library_book("book").unwrap().source_hash,
        hash_file(&source).unwrap()
    );
    assert!(disk.library_book(&other_id).is_ok());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn failed_import_record_is_not_published_with_other_successful_books() {
    for ext in ["epub", "txt"] {
        let root = temp_root("flow-reader-import-state-error");
        let storage = test_storage_with_books(&root, Vec::new());
        let tasks = TaskService::default();
        fs::create_dir_all(&root).unwrap();
        let source = root.join(format!("old.{ext}"));
        let other = root.join(format!("other.{ext}"));
        let write = |path: &Path, text: &str| {
            if ext == "epub" {
                write_minimal_epub_file(path, text, text);
            } else {
                fs::write(path, text).unwrap();
            }
        };
        let import = |paths: Vec<&Path>| {
            let paths = paths.into_iter().map(path_to_client_string).collect::<Vec<_>>();
            if ext == "epub" {
                import_epub_paths_impl(&storage, &tasks, paths, None).unwrap()
            } else {
                let selections = paths
                    .into_iter()
                    .map(|path| TextImportSelection {
                        path,
                        encoding: None,
                        title: None,
                        creator: None,
                    })
                    .collect();
                super::commands::import_text_paths_impl(&storage, &tasks, selections, None, None, None).unwrap()
            }
        };
        write(&source, "Original");
        let original = import(vec![&source]).books.pop().unwrap();
        let dir = storage.book_dir(&original.id);
        fs::write(dir.join(STATE_FILE), b"{").unwrap();
        write(&source, "Replacement");
        write(&other, "Independent");
        let result = import(vec![&source, &other]);
        assert_eq!((result.books.len(), result.failures.len()), (1, 1));
        let disk = test_storage_from_disk(&root);
        assert!(disk.library_book(&result.books[0].id).is_ok());
        let file = dir.join(if ext == "epub" { BOOK_FILE } else { SOURCE_TEXT_FILE });
        for store in [&storage, &disk] {
            let book = store.library_book(&original.id).unwrap();
            assert_eq!(book.source_hash, hash_file(&file).unwrap(), "{ext}");
            assert_eq!(book.source_revision, original.source_revision);
        }
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn epub_import_command_returns_successes_when_later_source_fails() {
    let root = temp_root("flow-reader-epub-partial-import-test");
    let source = root.join("valid.epub");
    let broken = root.join("broken.epub");
    write_minimal_epub_file(&source, "Valid Book", "valid body");
    fs::write(&broken, b"not an epub").unwrap();
    let storage = test_storage_with_books(&root, Vec::new());
    let tasks = TaskService::default();

    let result = import_epub_paths_impl(
        &storage,
        &tasks,
        vec![
            source.to_string_lossy().to_string(),
            broken.to_string_lossy().to_string(),
        ],
        None,
    )
    .unwrap();

    assert_eq!(result.books.len(), 1);
    assert_eq!(result.failures.len(), 1);
    assert_eq!(result.failures[0].filename, "broken.epub");
    assert_eq!(
        result.books[0].metadata.get("title").and_then(Value::as_str),
        Some("Valid Book")
    );

    let _ = fs::remove_dir_all(root);
}

#[test]
fn historical_content_gets_its_own_identity_after_source_replacement() {
    let root = temp_root("historical-epub");
    let source = root.join("current.epub");
    let original = root.join("original.epub");
    write_minimal_epub_file(&source, "First", "first body");
    fs::copy(&source, &original).unwrap();
    let storage = test_storage_with_books(&root, Vec::new());
    let first = import_single_epub_for_test(&storage, &source).unwrap();
    write_minimal_epub_file(&source, "Second", "second body");
    import_single_epub_for_test(&storage, &source).unwrap();
    let external = open_external_epub_path_impl(&storage, &original).unwrap();
    assert_ne!(external.id, first.id);
    assert_eq!(open_external_epub_path_impl(&storage, &source).unwrap().id, first.id);
    assert_eq!(
        import_single_epub_for_test(&storage, &original).unwrap().id,
        external.id
    );
    assert_eq!(storage.stored_book(&first.id).unwrap().source_path, source);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn epub_import_resolves_content_and_path_identity_without_losing_local_changes() {
    let root = temp_root("flow-reader-epub-replace-cleanup-test");
    let source_dir = root.join("first");
    let source = source_dir.join("replace.epub");
    write_minimal_epub_file(&source, "Old Book", "old body");
    let storage = test_storage_with_books(&root, Vec::new());
    let old_book = import_single_epub_for_test(&storage, &source).unwrap();
    {
        let mut state = storage.inner.state.lock().unwrap();
        state.library.books[0].metadata = json!({"title": "Custom title", "creator": "Custom author"});
    }
    let book_dir = storage.book_dir(&old_book.id);
    fs::create_dir_all(book_dir.join(UNPACKED_DIR)).unwrap();
    fs::write(book_dir.join(UNPACKED_DIR).join("stale.txt"), "stale").unwrap();
    let stale_cache_path = storage.search_text_cache_path(&old_book.id, old_book.source_revision, old_book.revision);
    fs::write(&stale_cache_path, "stale").unwrap();

    let moved_source = root.join("moved/renamed.epub");
    fs::create_dir_all(moved_source.parent().unwrap()).unwrap();
    fs::rename(&source, &moved_source).unwrap();
    let renamed_book = import_single_epub_for_test(&storage, &moved_source).unwrap();
    assert_eq!(old_book.id, renamed_book.id);
    assert_eq!(renamed_book.source_revision, old_book.source_revision);
    assert_eq!(renamed_book.revision, old_book.revision);
    assert_eq!(renamed_book.name, "renamed.epub");
    assert_eq!(
        storage.stored_book(&old_book.id).unwrap().source_path,
        moved_source.clone()
    );
    assert!(book_dir.join(UNPACKED_DIR).exists());
    assert!(stale_cache_path.exists());

    write_minimal_epub_file(&moved_source, "New Book", "new body");
    let new_book = import_single_epub_for_test(&storage, &moved_source).unwrap();

    assert_eq!(old_book.id, new_book.id);
    assert_eq!(new_book.source_revision, 2);
    assert_eq!(new_book.revision, 1);
    assert_eq!(new_book.latest_export_revision, None);
    assert_eq!(
        new_book.metadata.get("title").and_then(Value::as_str),
        Some("Custom title")
    );
    assert_eq!(
        new_book.metadata.get("creator").and_then(Value::as_str),
        Some("Custom author")
    );
    assert!(!book_dir.join(UNPACKED_DIR).exists());
    assert!(!stale_cache_path.exists());

    let other_source = root.join("second/renamed.epub");
    write_minimal_epub_file(&other_source, "Another Book", "another body");
    let other_book = import_single_epub_for_test(&storage, &other_source).unwrap();
    assert_ne!(old_book.id, other_book.id);
    assert_eq!(storage.inner.state.lock().unwrap().library.books.len(), 2);

    mark_library_book_content_updated(&storage, &old_book.id).unwrap();
    write_minimal_epub_file(&moved_source, "Conflicting Book", "conflicting body");
    let result = import_epub_paths_impl(
        &storage,
        &TaskService::default(),
        vec![moved_source.to_string_lossy().to_string()],
        None,
    )
    .unwrap();
    assert!(result.books.is_empty());
    assert!(result.failures.is_empty());
    assert_eq!(result.skipped, vec!["renamed.epub"]);
    let preserved = storage.stored_book(&old_book.id).unwrap();
    assert!(preserved.content_edited_at.is_some());
    assert_eq!(
        preserved.metadata.get("title").and_then(Value::as_str),
        Some("Custom title")
    );

    let _ = fs::remove_dir_all(root);
}

#[test]
fn import_identity_uses_export_hash_only_for_current_managed_content() {
    let mut managed = test_library_book(BookSourceFormat::Txt);
    managed.source_path = Path::new("original.txt").to_path_buf();
    managed.source_hash = "original".to_string();
    managed.source_revision = 1;
    managed.revision = 2;
    managed.latest_export_revision = Some(2);
    managed.latest_export_hash = Some("exported".to_string());

    let books = std::slice::from_ref(&managed);
    let index = super::BookImportLookupIndex::from_books(books);
    assert!(matches!(
        existing_book_import(&index, books, Path::new("renamed.txt"), "exported"),
        Some(ExistingBookImport::AdoptSource(0))
    ));

    let mut referenced = managed;
    referenced.source_storage = SourceStorage::Referenced;
    referenced.source_path = Path::new("referenced.txt").to_path_buf();
    referenced.source_hash = "replacement".to_string();
    referenced.source_revision = 3;
    referenced.revision = 4;
    referenced.latest_export_revision = Some(4);
    referenced.latest_export_hash = Some("exported".to_string());

    let books = std::slice::from_ref(&referenced);
    let index = super::BookImportLookupIndex::from_books(books);
    assert!(matches!(
        existing_book_import(&index, books, Path::new("referenced.txt"), "exported",),
        Some(ExistingBookImport::ReplaceContent(0))
    ));
}

#[test]
fn unpack_package_reuses_in_flight_task_for_same_book_revision() {
    let root = temp_root("flow-reader-unpack-idempotent-test");
    let storage = Arc::new(test_storage_with_book(&root, test_library_book(BookSourceFormat::Epub)));
    fs::create_dir_all(storage.book_dir("book")).unwrap();
    fs::write(storage.book_dir("book").join(BOOK_FILE), b"placeholder").unwrap();
    let tasks = Arc::new(TaskService::default());
    let runs = Arc::new(AtomicUsize::new(0));
    let book = storage.stored_book("book").unwrap();

    let first = {
        let storage = Arc::clone(&storage);
        let tasks = Arc::clone(&tasks);
        let runs = Arc::clone(&runs);
        let book = book.clone();
        thread::spawn(move || {
            ensure_book_package_path_with_unpacker(&storage, &tasks, &book, |_, dest| {
                runs.fetch_add(1, Ordering::SeqCst);
                thread::sleep(Duration::from_millis(100));
                write_minimal_unpacked_package(dest, "first");
                Ok(())
            })
        })
    };

    thread::sleep(Duration::from_millis(20));

    let second = {
        let storage = Arc::clone(&storage);
        let tasks = Arc::clone(&tasks);
        let runs = Arc::clone(&runs);
        thread::spawn(move || {
            ensure_book_package_path_with_unpacker(&storage, &tasks, &book, |_, dest| {
                runs.fetch_add(1, Ordering::SeqCst);
                write_minimal_unpacked_package(dest, "second");
                Ok(())
            })
        })
    };

    let first_path = first.join().unwrap().unwrap();
    let second_path = second.join().unwrap().unwrap();

    assert_eq!(first_path, second_path);
    assert_eq!(runs.load(Ordering::SeqCst), 1);
    let published = fs::read_to_string(first_path).unwrap();
    assert!(published.contains("first") || published.contains("second"));

    let _ = fs::remove_dir_all(root);
}

#[test]
fn stale_materialization_requests_do_not_recreate_book_content() {
    for format in [BookSourceFormat::Txt, BookSourceFormat::Epub] {
        for deleted in [false, true] {
            let root = temp_root("flow-reader-stale-materialize");
            fs::create_dir_all(&root).unwrap();
            let mut book = test_library_book(format);
            book.source_storage = SourceStorage::Referenced;
            book.source_path = root.join(if format == BookSourceFormat::Txt {
                "original.txt"
            } else {
                "original.epub"
            });
            if format == BookSourceFormat::Txt {
                fs::write(&book.source_path, "第一章 示例\n正文。\n").unwrap();
            } else {
                write_minimal_epub_file(&book.source_path, "Example", "Body");
            }
            let storage = test_storage_with_book(&root, book.clone());
            let tasks = TaskService::default();
            if deleted {
                super::deletion::delete_books_impl(&storage, &tasks, vec![book.id.clone()]).unwrap();
            } else {
                mark_library_book_content_updated(&storage, &book.id).unwrap();
            }
            let result = super::ensure_book_package_path(&storage, &tasks, &book);
            assert!(result.is_err(), "stale request accepted: {format:?}, deleted={deleted}");
            assert!(!storage.book_dir(&book.id).join(UNPACKED_DIR).exists());
            if deleted {
                assert!(!storage.book_dir(&book.id).exists(), "deleted directory was recreated");
            }
            fs::remove_dir_all(root).unwrap();
        }
    }
}

#[test]
fn stale_unpack_result_is_not_published() {
    let root = temp_root("flow-reader-unpack-stale-test");
    let storage = test_storage_with_book(&root, test_library_book(BookSourceFormat::Epub));
    fs::create_dir_all(storage.book_dir("book")).unwrap();
    fs::write(storage.book_dir("book").join(BOOK_FILE), b"placeholder").unwrap();
    let tasks = TaskService::default();
    let book = storage.stored_book("book").unwrap();

    let result = ensure_book_package_path_with_unpacker(&storage, &tasks, &book, |_, dest| {
        write_minimal_unpacked_package(dest, "stale");
        let mut state = storage.inner.state.lock().unwrap();
        let book = state.library.books.iter_mut().find(|book| book.id == "book").unwrap();
        book.revision = book.revision.saturating_add(1);
        Ok(())
    });

    assert!(result.is_err());
    assert!(!storage.book_dir("book").join(UNPACKED_DIR).exists());

    let _ = fs::remove_dir_all(root);
}

#[test]
fn failed_unpack_does_not_expose_partial_directory() {
    let root = temp_root("flow-reader-unpack-atomic-test");
    let storage = test_storage_with_book(&root, test_library_book(BookSourceFormat::Epub));
    fs::create_dir_all(storage.book_dir("book")).unwrap();
    fs::write(storage.book_dir("book").join(BOOK_FILE), b"placeholder").unwrap();
    let tasks = TaskService::default();
    let book = storage.stored_book("book").unwrap();

    let result = ensure_book_package_path_with_unpacker(&storage, &tasks, &book, |_, dest| {
        fs::create_dir_all(dest.join("OEBPS")).unwrap();
        fs::write(dest.join("OEBPS").join("partial.xhtml"), "partial").unwrap();
        Err("unpack failed".to_string())
    });

    assert!(result.is_err());
    assert!(!storage.book_dir("book").join(UNPACKED_DIR).exists());

    let _ = fs::remove_dir_all(root);
}

#[test]
fn archive_only_epub_reader_source_exposes_package_resources_without_unpacking() {
    let root = temp_root("flow-reader-archive-reader-source-test");
    let storage = test_storage_with_book(&root, test_library_book(BookSourceFormat::Epub));
    let book_dir = storage.book_dir("book");
    let book_path = book_dir.join(BOOK_FILE);
    write_minimal_epub_with_invalid_windows_entry(&book_path);
    let tasks = TaskService::default();
    let book = storage.stored_book("book").unwrap();

    let source = get_book_reader_source_impl(&storage, &tasks, &book).unwrap();

    assert_eq!(source.mode, BookReaderSourceMode::Opf);
    assert!(source.path.ends_with("/book/OEBPS/content.opf"));
    assert!(source.root_path.as_deref().is_some_and(|path| path.ends_with("/book/")));
    assert!(
        String::from_utf8(storage.read_archive_resource("book", "OEBPS/content.opf").unwrap())
            .unwrap()
            .contains("invalid:path.xhtml")
    );
    assert!(
        String::from_utf8(
            storage
                .read_archive_resource("book", "OEBPS/Text/invalid:path.xhtml")
                .unwrap()
        )
        .unwrap()
        .contains("非法路径章节")
    );
    assert!(!book_dir.join(UNPACKED_DIR).exists());

    let _ = fs::remove_dir_all(root);
}

#[test]
fn archive_only_epub_search_reads_sections_from_package() {
    let root = temp_root("flow-reader-archive-search-test");
    let storage = test_storage_with_book(&root, test_library_book(BookSourceFormat::Epub));
    let book_dir = storage.book_dir("book");
    write_minimal_epub_with_invalid_windows_entry(&book_dir.join(BOOK_FILE));
    let tasks = TaskService::default();
    let book = storage.stored_book("book").unwrap();

    let cache = load_or_build_search_text_cache(&storage, &tasks, &book).unwrap();
    let hits = search_text_in_cache(&cache, "非法路径章节", None);

    assert_eq!(cache.sections.len(), 2);
    assert!(
        cache
            .sections
            .iter()
            .any(|section| section.href == "Text/invalid:path.xhtml" && section.text.contains("非法路径章节 keyword"))
    );
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, "Text/invalid:path.xhtml");
    let cache_path = storage.search_text_cache_path(&book.id, book.source_revision, book.revision);
    assert_eq!(cache_path.file_name().unwrap(), "search-text.v2.s1.r1.json.zst");
    assert!(!cache_path.exists());
    storage.set_derived_cache_active(&book.id, false).unwrap();
    assert!(cache_path.exists());
    assert!(!book_dir.join(UNPACKED_DIR).exists());

    let _ = fs::remove_dir_all(root);
}

#[test]
fn archive_only_epub_text_replacement_is_not_supported() {
    let root = temp_root("flow-reader-archive-replace-test");
    let mut book = test_library_book(BookSourceFormat::Epub);
    book.content_mode = BookContentMode::ArchiveOnly;
    let storage = test_storage_with_book(&root, book);
    let book_dir = storage.book_dir("book");
    write_minimal_epub_with_invalid_windows_entry(&book_dir.join(BOOK_FILE));
    let target = BookTextReplaceTarget {
        heading_part_index: None,
        section_href: "Text/invalid:path.xhtml".to_string(),
        text_node_index: 0,
        text_node_text: "非法路径章节 keyword。".to_string(),
        start_offset: 0,
        end_offset: 2,
        paragraph_index: None,
    };

    let error = replace_book_text_impl(
        &storage,
        "book".to_string(),
        target,
        "非法".to_string(),
        "替换".to_string(),
    )
    .unwrap_err();

    assert_eq!(error, "BOOK_CONTENT_NOT_EDITABLE");
    assert!(!book_dir.join(UNPACKED_DIR).exists());

    let _ = fs::remove_dir_all(root);
}

#[test]
fn export_publishes_newly_detected_archive_access_only_with_the_export_record() {
    let root = temp_root("flow-reader-export-detected-access");
    let storage = test_storage_with_book(&root, test_library_book(BookSourceFormat::Epub));
    write_minimal_epub_with_invalid_windows_entry(&storage.book_dir("book").join(BOOK_FILE));
    let output = root.join("target.epub");
    fs::create_dir(&output).unwrap();

    assert!(export_book_impl(&storage, "book".into(), BookExportFormat::Epub, output.clone()).is_err());
    assert!(storage.library_book("book").unwrap().editable);
    assert!(!library_path(&root).unwrap().exists());

    fs::remove_dir(&output).unwrap();
    export_book_impl(&storage, "book".into(), BookExportFormat::Epub, output).unwrap();
    let persisted = test_storage_from_disk(&root).library_book("book").unwrap();
    assert_eq!(persisted.content_mode, BookContentMode::ArchiveOnly);
    assert!(!persisted.editable);
    assert_eq!(persisted.latest_export_revision, Some(1));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn archive_only_epub_export_copies_original_package_without_unpacking() {
    let root = temp_root("flow-reader-archive-export-test");
    let mut book = test_library_book(BookSourceFormat::Epub);
    book.content_mode = BookContentMode::ArchiveOnly;
    let storage = test_storage_with_book(&root, book);
    let book_dir = storage.book_dir("book");
    let book_path = book_dir.join(BOOK_FILE);
    write_minimal_epub_with_invalid_windows_entry(&book_path);
    let original = fs::read(&book_path).unwrap();
    let output = root.join("exported.epub");

    let exported = export_book_impl(&storage, "book".to_string(), BookExportFormat::Epub, output.clone())
        .unwrap()
        .unwrap();

    assert_eq!(fs::read(output).unwrap(), original);
    assert_eq!(exported.latest_export_revision, Some(1));
    assert_eq!(exported.latest_export_hash, Some(hash_file(&book_path).unwrap()));
    assert!(!book_dir.join(UNPACKED_DIR).exists());

    let _ = fs::remove_dir_all(root);
}

#[test]
fn failed_flush_keeps_library_dirty_for_retry() {
    let root = temp_root("flow-reader-flush-retry-test");
    let storage = test_storage_with_books(&root, vec![test_library_book(BookSourceFormat::Epub)]);
    let path = library_path(&root).unwrap();
    fs::create_dir_all(&path).unwrap();
    storage.mark_library_dirty();

    assert!(storage.flush_content_dirty().is_err());
    assert!(storage.lock_state().unwrap().library_dirty);

    fs::remove_dir(&path).unwrap();
    storage
        .flush_content_dirty()
        .expect("dirty library should be retryable");
    assert!(!storage.lock_state().unwrap().library_dirty);
    assert!(path.is_file());

    let _ = fs::remove_dir_all(root);
}

#[test]
fn book_read_repairs_summary_from_committed_state_after_failed_library_flush() {
    let root = temp_root("flow-reader-summary-repair");
    let mut book = test_library_book_with_id("reading-book", BookSourceFormat::Epub);
    book.cfi = Some("old-position".into());
    book.percentage = Some(0.2);
    book.updated_at = Some(50);
    book.last_read_at = Some(60);
    let storage = test_storage_with_book(&root, book);
    storage.mark_library_dirty();
    storage.flush_content_dirty().unwrap();
    let library_file = library_path(&root).unwrap();
    let old_library = fs::read(&library_file).unwrap();
    fs::remove_file(&library_file).unwrap();
    fs::create_dir(&library_file).unwrap();

    assert!(
        persist_book_states_and_flush(
            &storage,
            vec![BookStateCheckpointInput {
                id: "reading-book".into(),
                state: BookStateCheckpoint {
                    cfi: Some("saved-position".into()),
                    percentage: Some(0.8),
                    definitions: vec![],
                    annotations: vec![json!({"id": "saved-note"})],
                    configuration: None,
                },
                state_updated_at: Some(100),
                last_read_at: Some(200),
            }]
        )
        .is_err()
    );
    fs::remove_dir(&library_file).unwrap();
    fs::write(&library_file, old_library).unwrap();

    let reloaded = test_storage_from_disk(&root);
    let record = get_book_impl(&reloaded, "reading-book".into()).unwrap().unwrap();
    assert_eq!(record.cfi.as_deref(), Some("saved-position"));
    assert_eq!(record.percentage, Some(0.8));
    assert_eq!(record.updated_at, Some(100));
    assert_eq!(record.last_read_at, Some(200));
    assert_eq!(record.annotations, vec![json!({"id": "saved-note"})]);
    reloaded.flush_content_dirty().unwrap();
    let repaired: Library = read_json_or_default(&library_file).unwrap();
    assert_eq!(repaired.books[0].cfi, record.cfi);
    assert_eq!(repaired.books[0].percentage, record.percentage);
    assert_eq!(repaired.books[0].last_read_at, record.last_read_at);

    // Legacy states have no timestamps; positions can move backwards or be cleared.
    let state_file = reloaded.book_dir("reading-book").join(STATE_FILE);
    for (cfi, percentage) in [(None, None), (Some("earlier-position"), Some(0.1))] {
        fs::write(
            &state_file,
            serde_json::to_vec(&json!({
                "version": BOOK_STATE_VERSION, "cfi": cfi, "percentage": percentage,
            }))
            .unwrap(),
        )
        .unwrap();
        let record = get_book_impl(&reloaded, "reading-book".into()).unwrap().unwrap();
        assert_eq!(record.cfi.as_deref(), cfi);
        assert_eq!(record.percentage, percentage);
        assert_eq!(record.updated_at, Some(100));
        assert_eq!(record.last_read_at, Some(200));
        assert_eq!(reloaded.stored_book("reading-book").unwrap().cfi, record.cfi);
    }

    // An absent or invalid file is not an authoritative empty reading state.
    let before = reloaded.stored_book("reading-book").unwrap();
    fs::write(&state_file, b"invalid json").unwrap();
    assert!(get_book_impl(&reloaded, "reading-book".into()).is_err());
    assert_eq!(
        reloaded.stored_book("reading-book").unwrap().last_read_at,
        before.last_read_at
    );
    fs::remove_file(&state_file).unwrap();
    let record = get_book_impl(&reloaded, "reading-book".into()).unwrap().unwrap();
    assert_eq!(record.cfi, before.cfi);
    assert_eq!(record.percentage, before.percentage);
    assert_eq!(record.last_read_at, before.last_read_at);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn partial_checkpoint_failure_keeps_committed_summaries_dirty() {
    let root = temp_root("flow-reader-summary-partial");
    let storage = test_storage_with_books(
        &root,
        vec![
            test_library_book_with_id("first", BookSourceFormat::Epub),
            test_library_book_with_id("second", BookSourceFormat::Epub),
        ],
    );
    fs::create_dir_all(storage.book_dir("second").join(STATE_FILE)).unwrap();
    let checkpoints = ["first", "second"].map(|id| BookStateCheckpointInput {
        id: id.into(),
        state: BookStateCheckpoint {
            cfi: Some("saved-position".into()),
            percentage: Some(0.6),
            definitions: vec![],
            annotations: vec![],
            configuration: None,
        },
        state_updated_at: Some(100),
        last_read_at: Some(200),
    });
    assert!(persist_book_states_and_flush(&storage, checkpoints.into()).is_err());
    assert_eq!(
        storage.stored_book("first").unwrap().cfi.as_deref(),
        Some("saved-position")
    );
    assert_eq!(storage.stored_book("second").unwrap().cfi, None);
    storage.flush_content_dirty().unwrap();
    let saved: Library = read_json_or_default(&library_path(&root).unwrap()).unwrap();
    assert_eq!(saved.books[0].cfi.as_deref(), Some("saved-position"));
    assert_eq!(saved.books[1].cfi, None);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn book_state_checkpoint_flushes_the_unified_book_aggregate() {
    let root = temp_root("flow-reader-book-checkpoint-scope-test");
    let mut library_book = test_library_book_with_id("library-book", BookSourceFormat::Epub);
    library_book.created_at = 100;
    library_book.content_edited_at = Some(150);
    library_book.updated_at = Some(250);
    library_book.last_read_at = Some(350);
    let mut external_book = test_library_book_with_id("external-book", BookSourceFormat::Epub);
    external_book.scope = BookScope::External;
    let storage = test_storage_with_books(&root, vec![library_book, external_book]);

    persist_book_states_and_flush(
        &storage,
        vec![BookStateCheckpointInput {
            id: "library-book".to_string(),
            state: BookStateCheckpoint {
                cfi: Some("epubcfi(/6/4)".to_string()),
                percentage: Some(0.25),
                definitions: vec!["library definition".to_string()],
                annotations: vec![json!({"id": "library-note", "note": "saved"})],
                configuration: Some(json!({"theme": "sepia"})),
            },
            state_updated_at: Some(200),
            last_read_at: Some(300),
        }],
    )
    .unwrap();

    let library_after_checkpoint = fs::read(library_path(&root).unwrap()).unwrap();
    let persisted_library: Library = serde_json::from_slice(&library_after_checkpoint).unwrap();
    let persisted_library_book = persisted_library
        .books
        .iter()
        .find(|book| book.id == "library-book")
        .unwrap();
    assert_eq!(persisted_library_book.created_at, 100);
    assert_eq!(persisted_library_book.content_edited_at, Some(150));
    assert_eq!(persisted_library_book.updated_at, Some(250));
    assert_eq!(persisted_library_book.last_read_at, Some(350));
    assert!(!storage.lock_state().unwrap().library_dirty);

    persist_book_states_and_flush(
        &storage,
        vec![BookStateCheckpointInput {
            id: "external-book".to_string(),
            state: BookStateCheckpoint {
                cfi: Some("epubcfi(/6/8)".to_string()),
                percentage: Some(0.75),
                definitions: Vec::new(),
                annotations: vec![json!({"id": "external-note", "note": "saved"})],
                configuration: None,
            },
            state_updated_at: Some(400),
            last_read_at: Some(500),
        }],
    )
    .unwrap();

    assert!(!storage.lock_state().unwrap().library_dirty);
    let library_after_external_checkpoint: Library =
        serde_json::from_slice(&fs::read(library_path(&root).unwrap()).unwrap()).unwrap();
    let persisted_external_book = library_after_external_checkpoint
        .books
        .iter()
        .find(|book| book.id == "external-book")
        .unwrap();
    assert_eq!(persisted_external_book.scope, BookScope::External);
    assert_eq!(persisted_external_book.cfi.as_deref(), Some("epubcfi(/6/8)"));
    assert_eq!(persisted_external_book.percentage, Some(0.75));
    assert_eq!(persisted_external_book.updated_at, Some(400));
    assert_eq!(persisted_external_book.last_read_at, Some(500));
    let external_state: BookState = read_json_or_default(&storage.book_dir("external-book").join(STATE_FILE)).unwrap();
    assert_eq!(
        external_state.annotations,
        vec![json!({"id": "external-note", "note": "saved"})]
    );

    let _ = fs::remove_dir_all(root);
}

#[test]
fn bounded_epub_read_rejects_content_past_the_limit() {
    let result = read_bounded_bytes(Cursor::new(b"123456789"), 8, "Synthetic EPUB entry");

    assert!(result.is_err());
}

#[test]
fn normalizes_supported_publication_dates_and_preserves_unrecognized_values() {
    let cases = [
        ("2020/1/1", "2020-01-01"),
        ("2020-1-1 12:34:56", "2020-01-01"),
        ("2020.1.1T12:34:56Z", "2020-01-01"),
        ("2020年1月1日", "2020-01-01"),
        ("20200101", "2020-01-01"),
        ("202001", "2020-01"),
        ("2020-01", "2020-01"),
        ("2020", "2020"),
    ];

    for (input, expected) in cases {
        assert_eq!(normalize_publication_date(input), expected);
    }

    for input in ["2020/13/1", "not a date"] {
        assert_eq!(normalize_publication_date(input), input);
    }
}

#[test]
fn removes_trailing_authorship_marker_from_epub_creator() {
    assert_eq!(normalize_epub_creator("  示例作者 著  "), "示例作者");
}

#[test]
fn parses_text_import_chapter_hierarchy() {
    let text = "第一卷 起始\n第001章 开端\n第一段正文。\n第二段正文。\n第002章 继续\n第三段正文。";
    let document = parse_text_import_document(text, "测试书", None);

    assert_eq!(document.sections.len(), 3);
    assert_eq!(document.sections[0].title, "第一卷 起始");
    assert_eq!(document.sections[1].parent.as_deref(), Some("第一卷 起始"));
    assert_eq!(document.sections[1].title, "第001章 开端");
    assert_eq!(document.sections[2].title, "第002章 继续");
    assert_eq!(document.chapters[0].role, "group");
    assert_eq!(document.chapters[1].role, "chapter");
}

#[test]
fn requires_whitespace_before_named_default_headings() {
    for text in [
        "第一卷\n第一章\n正文。",
        "第一卷 卷名\n第一章 章名\n正文。",
        "第 一 卷 卷名\n第　一　章 章名\n正文。",
        "Book 1\nChapter I\n正文。",
        "PART IV 卷名\nchapter 2 章名\n正文。",
        "volume ii\nCHAPTER iii\n正文。",
    ] {
        let document = parse_text_import_document(text, "测试书", None);

        assert_eq!(document.sections.len(), 2);
        assert!(document.sections[0].is_group);
        assert!(!document.sections[1].is_group);
    }

    let document = parse_text_import_document("第一卷卷名\n第一章章名\n正文。", "测试书", None);

    assert_eq!(document.sections.len(), 1);
    assert_eq!(document.sections[0].title, "测试书");
    assert_eq!(
        document.sections[0].paragraphs,
        vec!["第一卷卷名", "第一章章名", "正文。"]
    );

    for heading in [
        "序",
        "序章",
        "前言 标题",
        "番外",
        "番外一",
        "番外一 标题",
        "番外 1",
        "番外 一 标题",
    ] {
        let source_text = format!("{heading}\n正文。");
        let document = parse_text_import_document(&source_text, "测试书", None);
        assert_eq!(document.sections[0].title, heading);
        assert_eq!(document.sections[0].paragraphs, vec!["正文。"]);
    }

    for line in [
        "Book 1title",
        "Volume IVexample",
        "Chapter 1title",
        "Chapter 1IV",
        "序言写得不错",
        "番外一写得不错",
    ] {
        let source_text = format!("{line}\n正文。");
        let document = parse_text_import_document(&source_text, "测试书", None);
        assert_eq!(document.sections[0].title, "测试书", "{line}");
        assert_eq!(document.sections[0].paragraphs, vec![line, "正文。"]);
    }
}

#[test]
fn retains_empty_chapters_in_mixed_text() {
    let document = parse_text_import_document("Chapter 1\nChapter 2\nBody\nChapter 3", "Book", None);
    let titles = document.sections.iter().map(|s| s.title.as_str()).collect::<Vec<_>>();
    assert_eq!(titles, ["Chapter 1", "Chapter 2", "Chapter 3"]);
    assert_eq!(document.sections[1].paragraphs, ["Body"]);
}

#[test]
fn keeps_volume_intro_in_group_section() {
    let text = "第一卷 分组甲\n　　引言甲。\n引言乙。\n第一章 章节甲\n正文甲。\n第二卷 分组乙\n引言丙。";
    let document = parse_text_import_document(text, "测试书", None);

    assert_eq!(document.sections.len(), 3);
    assert!(document.sections[0].is_group);
    assert_eq!(document.sections[0].paragraphs, vec!["引言甲。", "引言乙。"]);
    assert!(!document.sections[1].is_group);
    assert_eq!(document.sections[1].paragraphs, vec!["正文甲。"]);
    assert!(document.sections[2].is_group);
    assert_eq!(document.sections[2].paragraphs, vec!["引言丙。"]);
    assert_eq!(document.chapters.len(), 3);
}

#[test]
fn generates_valid_text_import_opf_metadata() {
    let document = parse_text_import_document("第1章 开始\n正文。", "测试书", None);
    let opf = text_content_opf(&document, "作者", Some("zh"));

    assert!(opf.contains(r#"<dc:title>测试书</dc:title>"#));
    assert!(opf.contains(r#"<dc:creator>作者</dc:creator>"#));
    assert!(opf.contains(r#"<meta name="cover" content="cover-image"/>"#));
    let timestamp = opf.split_once(r#"<meta property="dcterms:modified">"#).unwrap().1;
    let timestamp = timestamp.split_once("</meta>").unwrap().0;
    chrono::NaiveDateTime::parse_from_str(timestamp, "%Y-%m-%dT%H:%M:%SZ").unwrap();
    assert!(opf.contains(
        r#"<item id="cover-image" href="Images/cover.svg" media-type="image/svg+xml" properties="cover-image"/>"#
    ));
    assert!(!opf.contains("cover.xhtml"));
    assert!(!opf.contains("flow:source"));
}

#[test]
fn materialized_txt_uses_source_encoding_for_language_tags() {
    let root = temp_root("flow-reader-text-language-test");
    fs::create_dir_all(&root).unwrap();
    let tasks = TaskService::default();
    for (encoding, language) in [
        ("gb18030", Some("zh")),
        ("big5", Some("zh-Hant")),
        ("shift_jis", Some("ja")),
        ("euc-kr", Some("ko")),
        ("utf-8", None),
        ("utf-16le", None),
        ("windows-1252", None),
    ] {
        let mut book = test_library_book_with_id(encoding, BookSourceFormat::Txt);
        book.source_storage = SourceStorage::Referenced;
        book.source_path = root.join(format!("{encoding}.txt"));
        book.metadata = json!({"title": "Sample book", "sourceEncodingId": encoding});
        let source =
            super::encode_text_bytes("Chapter 1\nSample paragraph.\n", encoding, encoding == "utf-16le").unwrap();
        fs::write(&book.source_path, source).unwrap();
        let storage = test_storage_with_book(&root, book.clone());
        let opf_path = super::ensure_book_package_path(&storage, &tasks, &book).unwrap();
        let opf = fs::read_to_string(&opf_path).unwrap();
        let opf = roxmltree::Document::parse(&opf).unwrap();
        let opf_language = opf.descendants().find(|node| node.has_tag_name("language"));
        assert_eq!(
            opf_language.and_then(|node| node.text()),
            Some(language.unwrap_or("und")),
            "{encoding}"
        );

        for path in ["Text/part0001.xhtml", "nav.xhtml"] {
            let xhtml = fs::read_to_string(opf_path.parent().unwrap().join(path)).unwrap();
            let xhtml = roxmltree::Document::parse_with_options(
                &xhtml,
                roxmltree::ParsingOptions {
                    allow_dtd: true,
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(xhtml.root_element().attribute("lang"), language, "{encoding}: {path}");
        }
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn detects_large_utf8_text_before_legacy_candidates() {
    let text = "第一章 UTF-8 文本\n这是合法的 UTF-8 中文内容。\n".repeat(20_000);
    let decoded = decode_text_bytes(text.as_bytes(), None);

    assert_eq!(decoded.encoding, "utf-8");
}

#[test]
fn marks_generated_text_body_on_container_only() {
    let document = parse_text_import_document("第1章 开始\n第一段。\n第二段。", "测试书", None);
    let xhtml = text_section_xhtml(&document.sections[0]);

    assert!(xhtml.contains(r#"<div class="flow-txt-body" data-flow-body-text="true">"#));
    assert!(xhtml.contains("    <p>第一段。</p>\n    <p>第二段。</p>\n"));
    assert!(!xhtml.contains(r#"<p class="flow-txt-body""#));
}

#[test]
fn preserves_numeric_character_references_in_generated_text_xhtml() {
    let document = parse_text_import_document("第1章 开始\n看看&#128064;\n&#X1F440;", "测试书", None);
    let xhtml = text_section_xhtml(&document.sections[0]);

    assert!(xhtml.contains("<p>看看&#128064;</p>"));
    assert!(!xhtml.contains("&amp;#128064;"));
    let parsed = roxmltree::Document::parse_with_options(
        &xhtml,
        roxmltree::ParsingOptions {
            allow_dtd: true,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        parsed
            .descendants()
            .filter(|node| node.has_tag_name("p"))
            .nth(1)
            .unwrap()
            .text(),
        Some("&#X1F440;")
    );
}

#[test]
fn txt_entity_edits_preserve_source_positions_and_rendered_text() {
    let root = temp_root("flow-entity-edit");
    let text_dir = root.join("Text");
    fs::create_dir_all(&text_dir).unwrap();
    let source_path = root.join("source.txt");
    for (encoding, raw) in [
        ("utf-8", "A👀Z"),
        ("utf-16le", "A👀Z"),
        ("utf-16be", "A👀Z"),
        ("utf-8", "A&#x1F440;Z"),
        ("utf-8", "A&#128064;Z"),
        ("gb18030", "A👀Z"),
        ("gb18030", "A&#128064;Z"),
        ("windows-1252", "A&#128064;Z"),
    ] {
        for (start, end, old, new) in [
            (0, 1, "A", "B"),
            (1, 3, "👀", "😀"),
            (3, 4, "Z", "Q"),
            (0, 4, "A👀Z", "&#128064;"),
        ] {
            let target = BookTextReplaceTarget {
                heading_part_index: None,
                section_href: "Text/part0001.xhtml".to_string(),
                text_node_index: 0,
                text_node_text: "A👀Z".to_string(),
                start_offset: start,
                end_offset: end,
                paragraph_index: Some(0),
            };
            let source_text = format!("Chapter 1 &#x1F440;\n{raw}");
            let original = parse_text_import_document(&source_text, "Book", None);
            fs::write(root.join("nav.xhtml"), text_nav_xhtml(&original, None)).unwrap();
            fs::write(
                text_dir.join("part0001.xhtml"),
                text_section_xhtml(&original.sections[0]),
            )
            .unwrap();
            let prefix = "Chapter 1 &#x1F440;\r\n  ";
            let suffix = "  \r\nUntouched tail\r\n";
            fs::write(
                &source_path,
                super::text_import::encode_text_bytes(&format!("{prefix}{raw}{suffix}"), encoding, true).unwrap(),
            )
            .unwrap();
            let update = super::editing::generated_txt_source_update_streaming(
                &source_path,
                &json!({"sourceEncodingId": encoding}),
                &text_dir,
                &target,
                old,
                new,
                None,
            )
            .unwrap();
            super::editing::write_source_text_update(&source_path, &update.unwrap()).unwrap();
            let bytes = fs::read(&source_path).unwrap();
            let updated_source = decode_text_bytes(&bytes, Some(encoding)).text;
            let updated_raw = updated_source
                .strip_prefix(prefix)
                .unwrap()
                .strip_suffix(suffix)
                .unwrap();
            let document = parse_text_import_document(updated_raw, "Chapter", None);
            let regenerated = text_section_xhtml(&document.sections[0]);
            let original = parse_text_import_document(raw, "Chapter", None);
            let edited = super::editing::replace_generated_txt_paragraph_xhtml(
                &text_section_xhtml(&original.sections[0]),
                &target,
                old,
                new,
                0,
            )
            .unwrap()
            .unwrap();
            let epub_edited =
                replace_xhtml_text_node(&format!("<html><body><p>{raw}</p></body></html>"), &target, old, new).unwrap();
            for xhtml in [&regenerated, &edited, &epub_edited] {
                let parsed = roxmltree::Document::parse_with_options(
                    xhtml,
                    roxmltree::ParsingOptions {
                        allow_dtd: true,
                        ..Default::default()
                    },
                )
                .unwrap();
                assert_eq!(
                    parsed
                        .descendants()
                        .find(|node| node.has_tag_name("p"))
                        .unwrap()
                        .text()
                        .unwrap(),
                    "A👀Z".replacen(old, new, 1)
                );
            }
            if old == "👀" {
                assert!(edited.contains("&#128512;"));
                assert!(epub_edited.contains("&#128512;"));
            }
            if old == "A" || old == "Z" {
                assert_eq!(updated_raw, raw.replacen(old, new, 1));
                for xhtml in [&edited, &epub_edited] {
                    assert!(xhtml.contains(&format!("<p>{}</p>", raw.replacen(old, new, 1))));
                }
            }
        }
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn creates_standalone_centered_group_section_before_its_first_chapter() {
    let text = "第一卷 分组甲\n\n第一章 章节甲\n示例正文。";
    let document = parse_text_import_document(text, "测试书", None);

    assert_eq!(document.sections.len(), 2);

    let group = text_section_xhtml_for_volume(&document.sections[0], Some(1), None);
    let chapter = text_section_xhtml_for_volume(&document.sections[1], Some(1), None);
    let css = super::text_import::text_import_css();
    let nav = text_nav_xhtml(&document, None);
    let opf = text_content_opf(&document, "", None);

    assert!(document.sections[0].paragraphs.is_empty());
    assert_eq!(document.sections[1].paragraphs, vec!["示例正文。".to_string()]);
    assert!(group.contains(r#"<body class="flow-txt-volume-page v1">"#));
    assert!(chapter.contains(r#"<body class="flow-txt-chapter-page has-chapter-art v1">"#));
    assert!(group.contains(r#"href="../Styles/volumn-bg.css""#));
    assert!(!chapter.contains("volumn-bg.css"));
    assert!(opf.contains(r#"href="Styles/volumn-bg.css" media-type="text/css""#));
    assert!(group.contains(
        "  <h1 class=\"flow-txt-volume\"><span class=\"flow-txt-volume-label\">第一卷</span> <span class=\"flow-txt-volume-title\">分组甲</span></h1>\n"
    ));
    assert!(chapter.contains(
        "  <h2 class=\"flow-txt-chapter\"><span class=\"flow-txt-chapter-label\">第一章</span> <span class=\"flow-txt-chapter-title\">章节甲</span></h2>\n"
    ));
    assert!(!chapter.contains("第一卷 分组甲 第一章 章节甲"));
    assert!(css.contains("position: relative;"));
    assert!(css.contains("top: 25vh;"));
    assert!(!css.contains("padding-block-start:"));
    assert!(!css.contains("display: flex;"));
    assert!(!css.contains("width: 100%;"));
    for (selector, font_size) in [
        (".flow-txt-volume", "font-size: 1.45em;"),
        (".flow-txt-chapter", "font-size: 1.25em;"),
    ] {
        let (_, rule) = css.split_once(&format!("\n\n{selector} {{")).unwrap();
        let (declarations, _) = rule.split_once('}').unwrap();
        assert!(declarations.lines().any(|line| line.trim() == font_size));
    }
    assert!(css.contains(".flow-txt-volume-label,"));
    assert!(css.contains(".flow-txt-chapter-title {\n  display: block;"));
    assert!(nav.contains(
            r#"<li id="txt-group-0001"><a href="Text/part0001.xhtml">第一卷 分组甲</a><ol><li><a href="Text/part0002.xhtml">第一章 章节甲</a></li>"#
        ));
    assert!(opf.contains(r#"<itemref idref="part0001"/>"#));
    assert!(opf.contains(r#"<itemref idref="part0002"/>"#));
}

#[test]
fn accepts_custom_text_import_heading_rules() {
    let rules = TextImportRulesInput {
        group_patterns: vec![r"^\s*幕\s+\d+".to_string()],
        chapter_patterns: vec![r"^\s*场\s+\d+".to_string()],
        filename_patterns: Vec::new(),
    };
    let text = "幕 1\n场 1\n第一段正文。\n场 2\n第二段正文。";
    let document = parse_text_import_document(text, "测试书", Some(&rules));

    assert_eq!(document.sections.len(), 3);
    assert_eq!(document.sections[0].title, "幕 1");
    assert_eq!(document.sections[1].parent.as_deref(), Some("幕 1"));
    assert_eq!(document.sections[1].title, "场 1");
    assert_eq!(document.sections[2].title, "场 2");
}

#[test]
fn resolves_text_import_filename_templates_as_ordered_full_matches() {
    let default_metadata = text_import_filename_metadata(Path::new("《示例书》.txt"), None);
    assert_eq!(default_metadata.title, "示例书");
    assert_eq!(default_metadata.creator, "");

    let author_metadata = text_import_filename_metadata(Path::new("《示例书》 - 作者：示例作者.txt"), None);
    assert_eq!(author_metadata.title, "示例书");
    assert_eq!(author_metadata.creator, "示例作者");

    let rules = TextImportRulesInput {
        filename_patterns: vec![
            "《$title》".to_string(),
            "《$title》作者：$author".to_string(),
            "$title".to_string(),
        ],
        group_patterns: Vec::new(),
        chapter_patterns: Vec::new(),
    };
    let parsed_metadata = text_import_filename_metadata(Path::new("《示例书》作者：示例作者.txt"), Some(&rules));
    assert_eq!(parsed_metadata.title, "示例书");
    assert_eq!(parsed_metadata.creator, "示例作者");
}

#[test]
fn generated_text_nav_groups_have_stable_ids() {
    let text = "第一卷 起始\n第001章 开端\n第一段正文。";
    let document = parse_text_import_document(text, "测试书", None);
    let nav = text_nav_xhtml(&document, None);

    assert!(nav.contains(r#"<li id="txt-group-0001"><a href="Text/part0001.xhtml">第一卷 起始</a><ol>"#));
}

#[test]
fn extracts_visible_text_for_search_cache() {
    let xhtml = r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head>
  <title>不应进入搜索</title>
  <style>.hidden { display: none; }</style>
  <script>window.hidden = "不应进入搜索";</script>
</head>
<body>
  <h1>第一章</h1>
  <p>Alpha target &amp; beta platform</p>
  <p>Second <span>paragraph</span>.</p>
</body>
</html>"#;

    let text = visible_search_text_from_xhtml(xhtml);

    assert_eq!(
        text,
        "\n  \n第一章\n\n  \nAlpha target & beta platform\n\n  \nSecond paragraph.\n\n"
    );
    assert!(!text.contains("不应进入搜索"));
}

#[test]
fn persists_search_text_cache_as_zstd_payload() {
    let cache = SearchTextCache {
        version: SEARCH_TEXT_CACHE_VERSION,
        source_revision: 1,
        revision: 2,
        sections: vec![SearchTextSection {
            section_index: 0,
            href: "Text/chapter.xhtml".to_string(),
            title: Some("Chapter One".to_string()),
            nav_path: Vec::new(),
            text: "The target phrase appears once.".to_string(),
        }],
    };

    let bytes = encode_compressed_json(&cache).expect("cache should encode");
    let restored: SearchTextCache = decode_compressed_json(&bytes).expect("cache should decode");

    assert_eq!(restored, cache);
    let json = zstd::stream::decode_all(bytes.as_slice()).unwrap();
    let json: Value = serde_json::from_slice(&json).unwrap();
    assert_eq!(json["version"], SEARCH_TEXT_CACHE_VERSION);
    assert_eq!(json["revision"], 2);
    assert!(json.get("contentVersion").is_none());
}

#[test]
fn writes_image_index_cache_only_for_current_book_revision() {
    let root = temp_root("flow-reader-image-index-cache-test");
    let book = test_library_book_with_id("book", BookSourceFormat::Epub);
    let storage = test_storage_with_book(&root, book.clone());
    fs::create_dir_all(storage.book_dir(&book.id)).unwrap();

    let input = ImageIndexCache {
        version: IMAGE_INDEX_CACHE_VERSION,
        source_revision: book.source_revision,
        revision: book.revision,
        sections: vec![ImageIndexSection {
            index: 0,
            href: "Text/chapter.xhtml".to_string(),
            images: vec![ImageIndexEntry {
                src: "../Images/p001.jpg".to_string(),
                index: 0,
                hidden_by_default: false,
                reason: None,
            }],
        }],
    };

    assert!(write_image_index_cache_if_current(&storage, &book.id, &input).unwrap());
    assert_eq!(
        storage
            .image_index_cache_path(&book.id, book.source_revision, book.revision)
            .file_name()
            .unwrap(),
        "image-index.v1.s1.r1.json.zst"
    );
    let cache = read_image_index_cache(&storage, &book).unwrap();
    assert_eq!(cache.sections.len(), 1);
    assert_eq!(cache.sections[0].images[0].src, "../Images/p001.jpg");

    let stale = ImageIndexCache {
        version: IMAGE_INDEX_CACHE_VERSION,
        source_revision: book.source_revision,
        revision: book.revision + 1,
        sections: Vec::new(),
    };
    assert!(!write_image_index_cache_if_current(&storage, &book.id, &stale).unwrap());
    let cache = read_image_index_cache(&storage, &book).unwrap();
    assert_eq!(cache.sections.len(), 1);

    let _ = fs::remove_dir_all(root);
}

#[test]
fn removes_only_obsolete_schema_cache_files() {
    let root = temp_root("flow-reader-schema-cache-test");
    let book = test_library_book_with_id("book", BookSourceFormat::Epub);
    let storage = test_storage_with_book(&root, book.clone());
    let dir = storage.book_dir("book");
    fs::create_dir_all(&dir).unwrap();
    let obsolete = ["image-index.v0.s1.r1.json.zst", "image-index.v0.s2.r3.json.zst"];
    let preserved = [
        "search-text.v1.s1.r1.json.zst",
        "image-index.v999.s1.r1.json.zst",
        "reading-metrics.v0.s1.json.zst",
        "image-index.v0.notes.json.zst",
        "state.json",
        "book.epub",
    ];
    for name in obsolete.iter().chain(&preserved) {
        fs::write(dir.join(name), b"payload").unwrap();
    }
    fs::create_dir(dir.join("image-index.v0.s3.r3.json.zst")).unwrap();
    let mut cache = ImageIndexCache {
        version: IMAGE_INDEX_CACHE_VERSION,
        source_revision: book.source_revision,
        revision: book.revision + 1,
        sections: Vec::new(),
    };
    assert!(!write_image_index_cache_if_current(&storage, &book.id, &cache).unwrap());
    for name in obsolete {
        assert!(dir.join(name).exists());
    }
    cache.revision = book.revision;
    assert!(write_image_index_cache_if_current(&storage, &book.id, &cache).unwrap());
    assert!(read_image_index_cache(&storage, &book).is_ok());
    for name in obsolete {
        assert!(!dir.join(name).exists(), "obsolete cache retained: {name}");
    }
    for name in preserved {
        assert_eq!(fs::read(dir.join(name)).unwrap(), b"payload", "{name}");
    }
    assert!(dir.join("image-index.v0.s3.r3.json.zst").is_dir());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn edited_book_preserves_revision_independent_reading_metrics_cache() {
    let root = temp_root("flow-reader-previous-cache-version-test");
    let mut previous = test_library_book(BookSourceFormat::Epub);
    previous.source_revision = 3;
    previous.revision = 2;
    let storage = test_storage_with_book(&root, previous.clone());
    fs::create_dir_all(storage.book_dir("book")).unwrap();
    let cache_paths = [
        storage.search_text_cache_path("book", previous.source_revision, previous.revision),
        storage.image_index_cache_path("book", previous.source_revision, previous.revision),
        storage.reading_metrics_cache_path("book", previous.source_revision),
    ];
    assert_eq!(cache_paths[2].file_name().unwrap(), "reading-metrics.v1.s3.json.zst");
    for path in &cache_paths {
        fs::write(path, b"stale").unwrap();
    }

    let mut edited = previous.clone();
    mark_book_content_updated_fields(&mut edited, 10).unwrap();
    storage
        .update_derived_caches_after_edit(
            &previous,
            &edited,
            "OEBPS/chapter.xhtml",
            "<html><body>edited</body></html>",
        )
        .unwrap();

    assert!(!cache_paths[0].exists());
    assert!(!cache_paths[1].exists());
    assert!(cache_paths[2].exists());
    let _ = fs::remove_dir_all(root);
}

#[test]
fn searches_in_cached_section_text_with_occurrences() {
    let cache = SearchTextCache {
        version: SEARCH_TEXT_CACHE_VERSION,
        source_revision: 1,
        revision: 1,
        sections: vec![
            SearchTextSection {
                section_index: 0,
                href: "Text/one.xhtml".to_string(),
                title: Some("Chapter One".to_string()),
                nav_path: Vec::new(),
                text: "This section has no match.".to_string(),
            },
            SearchTextSection {
                section_index: 1,
                href: "Text/two.xhtml".to_string(),
                title: Some("Chapter Two".to_string()),
                nav_path: Vec::new(),
                text: "The target phrase appears here. Later the target phrase appears again.".to_string(),
            },
        ],
    };

    let results = search_text_in_cache(&cache, "target phrase", Some(20));

    assert_eq!(results.len(), 1);
    assert_eq!(results[0].id, "Text/two.xhtml");
    assert_eq!(results[0].excerpt, "Chapter Two");
    assert_eq!(results[0].offsets.len(), 2);
    assert_eq!(results[0].section_index, 1);
    assert_eq!(results[0].offsets, vec![4, 42]);
    assert!(super::search::search_text_excerpt(&cache.sections[1].text, 4, 13).contains("target phrase appears"));
}

#[test]
fn search_results_serialize_section_context_once_per_group() {
    let cache = SearchTextCache {
        version: SEARCH_TEXT_CACHE_VERSION,
        source_revision: 1,
        revision: 1,
        sections: vec![SearchTextSection {
            section_index: 7,
            href: "Text/chapter.xhtml".to_string(),
            title: Some("Chapter".to_string()),
            nav_path: Vec::new(),
            text: "target phrase".to_string(),
        }],
    };

    let value = serde_json::to_value(search_text_in_cache(&cache, "target", None)).unwrap();
    let group = &value[0];
    let hit = &group["offsets"][0];

    assert_eq!(group["sectionIndex"], 7);
    assert_eq!(hit, 0);
    assert!(group.get("subitems").is_none());
}

#[test]
fn search_offsets_reference_original_text_when_lowercase_expands() {
    let cache = SearchTextCache {
        version: SEARCH_TEXT_CACHE_VERSION,
        source_revision: 1,
        revision: 1,
        sections: vec![SearchTextSection {
            section_index: 0,
            href: "Text/chapter.xhtml".to_string(),
            title: Some("Chapter".to_string()),
            nav_path: Vec::new(),
            text: "İx target phrase".to_string(),
        }],
    };

    let results = search_text_in_cache(&cache, "TARGET", None);

    assert_eq!(results[0].offsets, vec![4]);
    assert!(super::search::search_text_excerpt(&cache.sections[0].text, 4, 6).contains("target phrase"));
}

#[test]
fn searches_cached_text_without_default_result_limit() {
    let sections = (0..1001)
        .map(|index| SearchTextSection {
            section_index: index,
            href: format!("Text/{index:04}.xhtml"),
            title: Some(format!("Chapter {index}")),
            nav_path: Vec::new(),
            text: "target phrase".to_string(),
        })
        .collect();
    let cache = SearchTextCache {
        version: SEARCH_TEXT_CACHE_VERSION,
        source_revision: 1,
        revision: 1,
        sections,
    };

    let results = search_text_in_cache(&cache, "target phrase", None);
    let result_count = results.iter().map(|result| result.offsets.len()).sum::<usize>();

    assert_eq!(result_count, 1001);
}

#[test]
fn search_excerpt_stays_within_matching_paragraph() {
    let cache = SearchTextCache {
        version: SEARCH_TEXT_CACHE_VERSION,
        source_revision: 1,
        revision: 1,
        sections: vec![SearchTextSection {
            section_index: 0,
            href: "Text/chapter.xhtml".to_string(),
            title: Some("Chapter".to_string()),
            nav_path: Vec::new(),
            text: [
                "First paragraph should not be included.",
                "Second paragraph has the target phrase and only this paragraph should be shown.",
                "Third paragraph should not be included.",
            ]
            .join("\n"),
        }],
    };

    let results = search_text_in_cache(&cache, "target phrase", Some(20));
    let excerpt = super::search::search_text_excerpt(&cache.sections[0].text, results[0].offsets[0], 13);

    assert!(excerpt.contains("Second paragraph has the target phrase"));
    assert!(!excerpt.contains("First paragraph"));
    assert!(!excerpt.contains("Third paragraph"));
}

#[test]
fn search_excerpt_trims_long_matching_paragraph_only() {
    let cache = SearchTextCache {
        version: SEARCH_TEXT_CACHE_VERSION,
        source_revision: 1,
        revision: 1,
        sections: vec![SearchTextSection {
            section_index: 0,
            href: "Text/chapter.xhtml".to_string(),
            title: Some("Chapter".to_string()),
            nav_path: Vec::new(),
            text: [
                "Previous paragraph should not leak into the excerpt.",
                &format!("{} target phrase {}", "before ".repeat(40), "after ".repeat(40)),
                "Next paragraph should not leak into the excerpt.",
            ]
            .join("\n"),
        }],
    };

    let results = search_text_in_cache(&cache, "target phrase", Some(20));
    let excerpt = super::search::search_text_excerpt(&cache.sections[0].text, results[0].offsets[0], 13);

    assert!(excerpt.starts_with('…'));
    assert!(excerpt.ends_with('…'));
    assert!(excerpt.contains("target phrase"));
    assert!(!excerpt.contains("Previous paragraph"));
    assert!(!excerpt.contains("Next paragraph"));
}

#[test]
fn uses_cached_nav_path_for_search_result_group() {
    let cache = SearchTextCache {
        version: SEARCH_TEXT_CACHE_VERSION,
        source_revision: 1,
        revision: 1,
        sections: vec![SearchTextSection {
            section_index: 0,
            href: "Text/chapter0002.xhtml".to_string(),
            title: Some("Chapter Two".to_string()),
            nav_path: vec!["Part One".to_string()],
            text: "The target phrase appears here.".to_string(),
        }],
    };

    let results = search_text_in_cache(&cache, "target phrase", Some(20));

    assert_eq!(results.len(), 1);
    assert_eq!(results[0].excerpt, "Chapter Two");
    assert_eq!(results[0].description.as_deref(), Some("Part One"));
}

#[test]
fn reads_search_text_sections_from_unpacked_spine_order() {
    let root = temp_root("flow-reader-search-cache-test");
    let meta_inf = root.join("META-INF");
    let oebps = root.join("OEBPS");
    let text_dir = oebps.join("Text");
    fs::create_dir_all(&meta_inf).unwrap();
    fs::create_dir_all(&text_dir).unwrap();

    fs::write(
        meta_inf.join("container.xml"),
        r#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#,
    )
    .unwrap();
    fs::write(
        oebps.join("content.opf"),
        r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <manifest>
    <item id="two" href="Text/two.xhtml" media-type="application/xhtml+xml"/>
    <item id="one" href="Text/one.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="one"/>
    <itemref idref="two"/>
  </spine>
</package>"#,
    )
    .unwrap();
    fs::write(
        text_dir.join("one.xhtml"),
        r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Chapter One</h1><p>The target phrase appears.</p></body></html>"#,
    )
    .unwrap();
    fs::write(
        text_dir.join("two.xhtml"),
        r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Chapter Two</h1><p>Another paragraph.</p></body></html>"#,
    )
    .unwrap();

    let sections = read_search_text_sections_from_unpacked(&root).unwrap();

    assert_eq!(sections.len(), 2);
    assert_eq!(sections[0].section_index, 0);
    assert_eq!(sections[0].href, "Text/one.xhtml");
    assert_eq!(sections[0].title.as_deref(), Some("Chapter One"));
    assert_eq!(sections[0].text, "Chapter One\nThe target phrase appears.\n");
    assert_eq!(sections[1].section_index, 1);
    assert_eq!(sections[1].href, "Text/two.xhtml");

    fs::remove_dir_all(root).unwrap();
}

#[test]
fn reads_epub3_nav_titles_and_parent_paths_for_search_sections() {
    let root = temp_root("flow-reader-search-nav-test");
    let meta_inf = root.join("META-INF");
    let oebps = root.join("OEBPS");
    let text_dir = oebps.join("Text");
    let nav_dir = oebps.join("nav");
    fs::create_dir_all(&meta_inf).unwrap();
    fs::create_dir_all(&text_dir).unwrap();
    fs::create_dir_all(&nav_dir).unwrap();

    fs::write(
        meta_inf.join("container.xml"),
        r#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#,
    )
    .unwrap();
    fs::write(
        oebps.join("content.opf"),
        r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <manifest>
    <item id="nav" href="nav/nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="chapter" href="Text/chapter0002.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="chapter"/>
  </spine>
</package>"#,
    )
    .unwrap();
    fs::write(
        nav_dir.join("nav.xhtml"),
        r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav epub:type="toc">
    <ol>
      <li><span>Part One</span>
        <ol>
          <li><a href="../Text/chapter0002.xhtml">Chapter Two</a></li>
        </ol>
      </li>
    </ol>
  </nav>
</body>
</html>"#,
    )
    .unwrap();
    fs::write(
            text_dir.join("chapter0002.xhtml"),
            r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Inline Heading</h1><p>The target phrase appears.</p></body></html>"#,
        )
        .unwrap();

    let sections = read_search_text_sections_from_unpacked(&root).unwrap();

    assert_eq!(sections.len(), 1);
    assert_eq!(sections[0].href, "Text/chapter0002.xhtml");
    assert_eq!(sections[0].title.as_deref(), Some("Chapter Two"));
    assert_eq!(sections[0].nav_path, vec!["Part One"]);

    fs::remove_dir_all(root).unwrap();
}

#[test]
fn reads_ncx_titles_for_search_sections() {
    let root = temp_root("flow-reader-search-ncx-test");
    let meta_inf = root.join("META-INF");
    let oebps = root.join("OEBPS");
    let text_dir = oebps.join("Text");
    fs::create_dir_all(&meta_inf).unwrap();
    fs::create_dir_all(&text_dir).unwrap();

    fs::write(
        meta_inf.join("container.xml"),
        r#"<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#,
    )
    .unwrap();
    fs::write(
        oebps.join("content.opf"),
        r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="chapter" href="Text/chapter318.html" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="chapter"/>
  </spine>
</package>"#,
    )
    .unwrap();
    fs::write(
        oebps.join("toc.ncx"),
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE ncx PUBLIC "-//NISO//DTD ncx 2005-1//EN"
   "http://www.daisy.org/z3986/2005/ncx-2005-1.dtd">
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/">
  <navMap>
    <navPoint id="navPoint-1" playOrder="1">
      <navLabel><text>Chapter Three Hundred Eighteen</text></navLabel>
      <content src="Text/chapter318.html"/>
    </navPoint>
  </navMap>
</ncx>"#,
    )
    .unwrap();
    fs::write(
            text_dir.join("chapter318.html"),
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN"
  "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">
<html xmlns="http://www.w3.org/1999/xhtml"><body><h2>Inline Heading</h2><p>The target phrase appears.</p></body></html>"#,
        )
        .unwrap();

    let sections = read_search_text_sections_from_unpacked(&root).unwrap();

    assert_eq!(sections.len(), 1);
    assert_eq!(sections[0].href, "Text/chapter318.html");
    assert_eq!(sections[0].title.as_deref(), Some("Chapter Three Hundred Eighteen"));

    fs::remove_dir_all(root).unwrap();
}

#[test]
fn editing_trailing_body_text_preserves_identical_earlier_text() {
    let xml = "<html><body><p>repeat</p>repeat</body></html>";
    let target = BookTextReplaceTarget {
        heading_part_index: None,
        section_href: "part.xht".into(),
        text_node_index: 1,
        text_node_text: "repeat".into(),
        start_offset: 0,
        end_offset: 6,
        paragraph_index: None,
    };
    assert_eq!(
        replace_xhtml_text_node(xml, &target, "repeat", "changed").unwrap(),
        "<html><body><p>repeat</p>changed</body></html>"
    );
}

#[test]
fn edits_on_malformed_utf8_preserve_unselected_bytes() {
    let root = temp_root("txt-invalid-utf8");
    fs::create_dir_all(&root).unwrap();
    let source = root.join("source.txt");
    let text = "A�BCDE";
    let document = parse_text_import_document(text, "Book", None);
    fs::write(root.join("part0001.xhtml"), text_section_xhtml(&document.sections[0])).unwrap();
    for (start, old, new, expected) in [(1, "�", "", &b" ABCDE\n"[..]), (2, "B", "X", &b" A\xffXCDE\n"[..])] {
        fs::write(&source, b" A\xffBCDE\n").unwrap();
        let update = super::editing::generated_txt_source_update_streaming(
            &source,
            &json!({"sourceEncodingId":"utf-8"}),
            &root,
            &BookTextReplaceTarget {
                heading_part_index: None,
                section_href: "Text/part0001.xhtml".into(),
                text_node_index: 0,
                text_node_text: text.into(),
                start_offset: start,
                end_offset: start + 1,
                paragraph_index: Some(0),
            },
            old,
            new,
            None,
        )
        .unwrap();
        super::editing::write_source_text_update(&source, &update.unwrap()).unwrap();
        assert_eq!(fs::read(&source).unwrap(), expected);
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn editing_untitled_txt_does_not_treat_the_book_name_as_a_heading() {
    let root = temp_root("untitled-edit");
    let dir = root.join("Text");
    fs::create_dir_all(&dir).unwrap();
    let source = root.join("source.txt");
    for (text, section, old, expected) in [
        ("repeat\nNotebook\nrepeat\n", 1, "repeat", "changed\nNotebook\nrepeat\n"),
        ("Notebook page", 1, "Notebook page", "changed"),
        ("page\npage\nbody", 1, "page", "changed\npage\nbody"),
        ("Intro\n\nChapter 1\nbody", 2, "body", "Intro\n\nChapter 1\nchanged"),
    ] {
        let document = parse_text_import_document(text, "Notebook", None);
        fs::write(&source, text).unwrap();
        for (index, part) in document.sections.iter().enumerate() {
            fs::write(
                dir.join(format!("part{:04}.xhtml", index + 1)),
                text_section_xhtml(part),
            )
            .unwrap();
        }
        let target = BookTextReplaceTarget {
            heading_part_index: None,
            section_href: format!("Text/part{section:04}.xhtml"),
            text_node_index: 0,
            text_node_text: old.into(),
            start_offset: 0,
            end_offset: old.encode_utf16().count(),
            paragraph_index: Some(0),
        };
        let update = super::editing::generated_txt_source_update_streaming(
            &source,
            &json!({"sourceEncodingId":"utf-8"}),
            &dir,
            &target,
            old,
            "changed",
            None,
        )
        .unwrap();
        super::editing::write_source_text_update(&source, &update.unwrap()).unwrap();
        assert_eq!(fs::read_to_string(&source).unwrap(), expected);
    }
    fs::remove_dir_all(root).unwrap();
}

fn imported_txt_for_edit(root: &Path, text: &str) -> AppStorage {
    let mut book = test_library_book(BookSourceFormat::Txt);
    book.metadata = json!({"title":"Notes", "sourceEncodingId":"utf-8"});
    let storage = test_storage_with_book(root, book.clone());
    let dir = storage.book_dir("book");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join(SOURCE_TEXT_FILE), text).unwrap();
    super::text_import::materialize_library_text_publication(&storage, &book).unwrap();
    storage
}

#[test]
fn txt_edits_preserve_source_offsets_across_xml_invalid_characters() {
    let root = temp_root("txt-xml-characters");
    let text = "第一章 开始\nleft\x0cright\n第二章 继续\n\x01\nA\x01B\x0bC\n";
    let storage = imported_txt_for_edit(&root, text);
    let dir = storage.book_dir("book");
    let sections = dir.join(UNPACKED_DIR).join("OEBPS/Text");
    let first = fs::read_to_string(sections.join("part0001.xhtml")).unwrap();
    assert!(first.contains("<p>leftright</p>"));
    let second = fs::read_to_string(sections.join("part0002.xhtml")).unwrap();
    assert!(second.contains("<p>ABC</p>"));
    assert_eq!(second.matches("<p>").count(), 1);
    let target = BookTextReplaceTarget {
        heading_part_index: None,
        section_href: "Text/part0002.xhtml".into(),
        text_node_index: 0,
        paragraph_index: Some(0),
        text_node_text: "ABC".into(),
        start_offset: 1,
        end_offset: 2,
    };
    replace_book_text_impl(&storage, "book".into(), target, "B".into(), "changed".into()).unwrap();
    let source = dir.join(SOURCE_TEXT_FILE);
    assert_eq!(fs::read_to_string(source).unwrap(), text.replace('B', "changed"));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn renaming_an_automatic_title_keeps_txt_body_edits_aligned() {
    let root = temp_root("txt-auto-title");
    let text = "first\r\nsecond\r\n";
    let storage = imported_txt_for_edit(&root, text);
    let dir = storage.book_dir("book");
    let package = dir.join(UNPACKED_DIR).join("OEBPS");
    let source = dir.join(SOURCE_TEXT_FILE);
    let section = package.join("Text/part0001.xhtml");
    let nav = package.join("nav.xhtml");

    let edit = |paragraph_index, old: &str, new: &str| {
        let target = BookTextReplaceTarget {
            heading_part_index: None,
            section_href: "Text/part0001.xhtml".into(),
            text_node_index: 0,
            paragraph_index,
            text_node_text: old.into(),
            start_offset: 0,
            end_offset: old.encode_utf16().count(),
        };
        replace_book_text_impl(&storage, "book".into(), target, old.into(), new.into()).unwrap();
    };
    edit(None, "Notes", "Journal");
    assert_eq!(fs::read_to_string(&source).unwrap(), text);
    assert!(fs::read_to_string(section).unwrap().contains("<title>Journal</title>"));
    assert!(fs::read_to_string(nav).unwrap().contains(">Journal</a>"));
    edit(Some(1), "second", "last");
    assert_eq!(fs::read_to_string(source).unwrap(), "first\r\nlast\r\n");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn txt_body_remains_editable_after_clearing_a_heading() {
    let root = temp_root("txt-empty-heading");
    let storage = imported_txt_for_edit(&root, "第一章\n正文\n");
    for (index, node, old, new) in [
        (None, "\n    第一章\n  ", "第一章", ""),
        (Some(0), "正文", "正文", "修改"),
    ] {
        let start = node.find(old).unwrap();
        let start_offset = node[..start].encode_utf16().count();
        let target = BookTextReplaceTarget {
            heading_part_index: None,
            section_href: "Text/part0001.xhtml".into(),
            text_node_index: 0,
            paragraph_index: index,
            text_node_text: node.into(),
            start_offset,
            end_offset: start_offset + old.encode_utf16().count(),
        };
        replace_book_text_impl(&storage, "book".into(), target, old.into(), new.into()).unwrap();
    }
    assert_eq!(
        fs::read_to_string(storage.book_dir("book").join(SOURCE_TEXT_FILE)).unwrap(),
        "\n修改\n"
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn txt_edits_only_the_selected_part_of_identical_heading_text() {
    for (index, expected) in [(0, "第二章  第一章"), (1, "第一章  第二章")] {
        let root = temp_root("txt-identical-heading");
        let storage = imported_txt_for_edit(&root, "第一章  第一章\n正文。\n");
        let dir = storage.book_dir("book");
        let package = dir.join(UNPACKED_DIR).join("OEBPS");
        let target = BookTextReplaceTarget {
            section_href: "Text/part0001.xhtml".into(),
            text_node_index: 99,
            heading_part_index: Some(index),
            text_node_text: "第一章".into(),
            start_offset: 1,
            end_offset: 2,
            paragraph_index: None,
        };
        replace_book_text_impl(&storage, "book".into(), target, "一".into(), "二".into()).unwrap();
        assert_eq!(
            fs::read_to_string(dir.join(SOURCE_TEXT_FILE)).unwrap(),
            format!("{expected}\n正文。\n")
        );
        let section = fs::read_to_string(package.join("Text/part0001.xhtml")).unwrap();
        assert!(section.contains(&format!("<title>{expected}</title>")));
        let (label, title) = expected.split_once("  ").unwrap();
        assert!(section.contains(&format!(
            ">{label}</span>  <span class=\"flow-txt-chapter-title\">{title}</span>"
        )));
        assert!(
            fs::read_to_string(package.join("nav.xhtml"))
                .unwrap()
                .contains(&format!(">{expected}</a>"))
        );
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn txt_edits_keep_multiline_paragraphs_aligned_with_repeated_text() {
    let root = temp_root("multiline-txt-edit");
    let storage = imported_txt_for_edit(&root, "first\r\nrepeat\r\nrepeat\r\n");
    let dir = storage.book_dir("book");
    let source = dir.join(SOURCE_TEXT_FILE);
    let section = dir.join(UNPACKED_DIR).join("OEBPS/Text/part0001.xhtml");

    for (index, node, old, new) in [
        (0, "first", "first", "first\n\n😀repeat"),
        (0, "first\n\n😀repeat", "repeat", "second"),
        (2, "repeat", "repeat", "last"),
    ] {
        let target = BookTextReplaceTarget {
            heading_part_index: None,
            section_href: "Text/part0001.xhtml".into(),
            text_node_index: index,
            paragraph_index: Some(index),
            text_node_text: node.into(),
            start_offset: node.encode_utf16().count() - old.encode_utf16().count(),
            end_offset: node.encode_utf16().count(),
        };
        replace_book_text_impl(&storage, "book".into(), target, old.into(), new.into()).unwrap();
    }
    assert_eq!(
        fs::read_to_string(source).unwrap(),
        "first\n\n😀second\r\nrepeat\r\nlast\r\n"
    );
    let xml = fs::read_to_string(section).unwrap();
    let doc = roxmltree::Document::parse_with_options(
        &xml,
        roxmltree::ParsingOptions {
            allow_dtd: true,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        doc.descendants().find(|n| n.has_tag_name("p")).unwrap().text(),
        Some("first\n\n😀second")
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn txt_edit_distinguishes_a_source_heading_from_a_missing_body_line() {
    let root = temp_root("txt-stale-title");
    fs::create_dir_all(&root).unwrap();
    let source = root.join("source.txt");
    // The reference renders as C without triggering another chapter during import.
    let original = "Chapter 1\n&#67;hapter 1\nbody";
    let document = parse_text_import_document(original, "Notes", None);
    fs::write(root.join("part0001.xhtml"), text_section_xhtml(&document.sections[0])).unwrap();
    let target = BookTextReplaceTarget {
        heading_part_index: None,
        section_href: "Text/part0001.xhtml".into(),
        text_node_index: 0,
        text_node_text: "Chapter 1".into(),
        start_offset: 0,
        end_offset: 9,
        paragraph_index: Some(0),
    };
    for text in ["Chapter 1\nother", original, "Chapter 1", "Chapter 1\nbody"] {
        fs::write(&source, text).unwrap();
        let result = super::editing::generated_txt_source_update_streaming(
            &source,
            &json!({"sourceEncodingId":"utf-8"}),
            &root,
            &target,
            "Chapter 1",
            "changed",
            None,
        );
        if text == original {
            super::editing::write_source_text_update(&source, &result.unwrap().unwrap()).unwrap();
            assert_eq!(fs::read_to_string(&source).unwrap(), "Chapter 1\nchanged\nbody");
        } else {
            assert_eq!(result.err().as_deref(), Some("TEXT_REPLACE_NODE_STALE"));
            assert_eq!(fs::read_to_string(&source).unwrap(), text);
        }
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn txt_edit_after_clearing_or_padding_a_paragraph_preserves_dom_indexes() {
    let root = temp_root("txt-empty-paragraph");
    fs::create_dir_all(&root).unwrap();
    let source = root.join("source.txt");
    let mut document = parse_text_import_document("old\nrepeat\nrepeat\n", "Notes", None);
    let target = BookTextReplaceTarget {
        heading_part_index: None,
        section_href: "Text/part0001.xhtml".into(),
        text_node_index: 0,
        text_node_text: "repeat".into(),
        start_offset: 0,
        end_offset: 6,
        paragraph_index: Some(2),
    };
    for (first, second) in [
        ("", "repeat"),
        (" old", "repeat"),
        ("old", "repeat "),
        (" &#32;old ", "repeat"),
    ] {
        fs::write(&source, format!("{first}\n{second}\nrepeat\n")).unwrap();
        document.sections[0].paragraphs[0] = first;
        document.sections[0].paragraphs[1] = second;
        fs::write(root.join("part0001.xhtml"), text_section_xhtml(&document.sections[0])).unwrap();
        let update = super::editing::generated_txt_source_update_streaming(
            &source,
            &json!({"sourceEncodingId":"utf-8"}),
            &root,
            &target,
            "repeat",
            "last",
            None,
        )
        .unwrap();
        super::editing::write_source_text_update(&source, &update.unwrap()).unwrap();
        assert_eq!(
            fs::read_to_string(&source).unwrap(),
            format!("{first}\n{second}\nlast\n")
        );
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn txt_edit_after_empty_split_chapter_targets_the_next_first_line() {
    let root = temp_root("txt-empty-split");
    fs::create_dir_all(&root).unwrap();
    let source = root.join("source.txt");
    let original = format!("{}\nrepeat\nrepeat\n", "x".repeat(40_001));
    let mut document = parse_text_import_document(&original, "Notes", None);
    document.sections[0].paragraphs[0] = "";
    for (index, section) in document.sections.iter().enumerate() {
        fs::write(
            root.join(format!("part{:04}.xhtml", index + 1)),
            text_section_xhtml(section),
        )
        .unwrap();
    }
    fs::write(&source, "\nrepeat\nrepeat\n").unwrap();
    let target = BookTextReplaceTarget {
        heading_part_index: None,
        section_href: "Text/part0002.xhtml".into(),
        text_node_index: 0,
        text_node_text: "repeat".into(),
        start_offset: 0,
        end_offset: 6,
        paragraph_index: Some(0),
    };
    let edit = || {
        super::editing::generated_txt_source_update_streaming(
            &source,
            &json!({"sourceEncodingId":"utf-8"}),
            &root,
            &target,
            "repeat",
            "changed",
            None,
        )
    };
    let update = edit().unwrap();
    super::editing::write_source_text_update(&source, &update.unwrap()).unwrap();
    assert_eq!(fs::read_to_string(&source).unwrap(), "\nchanged\nrepeat\n");

    // A generated title identical to both following lines cannot establish which line is first.
    fs::write(&source, "\nrepeat\nrepeat\n").unwrap();
    document.sections[0].title = "repeat".into();
    fs::write(root.join("part0001.xhtml"), text_section_xhtml(&document.sections[0])).unwrap();
    assert!(edit().is_err());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn replaces_selected_xhtml_text_node_by_dom_index() {
    let xhtml = "<?xml version=\"1.0\" encoding=\"UTF-8\"?><html xmlns=\"http://www.w3.org/1999/xhtml\"><body><p>alpha</p><p>\r\nbeta target gamma\r\n</p></body></html>";
    let target = BookTextReplaceTarget {
        heading_part_index: None,
        section_href: "Text/chapter.xhtml".to_string(),
        text_node_index: 1,
        text_node_text: "\nbeta target gamma\n".to_string(),
        start_offset: 6,
        end_offset: 12,
        paragraph_index: None,
    };

    let updated = replace_xhtml_text_node(xhtml, &target, "target", "fixed").expect("replace succeeds");

    assert!(updated.contains("<p>alpha</p>"));
    assert!(updated.contains("<p>\r\nbeta fixed gamma\r\n</p>"));
}

#[test]
fn edits_and_searches_resolve_parent_paths_from_the_package() {
    let root = temp_root("opf-parent");
    let storage = test_storage_with_book(&root, test_library_book(BookSourceFormat::Epub));
    let unpacked = storage.book_dir("book").join(UNPACKED_DIR);
    fs::create_dir_all(unpacked.join("META-INF")).unwrap();
    fs::create_dir_all(unpacked.join("OPS")).unwrap();
    fs::write(
        unpacked.join("META-INF/container.xml"),
        r#"<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>"#,
    )
    .unwrap();
    fs::write(
        unpacked.join("OPS/book.opf"),
        r#"<package><manifest><item id="a" href="../a.xhtml" media-type="application/xhtml+xml"/></manifest>
        <spine><itemref idref="a"/></spine></package>"#,
    )
    .unwrap();
    let text = "<html><body><p>old</p></body></html>";
    fs::write(unpacked.join("a.xhtml"), text).unwrap();
    fs::write(unpacked.join("OPS/a.xhtml"), text).unwrap();
    replace_book_text_impl(
        &storage,
        "book".into(),
        BookTextReplaceTarget {
            heading_part_index: None,
            section_href: "../a.xhtml".into(),
            text_node_index: 0,
            text_node_text: "old".into(),
            start_offset: 0,
            end_offset: 3,
            paragraph_index: None,
        },
        "old".into(),
        "new".into(),
    )
    .unwrap();
    assert_eq!(fs::read_to_string(unpacked.join("OPS/a.xhtml")).unwrap(), text);
    let sections = read_search_text_sections_from_unpacked(&unpacked).unwrap();
    assert_eq!(sections[0].text.trim(), "new");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn epub_replacement_updates_unique_xhtml_heading_without_updating_navigation() {
    let root = temp_root("flow-reader-epub-heading-replace-test");
    let storage = test_storage_with_book(&root, test_library_book(BookSourceFormat::Epub));
    let book_dir = storage.book_dir("book");
    let unpacked = book_dir.join(UNPACKED_DIR);
    let oebps = unpacked.join("OEBPS");
    let text_dir = oebps.join("Text");
    fs::create_dir_all(&text_dir).unwrap();
    fs::create_dir_all(unpacked.join("META-INF")).unwrap();
    fs::write(
        unpacked.join("META-INF").join("container.xml"),
        r#"<?xml version="1.0" encoding="UTF-8"?><container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>"#,
    )
    .unwrap();
    fs::write(oebps.join("content.opf"), "<package/>").unwrap();
    let original_nav = r#"<?xml version="1.0" encoding="UTF-8"?><html><body><nav><ol><li><a href="Text/volume.xhtml">Volume One</a></li></ol></nav></body></html>"#;
    fs::write(oebps.join("nav.xhtml"), original_nav).unwrap();
    fs::write(
        text_dir.join("volume.xhtml"),
        r#"<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Volume One</h1><p>Body text.</p></body></html>"#,
    )
    .unwrap();

    replace_book_text_impl(
        &storage,
        "book".to_string(),
        BookTextReplaceTarget {
            heading_part_index: None,
            section_href: "Text/volume.xhtml".to_string(),
            text_node_index: 99,
            text_node_text: "Volume One".to_string(),
            start_offset: 7,
            end_offset: 10,
            paragraph_index: None,
        },
        "One".to_string(),
        "Two".to_string(),
    )
    .expect("unique EPUB heading replacement succeeds when the rendered text node index differs");

    assert!(
        fs::read_to_string(text_dir.join("volume.xhtml"))
            .unwrap()
            .contains("<h1>Volume Two</h1>")
    );
    assert_eq!(fs::read_to_string(oebps.join("nav.xhtml")).unwrap(), original_nav);

    fs::remove_dir_all(root).unwrap();
}

#[test]
fn escapes_replacement_when_rewriting_xhtml_text_node() {
    let xhtml = r#"<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>A &amp; B target</p></body></html>"#;
    let target = BookTextReplaceTarget {
        heading_part_index: None,
        section_href: "Text/chapter.xhtml".to_string(),
        text_node_index: 0,
        text_node_text: "A & B target".to_string(),
        start_offset: 6,
        end_offset: 12,
        paragraph_index: None,
    };

    let updated = replace_xhtml_text_node(xhtml, &target, "target", "C < D & E").expect("replace succeeds");

    assert!(updated.contains("<p>A &amp; B C &lt; D &amp; E</p>"));
}

#[test]
fn txt_xhtml_replacement_does_not_fall_back_to_rendered_text_node_index() {
    let xhtml = r#"<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><h2 class="flow-txt-chapter">第001章 测试</h2><div class="flow-txt-body" data-flow-body-text="true"><p>重复错字。</p><p>重复错字。</p></div></body></html>"#;
    let target = BookTextReplaceTarget {
        heading_part_index: None,
        section_href: "Text/part0001.xhtml".to_string(),
        text_node_index: 2,
        text_node_text: "重复错字。".to_string(),
        start_offset: 2,
        end_offset: 4,
        paragraph_index: None,
    };

    let result = replace_xhtml_text(xhtml, BookSourceFormat::Txt, &target, "错字", "正字");

    assert!(matches!(
        result,
        Err(error) if error == "TEXT_REPLACE_NODE_STALE"
    ));
}

#[test]
fn txt_replacement_uses_paragraph_index_when_rendered_text_node_index_is_stale() {
    let root = temp_root("flow-reader-txt-paragraph-replace-test");
    let storage = imported_txt_for_edit(&root, "第001章 测试\n第一段原文。\n第二段错字。\n");
    let book_dir = storage.book_dir("book");
    let text_dir = book_dir.join(UNPACKED_DIR).join("OEBPS/Text");

    let target = BookTextReplaceTarget {
        heading_part_index: None,
        section_href: "Text/part0001.xhtml".to_string(),
        text_node_index: 99,
        text_node_text: "第二段错字。".to_string(),
        start_offset: 3,
        end_offset: 5,
        paragraph_index: Some(1),
    };

    let result = replace_book_text_impl(
        &storage,
        "book".to_string(),
        target,
        "错字".to_string(),
        "正字".to_string(),
    )
    .expect("paragraph replacement succeeds without rendered node index");

    assert!(result.changed);
    assert!(
        fs::read_to_string(text_dir.join("part0001.xhtml"))
            .unwrap()
            .contains("<p>第二段正字。</p>")
    );
    assert_eq!(
        fs::read_to_string(book_dir.join(SOURCE_TEXT_FILE)).unwrap(),
        "第001章 测试\n第一段原文。\n第二段正字。\n"
    );

    fs::remove_dir_all(root).unwrap();
}

#[test]
fn txt_replacement_fails_fast_without_paragraph_index() {
    let root = temp_root("flow-reader-txt-missing-paragraph-index-test");
    let storage = imported_txt_for_edit(&root, "第001章 测试\n第一段原文。\n第二段错字。\n");
    let book_dir = storage.book_dir("book");
    let text_dir = book_dir.join(UNPACKED_DIR).join("OEBPS/Text");

    let target = BookTextReplaceTarget {
        heading_part_index: None,
        section_href: "Text/part0001.xhtml".to_string(),
        text_node_index: 99,
        text_node_text: "第二段错字。".to_string(),
        start_offset: 3,
        end_offset: 5,
        paragraph_index: None,
    };

    let error = match replace_book_text_impl(
        &storage,
        "book".to_string(),
        target,
        "错字".to_string(),
        "正字".to_string(),
    ) {
        Ok(_) => panic!("paragraph replacement requires a structural paragraph index"),
        Err(error) => error,
    };

    assert_eq!(error, "TEXT_REPLACE_NODE_STALE");
    assert!(
        fs::read_to_string(text_dir.join("part0001.xhtml"))
            .unwrap()
            .contains("<p>第二段错字。</p>")
    );
    assert_eq!(
        fs::read_to_string(book_dir.join(SOURCE_TEXT_FILE)).unwrap(),
        "第001章 测试\n第一段原文。\n第二段错字。\n"
    );

    fs::remove_dir_all(root).unwrap();
}

#[test]
fn txt_replacement_locates_body_after_volume_and_chapter_headings() {
    let root = temp_root("flow-reader-txt-stream-heading-test");
    let text = "第一卷\r第001章  开始\r前文。\r第002章 目标\r目标段错字。\r";
    let storage = imported_txt_for_edit(&root, text);
    let book_dir = storage.book_dir("book");
    let text_dir = book_dir.join(UNPACKED_DIR).join("OEBPS/Text");

    let target = BookTextReplaceTarget {
        heading_part_index: None,
        section_href: "Text/part0003.xhtml".to_string(),
        text_node_index: 99,
        text_node_text: "目标段错字。".to_string(),
        start_offset: 3,
        end_offset: 5,
        paragraph_index: Some(0),
    };

    replace_book_text_impl(
        &storage,
        "book".to_string(),
        target,
        "错字".to_string(),
        "正字".to_string(),
    )
    .unwrap();

    assert_eq!(
        fs::read_to_string(book_dir.join(SOURCE_TEXT_FILE)).unwrap(),
        text.replace("错字", "正字")
    );
    assert!(
        fs::read_to_string(text_dir.join("part0003.xhtml"))
            .unwrap()
            .contains("<p>目标段正字。</p>")
    );

    fs::remove_dir_all(root).unwrap();
}

#[test]
fn editable_reference_counts_the_unpacked_book_after_source_replacement() {
    let root = temp_root("editable-reference-word-count");
    let source = root.join("book.epub");
    write_minimal_epub_file(&source, "Book", "original body");
    let storage = test_storage_with_books(&root, Vec::new());
    use_referenced_import_sources(&storage);
    storage.inner.state.lock().unwrap().settings["defaultEpubMode"] = json!("unpacked");
    let imported = import_single_epub_for_test(&storage, &source).unwrap();
    let tasks = TaskService::default();
    let book = storage.library_book(&imported.id).unwrap();
    get_book_reader_source_impl(&storage, &tasks, &book).unwrap();

    write_minimal_epub_file(&source, "Other", "replacement");
    assert_eq!(
        super::get_or_compute_book_word_count(&storage, &tasks, &book.id).unwrap(),
        2
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn first_word_count_reads_current_content_with_or_without_search_cache() {
    for use_search_cache in [false, true] {
        let root = temp_root("flow-reader-current-word-count");
        let book = test_library_book(BookSourceFormat::Epub);
        let storage = test_storage_with_book(&root, book.clone());
        let tasks = TaskService::default();
        write_minimal_epub_file(
            &storage.book_dir("book").join(BOOK_FILE),
            "Current count",
            "甲，alpha78 <span>👩</span>‍💻",
        );
        get_book_reader_source_impl(&storage, &tasks, &book).unwrap();
        replace_book_text_impl(
            &storage,
            "book".into(),
            BookTextReplaceTarget {
                heading_part_index: None,
                section_href: "chapter.xhtml".into(),
                text_node_index: 0,
                text_node_text: "甲，alpha78 ".into(),
                start_offset: 2,
                end_offset: 9,
                paragraph_index: None,
            },
            "alpha78".into(),
            "alpha 78".into(),
        )
        .unwrap();
        if use_search_cache {
            let current = storage.library_book("book").unwrap();
            load_or_build_search_text_cache(&storage, &tasks, &current).unwrap();
        }
        assert_eq!(
            super::get_or_compute_book_word_count(&storage, &tasks, "book").unwrap(),
            5
        );
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn text_edits_persist_only_the_delta_of_an_existing_word_count() {
    for (original, node_text, old_text, replacement, initial_count, expected_count) in [
        ("甲乙丙", "甲乙丙", "甲乙丙", "丁戊己", Some(100), Some(100)),
        ("甲乙丙", "甲乙丙", "甲乙丙", "丁戊", Some(100), Some(99)),
        ("甲乙丙", "甲乙丙", "甲乙丙", "丁戊己庚", Some(100), Some(101)),
        ("甲乙丙", "甲乙丙", "甲乙丙", "丁戊", None, None),
        ("abc中", "abc中", "abc", "a", Some(100), Some(100)),
        ("alpha beta", "alpha beta", " ", "", Some(100), Some(99)),
        ("alpha", "alpha", "ph", "p h", Some(100), Some(101)),
        ("甲𠀀乙", "甲𠀀乙", "𠀀", "abc def", Some(100), Some(101)),
        ("甲，乙", "甲，乙", "，", "！", Some(100), Some(100)),
        ("甲，乙", "甲，乙", "，", "", Some(100), Some(99)),
        ("alpha，beta", "alpha，beta", "，", "", Some(100), Some(98)),
        ("alpha-beta", "alpha-beta", "-", "", Some(100), Some(100)),
        ("alpha-beta", "alpha-beta", "-", " ", Some(100), Some(101)),
        ("7890", "7890", "89", "８９", Some(100), Some(100)),
        ("7890", "7890", "89", "8 9", Some(100), Some(101)),
        ("alpha<span>,</span>beta", ",", ",", " ", Some(100), Some(101)),
        ("alpha<span>，</span>beta", "，", "，", "", Some(100), Some(98)),
        (
            "甲<p>alpha</p><p>beta</p>乙",
            "alpha",
            "ph",
            "p h",
            Some(100),
            Some(101),
        ),
        ("甲&amp;乙", "甲&乙", "&", "，", Some(100), Some(101)),
        ("甲😀乙", "甲😀乙", "😀", "", Some(100), Some(99)),
        ("alpha😀beta", "alpha😀beta", "😀", "", Some(100), Some(98)),
        ("甲👍🏽乙", "甲👍🏽乙", "🏽", "🏻", Some(100), Some(100)),
        ("👨‍👩‍👧‍👦", "👨‍👩‍👧‍👦", "‍", "", Some(100), Some(101)),
        ("🇨🇳", "🇨🇳", "🇳", "", Some(100), Some(100)),
        ("甲1️⃣乙", "甲1️⃣乙", "1", "7", Some(100), Some(100)),
        ("👩<span>‍</span>💻", "‍", "‍", "", Some(100), Some(101)),
    ] {
        let root = temp_root("flow-reader-edit-word-count");
        let mut book = test_library_book(BookSourceFormat::Epub);
        book.word_count = initial_count;
        let storage = test_storage_with_book(&root, book.clone());
        let book_dir = storage.book_dir("book");
        write_minimal_epub_file(&book_dir.join(BOOK_FILE), "Word count", original);
        get_book_reader_source_impl(&storage, &TaskService::default(), &book).unwrap();
        let start = node_text.find(old_text).unwrap();
        let start_offset = node_text[..start].encode_utf16().count();
        let saved = replace_book_text_impl(
            &storage,
            "book".into(),
            BookTextReplaceTarget {
                heading_part_index: None,
                section_href: "chapter.xhtml".into(),
                text_node_index: 0,
                text_node_text: node_text.into(),
                start_offset,
                end_offset: start_offset + old_text.encode_utf16().count(),
                paragraph_index: None,
            },
            old_text.into(),
            replacement.into(),
        )
        .unwrap();
        assert!(saved.changed);
        assert_eq!(saved.book.word_count, expected_count, "{original} -> {replacement}");
        assert_eq!(
            test_storage_from_disk(&root).library_book("book").unwrap().word_count,
            expected_count,
            "persisted: {original} -> {replacement}"
        );
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn text_edit_succeeds_when_disposable_cache_refresh_fails() {
    let root = temp_root("flow-reader-edit-cache-failure");
    let book = test_library_book(BookSourceFormat::Epub);
    let storage = test_storage_with_book(&root, book.clone());
    let book_dir = storage.book_dir("book");
    write_minimal_epub_file(&book_dir.join(BOOK_FILE), "Cache failure", "original");
    let tasks = TaskService::default();
    get_book_reader_source_impl(&storage, &tasks, &book).unwrap();
    load_or_build_search_text_cache(&storage, &tasks, &book).unwrap();
    let failing_storage = storage.clone();
    thread::spawn(move || {
        let _guard = failing_storage.inner.derived_cache_states.lock().unwrap();
        panic!("simulate an unavailable derived cache");
    })
    .join()
    .expect_err("cache lock is poisoned");

    let saved = replace_book_text_impl(
        &storage,
        "book".to_string(),
        BookTextReplaceTarget {
            heading_part_index: None,
            section_href: "chapter.xhtml".to_string(),
            text_node_index: 0,
            text_node_text: "original".to_string(),
            start_offset: 0,
            end_offset: 8,
            paragraph_index: None,
        },
        "original".to_string(),
        "corrected".to_string(),
    )
    .expect("cache failure must not reject a committed edit");
    assert!(saved.changed);
    assert_eq!(saved.book.revision, book.revision + 1);
    assert!(
        fs::read_to_string(book_dir.join(UNPACKED_DIR).join("OEBPS/chapter.xhtml"))
            .unwrap()
            .contains("<p>corrected</p>")
    );
    let persisted = test_storage_from_disk(&root).library_book("book").unwrap();
    assert_eq!(persisted.revision, saved.book.revision);
    storage.inner.derived_cache_states.clear_poison();
    assert!(storage.derived_cache_is_active("book").unwrap());
    let cache = load_or_build_search_text_cache(&storage, &tasks, &persisted).unwrap();
    assert!(!search_text_in_cache(&cache, "corrected", None).is_empty());
    assert!(search_text_in_cache(&cache, "original", None).is_empty());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn failed_text_edit_restores_content_and_revision_before_retry() {
    for replacement in ["新名", "新的名称"] {
        let root = temp_root("flow-reader-edit-rollback");
        let mut book = test_library_book(BookSourceFormat::Txt);
        book.metadata = json!({ "sourceEncodingId": "utf-8" });
        let original_book = book.clone();
        let storage = test_storage_with_book(&root, book);
        let book_dir = storage.book_dir("book");
        let oebps = book_dir.join(UNPACKED_DIR).join("OEBPS");
        fs::create_dir_all(oebps.join("Text")).unwrap();
        fs::create_dir_all(book_dir.join(UNPACKED_DIR).join("META-INF")).unwrap();
        fs::write(
            book_dir.join(UNPACKED_DIR).join("META-INF/container.xml"),
            r#"<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>"#,
        )
        .unwrap();
        fs::write(oebps.join("content.opf"), "<package/>").unwrap();
        let source_path = book_dir.join(SOURCE_TEXT_FILE);
        let nav_path = oebps.join("nav.xhtml");
        let section_path = oebps.join("Text/part0001.xhtml");
        let source = "第一章 名称\r\n正文。\r\n";
        let nav =
            r#"<html><body><nav><ol><li><a href="Text/part0001.xhtml">第一章 名称</a></li></ol></nav></body></html>"#;
        let xhtml = r#"<html><head><title>第一章 名称</title></head><body><h2 class="flow-txt-chapter">第一章 名称</h2><div class="flow-txt-body" data-flow-body-text="true"><p>正文。</p></div></body></html>"#;
        fs::write(&source_path, source).unwrap();
        fs::write(&nav_path, nav).unwrap();
        fs::write(&section_path, xhtml).unwrap();
        storage.mark_library_dirty();
        storage.flush_content_dirty().unwrap();
        let library = library_path(&root).unwrap();
        let saved_library = root.join("saved-library.json");
        fs::rename(&library, &saved_library).unwrap();
        fs::create_dir(&library).unwrap();
        let target = BookTextReplaceTarget {
            heading_part_index: None,
            section_href: "Text/part0001.xhtml".to_string(),
            text_node_index: 99,
            text_node_text: "第一章 名称".to_string(),
            start_offset: 4,
            end_offset: 6,
            paragraph_index: None,
        };
        let result = replace_book_text_impl(
            &storage,
            "book".to_string(),
            target.clone(),
            "名称".to_string(),
            replacement.to_string(),
        );
        assert!(result.is_err(), "blocked library write must reject the edit");
        assert_eq!(fs::read_to_string(&source_path).unwrap(), source);
        assert_eq!(fs::read_to_string(&nav_path).unwrap(), nav);
        assert_eq!(fs::read_to_string(&section_path).unwrap(), xhtml);
        let restored = storage.library_book("book").unwrap();
        assert_eq!(restored.revision, original_book.revision);
        assert_eq!(restored.content_edited_at, original_book.content_edited_at);
        assert_eq!(restored.updated_at, original_book.updated_at);

        fs::remove_dir(&library).unwrap();
        fs::rename(&saved_library, &library).unwrap();
        storage.flush_content_dirty().unwrap();
        assert_eq!(
            test_storage_from_disk(&root).library_book("book").unwrap().revision,
            original_book.revision
        );
        let saved = replace_book_text_impl(
            &storage,
            "book".to_string(),
            target,
            "名称".to_string(),
            replacement.to_string(),
        )
        .unwrap();
        assert!(saved.changed);
        assert_eq!(saved.book.revision, original_book.revision + 1);
        assert_eq!(
            fs::read_to_string(&source_path).unwrap(),
            source.replace("名称", replacement)
        );
        assert_eq!(fs::read_to_string(&nav_path).unwrap(), nav.replace("名称", replacement));
        assert_eq!(
            fs::read_to_string(&section_path).unwrap(),
            xhtml.replace("名称", replacement)
        );
        assert_eq!(
            test_storage_from_disk(&root).library_book("book").unwrap().revision,
            saved.book.revision
        );
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn txt_heading_edits_preserve_imported_markup_and_update_navigation_and_source() {
    for (heading, part, old, new) in [
        ("第001章", None, "第001章", "第002章"),
        ("第一卷", None, "第一卷", "第二卷"),
        ("第001章 测试", Some(1), "测试", "新名"),
        ("第一卷  测试", Some(1), "测试", "新名"),
        ("第001章　测试", Some(0), "第001章", "第002章"),
    ] {
        let root = temp_root("txt-heading-edit");
        let text = format!("  {heading}  \r\n正文含 flow-txt-volume。\r\n");
        let storage = imported_txt_for_edit(&root, &text);
        let dir = storage.book_dir("book");
        let source = dir.join(SOURCE_TEXT_FILE);
        let package = dir.join(UNPACKED_DIR).join("OEBPS");
        let section = package.join("Text/part0001.xhtml");
        let nav = package.join("nav.xhtml");
        let xml = fs::read_to_string(&section).unwrap();
        let toc = fs::read_to_string(&nav).unwrap();
        assert!(xml.contains(&format!("<title>{heading}</title>")));
        assert!(toc.contains(&format!(">{heading}</a>")));
        let node = if heading == old {
            format!("\n    {heading}\n  ")
        } else {
            old.into()
        };
        let start_offset = node[..node.find(old).unwrap()].encode_utf16().count();
        let target = BookTextReplaceTarget {
            heading_part_index: part,
            section_href: "Text/part0001.xhtml".into(),
            text_node_index: 99,
            text_node_text: node,
            start_offset,
            end_offset: start_offset + old.encode_utf16().count(),
            paragraph_index: None,
        };
        replace_book_text_impl(&storage, "book".into(), target, old.into(), new.into()).unwrap();
        for (path, before) in [(source, text), (section, xml), (nav, toc)] {
            assert_eq!(fs::read_to_string(path).unwrap(), before.replace(old, new));
        }
        fs::remove_dir_all(root).unwrap();
    }
}

#[test]
fn writes_splice_txt_source_update_without_losing_tail() {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
    let path = std::env::temp_dir().join(format!(
        "flow-reader-source-splice-test-{}-{nonce}.txt",
        std::process::id()
    ));
    fs::write(&path, "第一段 MD4_A_RED\n第二段。\n").unwrap();

    write_source_text_update(
        &path,
        &SourceTextUpdate::Splice {
            offset: 0,
            old_len: "第一段 MD4_A_RED".len() as u64,
            bytes: "第一段 MD55_A_RED".as_bytes().to_vec(),
        },
    )
    .expect("splice write succeeds");

    assert_eq!(fs::read_to_string(&path).unwrap(), "第一段 MD55_A_RED\n第二段。\n");

    fs::remove_file(path).unwrap();
}

#[test]
fn completed_export_survives_a_failed_library_write() {
    let root = temp_root("flow-reader-export-commit-error");
    let storage = test_storage_with_book(&root, test_library_book(BookSourceFormat::Txt));
    let dir = storage.book_dir("book");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join(SOURCE_TEXT_FILE), "current").unwrap();
    fs::create_dir(library_path(&root).unwrap()).unwrap();
    for previous in [Some("previous"), None] {
        let output = root.join("export.txt");
        if let Some(previous) = previous {
            fs::write(&output, previous).unwrap();
        }
        let record = export_book_impl(&storage, "book".into(), BookExportFormat::Txt, output.clone()).unwrap();
        assert!(record.is_none());
        assert_eq!(fs::read_to_string(&output).unwrap(), "current");
        assert_eq!(storage.library_book("book").unwrap().latest_export_revision, None);
        if previous.is_some() {
            fs::remove_file(output).unwrap();
        }
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn book_exports_replace_only_the_destination_and_preserve_files_on_failure() {
    let root = temp_root("flow-reader-export-safety");
    for kind in ["txt", "epub-copy", "epub-rebuild", "epub-reuse"] {
        let case = root.join(kind);
        let format = if kind == "txt" {
            BookSourceFormat::Txt
        } else {
            BookSourceFormat::Epub
        };
        let storage = test_storage_with_book(&case.join("data"), test_library_book(format));
        let source = storage
            .book_dir("book")
            .join(if kind == "txt" { SOURCE_TEXT_FILE } else { BOOK_FILE });
        fs::create_dir_all(source.parent().unwrap()).unwrap();
        if kind == "txt" {
            fs::write(&source, b"complete new text").unwrap();
        } else {
            write_minimal_epub_file(&source, "Export Safety", "complete new text");
        }
        if matches!(kind, "epub-rebuild" | "epub-reuse") {
            let unpacked = storage.book_dir("book").join(UNPACKED_DIR);
            super::unpack_epub(&source, &unpacked).unwrap();
            if kind == "epub-rebuild" {
                fs::write(unpacked.join("extra.txt"), b"extra entry").unwrap();
            }
        }
        let output = case.join(if kind == "txt" { "exported.txt" } else { "exported.epub" });
        let unrelated = output.with_extension("tmp");
        let previous = case.join("previous-version");
        fs::write(&output, b"complete old export").unwrap();
        fs::write(&unrelated, b"unrelated user file").unwrap();
        fs::hard_link(&output, &previous).unwrap();
        let export_format = if kind == "txt" {
            BookExportFormat::Txt
        } else {
            BookExportFormat::Epub
        };

        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // Allow reading the old export, but prevent writes and replacement.
            let lock = fs::OpenOptions::new().read(true).share_mode(1).open(&output).unwrap();
            assert!(
                export_book_impl(&storage, "book".into(), export_format, output.clone()).is_err(),
                "{kind}"
            );
            assert_eq!(fs::read(&output).unwrap(), b"complete old export", "{kind}");
            assert_eq!(fs::read(&unrelated).unwrap(), b"unrelated user file", "{kind}");
            assert_eq!(
                storage.library_book("book").unwrap().latest_export_revision,
                None,
                "{kind}"
            );
            drop(lock);
        }

        export_book_impl(&storage, "book".into(), export_format, output.clone()).unwrap();
        assert_eq!(fs::read(&previous).unwrap(), b"complete old export", "{kind}");
        assert_eq!(fs::read(&unrelated).unwrap(), b"unrelated user file", "{kind}");
        if kind == "txt" {
            assert_eq!(fs::read(&output).unwrap(), b"complete new text");
        } else {
            let mut archive = ZipArchive::new(fs::File::open(&output).unwrap()).unwrap();
            let mut body = String::new();
            archive
                .by_name("OEBPS/chapter.xhtml")
                .unwrap()
                .read_to_string(&mut body)
                .unwrap();
            assert!(body.contains("complete new text"));
        }
        assert_eq!(
            fs::read_dir(&case).unwrap().count(),
            4,
            "export staging files leaked: {kind}"
        );

        // Exporting onto the source must not truncate or keep an open source handle at publication.
        export_book_impl(&storage, "book".into(), export_format, source.clone()).unwrap();
        if kind == "txt" {
            assert_eq!(fs::read(&source).unwrap(), b"complete new text");
        } else {
            assert!(ZipArchive::new(fs::File::open(&source).unwrap()).is_ok());
        }
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn exports_epub_with_required_mimetype_entry() {
    let root = temp_root("flow-reader-export-test");
    let output = root.with_extension("epub");
    fs::create_dir_all(root.join("META-INF")).unwrap();
    fs::create_dir_all(root.join("OEBPS")).unwrap();
    fs::write(root.join("mimetype"), "application/epub+zip").unwrap();
    fs::write(
        root.join("META-INF/container.xml"),
        r#"<?xml version="1.0" encoding="UTF-8"?><container version="1.0"></container>"#,
    )
    .unwrap();
    fs::write(root.join("OEBPS/content.opf"), "<package/>").unwrap();

    write_epub_from_unpacked_dir(&root, &output, None).expect("export succeeds");

    let file = fs::File::open(&output).unwrap();
    let mut archive = ZipArchive::new(file).unwrap();
    let (mimetype_name, mimetype_compression) = {
        let mimetype = archive.by_index(0).unwrap();
        (mimetype.name().unwrap().into_owned(), mimetype.compression())
    };
    assert_eq!(mimetype_name, "mimetype");
    assert_eq!(mimetype_compression, CompressionMethod::Stored);

    fs::remove_dir_all(&root).unwrap();
    fs::remove_file(output).unwrap();
}

#[test]
fn exports_epub_compresses_text_and_stores_already_compressed_assets() {
    let root = temp_root("flow-reader-export-compression-test");
    let output = root.with_extension("epub");
    fs::create_dir_all(root.join("OEBPS")).unwrap();
    fs::create_dir_all(root.join("OEBPS/images")).unwrap();
    fs::write(root.join("mimetype"), "application/epub+zip").unwrap();
    fs::write(root.join("OEBPS/content.opf"), "<package/>").unwrap();
    fs::write(root.join("OEBPS/images/page.jpg"), [1u8, 2, 3, 4]).unwrap();

    write_epub_from_unpacked_dir(&root, &output, None).expect("export succeeds");

    let file = fs::File::open(&output).unwrap();
    let mut archive = ZipArchive::new(file).unwrap();
    let content_compression = archive.by_name("OEBPS/content.opf").unwrap().compression();
    let image_compression = archive.by_name("OEBPS/images/page.jpg").unwrap().compression();
    assert_eq!(content_compression, CompressionMethod::Deflated);
    assert_eq!(image_compression, CompressionMethod::Stored);

    fs::remove_dir_all(&root).unwrap();
    fs::remove_file(output).unwrap();
}

#[test]
fn exports_epub_reuses_original_entries_and_rewrites_changed_files() {
    let root = temp_root("flow-reader-export-raw-copy-test");
    let original = root.join("original.epub");
    let unpacked = root.join("unpacked");
    let output = root.join("exported.epub");
    fs::create_dir_all(unpacked.join("OEBPS/images")).unwrap();
    fs::create_dir_all(unpacked.join("OEBPS/styles")).unwrap();
    fs::write(unpacked.join("mimetype"), "application/epub+zip").unwrap();
    fs::write(unpacked.join("OEBPS/content.opf"), "<package>original</package>").unwrap();
    fs::write(unpacked.join("OEBPS/toc.ncx"), "<ncx>same</ncx>").unwrap();
    fs::write(unpacked.join("OEBPS/page.xht"), "<p>tame</p>").unwrap();
    fs::write(unpacked.join("OEBPS/chapter.xhtml"), "<p>same</p>").unwrap();
    fs::write(unpacked.join("OEBPS/styles/book.css"), "p{color:red}").unwrap();
    fs::write(unpacked.join("OEBPS/images/page.jpg"), [9u8; 128]).unwrap();

    let file = fs::File::create(&original).unwrap();
    let mut writer = ZipWriter::new(file);
    let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    let deflated = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    writer.start_file("mimetype", stored).unwrap();
    writer.write_all(b"application/epub+zip").unwrap();
    writer.start_file("OEBPS/content.opf", stored).unwrap();
    writer.write_all(b"<package>original</package>").unwrap();
    writer.start_file("OEBPS/toc.ncx", stored).unwrap();
    writer.write_all(b"<ncx>same</ncx>").unwrap();
    writer.start_file("OEBPS/page.xht", stored).unwrap();
    writer.write_all(b"<p>same</p>").unwrap();
    writer.start_file("OEBPS/chapter.xhtml", stored).unwrap();
    writer.write_all(b"<p>same</p>").unwrap();
    writer.start_file("OEBPS/styles/book.css", stored).unwrap();
    writer.write_all(b"p{color:red}").unwrap();
    writer.start_file("OEBPS/images/page.jpg", deflated).unwrap();
    writer.write_all(&[9u8; 128]).unwrap();
    writer.finish().unwrap();

    fs::write(unpacked.join("OEBPS/content.opf"), "<package>changed</package>").unwrap();
    fs::write(unpacked.join("OEBPS/toc.ncx"), "<ncx>changed</ncx>").unwrap();
    fs::write(unpacked.join("OEBPS/chapter.xhtml"), "<p>tame</p>").unwrap();
    fs::write(unpacked.join("OEBPS/styles/book.css"), "p{color:blue}").unwrap();
    fs::write(unpacked.join("OEBPS/images/page.jpg"), [8u8; 128]).unwrap();

    write_epub_from_original_and_unpacked(&original, &unpacked, &output).expect("export succeeds");

    let file = fs::File::open(&output).unwrap();
    let mut archive = ZipArchive::new(file).unwrap();
    let (mimetype_name, mimetype_compression) = {
        let mimetype = archive.by_index(0).unwrap();
        (mimetype.name().unwrap().into_owned(), mimetype.compression())
    };
    assert_eq!(mimetype_name, "mimetype");
    assert_eq!(mimetype_compression, CompressionMethod::Stored);
    assert_eq!(
        archive.by_name("OEBPS/content.opf").unwrap().compression(),
        CompressionMethod::Deflated
    );
    assert_eq!(
        archive.by_name("OEBPS/chapter.xhtml").unwrap().compression(),
        CompressionMethod::Deflated
    );
    assert_eq!(
        archive.by_name("OEBPS/toc.ncx").unwrap().compression(),
        CompressionMethod::Deflated
    );
    assert_eq!(
        archive.by_name("OEBPS/styles/book.css").unwrap().compression(),
        CompressionMethod::Stored
    );
    assert_eq!(
        archive.by_name("OEBPS/images/page.jpg").unwrap().compression(),
        CompressionMethod::Deflated
    );
    let mut content = String::new();
    archive
        .by_name("OEBPS/content.opf")
        .unwrap()
        .read_to_string(&mut content)
        .unwrap();
    assert_eq!(content, "<package>changed</package>");
    content.clear();
    archive
        .by_name("OEBPS/chapter.xhtml")
        .unwrap()
        .read_to_string(&mut content)
        .unwrap();
    assert_eq!(content, "<p>tame</p>");
    content.clear();
    archive
        .by_name("OEBPS/toc.ncx")
        .unwrap()
        .read_to_string(&mut content)
        .unwrap();
    assert_eq!(content, "<ncx>changed</ncx>");
    content.clear();
    archive
        .by_name("OEBPS/styles/book.css")
        .unwrap()
        .read_to_string(&mut content)
        .unwrap();
    assert_eq!(content, "p{color:red}");
    let mut image = Vec::new();
    archive
        .by_name("OEBPS/images/page.jpg")
        .unwrap()
        .read_to_end(&mut image)
        .unwrap();
    assert_eq!(image, vec![9u8; 128]);

    content.clear();
    archive
        .by_name("OEBPS/page.xht")
        .unwrap()
        .read_to_string(&mut content)
        .unwrap();
    assert_eq!(content, "<p>tame</p>");
    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn reused_epub_entries_preserve_legacy_names_and_non_ascii_comments() {
    let root = temp_root("flow-reader-export-comments");
    fs::create_dir_all(&root).unwrap();
    for legacy_name in [false, true] {
        let name = if legacy_name { "OEBPS/x.bin" } else { "OEBPS/asset.bin" };
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        writer
            .start_file(
                "mimetype",
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
            )
            .unwrap();
        writer.write_all(b"application/epub+zip").unwrap();
        writer
            .start_file(name, zip::write::FullFileOptions::default().with_file_comment("é"))
            .unwrap();
        writer.write_all(b"synthetic binary resource").unwrap();
        let mut bytes = writer.finish().unwrap().into_inner();
        let (local, central) = {
            let mut archive = ZipArchive::new(Cursor::new(&bytes)).unwrap();
            let entry = archive.by_index(1).unwrap();
            (entry.header_start() as usize, entry.central_header_start() as usize)
        };
        bytes[local + 7] &= !0x08;
        bytes[central + 9] &= !0x08;
        let name_len = u16::from_le_bytes(bytes[central + 28..central + 30].try_into().unwrap()) as usize;
        let extra_len = u16::from_le_bytes(bytes[central + 30..central + 32].try_into().unwrap()) as usize;
        let comment = central + 46 + name_len + extra_len;
        bytes[comment..comment + 2].copy_from_slice(&[0x82, 0x82]);
        if legacy_name {
            bytes[local + 30 + "OEBPS/".len()] = 0x82;
            bytes[central + 46 + "OEBPS/".len()] = 0x82;
        }
        let original = root.join("original.epub");
        let unpacked = root.join("unpacked");
        let output = root.join("export.epub");
        fs::write(&original, bytes).unwrap();
        super::unpack_epub(&original, &unpacked).unwrap();
        write_epub_from_original_and_unpacked(&original, &unpacked, &output).unwrap();
        let mut archive = ZipArchive::new(fs::File::open(&output).unwrap()).unwrap();
        let mut entry = archive.by_index(1).unwrap();
        assert_eq!(entry.name().unwrap(), if legacy_name { "OEBPS/é.bin" } else { name });
        assert_eq!(entry.comment(), "éé");
        let mut body = Vec::new();
        entry.read_to_end(&mut body).unwrap();
        assert_eq!(body, b"synthetic binary resource");
    }
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn exports_epub_from_unpacked_when_file_count_changes() {
    let root = temp_root("flow-reader-export-unpacked-count-test");
    let original = root.join("original.epub");
    let unpacked = root.join("unpacked");
    let output = root.join("exported.epub");
    fs::create_dir_all(unpacked.join("OEBPS")).unwrap();
    fs::write(unpacked.join("mimetype"), "application/epub+zip").unwrap();
    fs::write(unpacked.join("OEBPS/content.opf"), "<package>unpacked</package>").unwrap();
    fs::write(unpacked.join("OEBPS/toc.ncx"), "<ncx>unpacked</ncx>").unwrap();

    let file = fs::File::create(&original).unwrap();
    let mut writer = ZipWriter::new(file);
    let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    writer.start_file("mimetype", stored).unwrap();
    writer.write_all(b"application/epub+zip").unwrap();
    writer.start_file("OEBPS/content.opf", stored).unwrap();
    writer.write_all(b"<package>original</package>").unwrap();
    writer.finish().unwrap();

    write_epub_from_original_and_unpacked(&original, &unpacked, &output).expect("export succeeds");

    let file = fs::File::open(&output).unwrap();
    let mut archive = ZipArchive::new(file).unwrap();
    let mut content = String::new();
    archive
        .by_name("OEBPS/content.opf")
        .unwrap()
        .read_to_string(&mut content)
        .unwrap();
    assert_eq!(content, "<package>unpacked</package>");
    content.clear();
    archive
        .by_name("OEBPS/toc.ncx")
        .unwrap()
        .read_to_string(&mut content)
        .unwrap();
    assert_eq!(content, "<ncx>unpacked</ncx>");

    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn normalizes_large_ncx_anchored_spine_section() {
    let root = temp_root("flow-reader-epub-normalize-test");
    fs::create_dir_all(root.join("META-INF")).unwrap();
    fs::create_dir_all(root.join("OEBPS")).unwrap();
    fs::write(root.join("mimetype"), "application/epub+zip").unwrap();
    fs::write(
        root.join("META-INF/container.xml"),
        r#"<?xml version="1.0" encoding="UTF-8"?>
<container>
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf"/>
  </rootfiles>
</container>"#,
    )
    .unwrap();
    fs::write(
        root.join("OEBPS/content.opf"),
        r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0">
  <metadata/>
  <manifest>
    <item id="big" href="text00000.html" media-type="application/xhtml+xml"></item>
    <item id="tocpage" href="text00001.html" media-type="application/xhtml+xml"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
  </manifest>
  <spine toc="ncx">
    <itemref idref="big"></itemref>
    <itemref idref="tocpage"/>
  </spine>
</package>"#,
    )
    .unwrap();

    let mut ncx = String::from(
        r#"<?xml version="1.0" encoding="UTF-8"?><ncx><navMap>
"#,
    );
    let mut toc_page = String::from(
        r#"<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><body>
"#,
    );
    let mut body = String::from("<p>preface</p>\n");
    for index in 1..=9 {
        ncx.push_str(&format!(
                r#"<navPoint id="nav{index}"><navLabel><text>Chapter {index}</text></navLabel><content src="text00000.html#c{index:03}"/></navPoint>
"#
            ));
        toc_page.push_str(&format!(
            r#"<p><a href="text00000.html#c{index:03}">Chapter {index}</a></p>
"#
        ));
        body.push_str(&format!(
            r#"<span id="c{index:03}"></span><p>Chapter {index}</p><p>{}</p>
"#,
            "正文".repeat(40_000)
        ));
    }
    ncx.push_str("</navMap></ncx>");
    toc_page.push_str("</body></html>");
    let xhtml = format!(
        r#"<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Big</title></head><body>{body}</body></html>"#
    );
    fs::write(root.join("OEBPS/toc.ncx"), ncx).unwrap();
    fs::write(root.join("OEBPS/text00001.html"), toc_page).unwrap();
    fs::write(root.join("OEBPS/text00000.html"), xhtml).unwrap();

    normalize_unpacked_epub_structure(&root).expect("normalization succeeds");

    let opf = fs::read_to_string(root.join("OEBPS/content.opf")).unwrap();
    assert!(opf.contains(r#"id="big_flow_split_0001""#));
    assert!(opf.contains(r#"href="text00000-flow-split-0001.html""#));
    assert!(opf.contains(r#"<itemref idref="big_flow_split_0001"/>"#));
    assert!(!opf.contains(r#"<itemref idref="big"/>"#));

    let ncx = fs::read_to_string(root.join("OEBPS/toc.ncx")).unwrap();
    assert!(ncx.contains(r#"src="text00000-flow-split-0001.html#c001""#));
    assert!(ncx.contains(r#"src="text00000-flow-split-0009.html#c009""#));
    let toc_page = fs::read_to_string(root.join("OEBPS/text00001.html")).unwrap();
    assert!(toc_page.contains(r#"href="text00000-flow-split-0001.html#c001""#));
    assert!(toc_page.contains(r#"href="text00000-flow-split-0009.html#c009""#));
    assert!(!root.join("OEBPS/text00000.html").exists());
    assert!(root.join("OEBPS/text00000-flow-split-0001.html").exists());
    assert!(root.join("OEBPS/text00000-flow-split-0009.html").exists());

    let output = root.with_extension("epub");
    write_epub_from_unpacked_dir(&root, &output, None).expect("export succeeds");
    let file = fs::File::open(&output).unwrap();
    let mut archive = ZipArchive::new(file).unwrap();
    assert!(archive.by_name("OEBPS/text00000.html").is_err());
    assert!(archive.by_name("OEBPS/text00000-flow-split-0001.html").is_ok());
    assert!(archive.by_name("OEBPS/text00000-flow-split-0009.html").is_ok());
    let mut exported_opf = String::new();
    archive
        .by_name("OEBPS/content.opf")
        .unwrap()
        .read_to_string(&mut exported_opf)
        .unwrap();
    let package = roxmltree::Document::parse(&exported_opf).expect("exported OPF must remain well-formed");
    assert_eq!(
        package
            .descendants()
            .filter(|node| node.has_tag_name("itemref"))
            .count(),
        10
    );

    fs::remove_dir_all(&root).unwrap();
    fs::remove_file(output).unwrap();
}

#[test]
fn normalizes_minified_large_ncx_anchored_spine_section() {
    assert_minified_large_ncx_anchored_spine_section_normalizes(
        &["OEBPS"],
        "content.opf",
        "toc.ncx",
        "intro.html",
        "text00000.html",
        "text00001.html",
        "text00000-flow-split-0001.html#c001",
        "text00000-flow-split-0009.html#c009",
        "OEBPS/text00000-flow-split-0001.html",
    );
}

#[test]
fn normalizes_minified_large_ncx_anchored_spine_section_in_nested_directories() {
    assert_minified_large_ncx_anchored_spine_section_normalizes(
        &["OPS", "Books"],
        "content.opf",
        "toc/toc.ncx",
        "front/intro.html",
        "chapters/text00000.html",
        "chapters/text00001.html",
        "../chapters/text00000-flow-split-0001.html#c001",
        "../chapters/text00000-flow-split-0009.html#c009",
        "OPS/Books/chapters/text00000-flow-split-0001.html",
    );
}

// The parameters describe one synthetic EPUB layout and remain explicit at each call site.
#[allow(clippy::too_many_arguments)]
fn assert_minified_large_ncx_anchored_spine_section_normalizes(
    opf_dir_segments: &[&str],
    opf_file: &str,
    ncx_href: &str,
    intro_href: &str,
    big_href: &str,
    toc_page_href: &str,
    first_ncx_src: &str,
    last_ncx_src: &str,
    first_split_path: &str,
) {
    let root = temp_root("flow-reader-epub-minified-normalize-test");
    let opf_dir = opf_dir_segments
        .iter()
        .fold(root.clone(), |path, segment| path.join(segment));
    let full_opf_path = opf_dir.join(opf_file);
    let full_opf_zip_path = opf_dir_segments
        .iter()
        .copied()
        .chain(std::iter::once(opf_file))
        .collect::<Vec<_>>()
        .join("/");
    fs::create_dir_all(root.join("META-INF")).unwrap();
    fs::create_dir_all(&opf_dir).unwrap();
    fs::write(root.join("mimetype"), "application/epub+zip").unwrap();
    fs::write(
            root.join("META-INF/container.xml"),
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?><container><rootfiles><rootfile full-path="{full_opf_zip_path}"/></rootfiles></container>"#
            ),
        )
        .unwrap();
    fs::write(
            &full_opf_path,
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata/><manifest><item id="intro" href="{intro_href}" media-type="application/xhtml+xml"/><item id="big" href="{big_href}" media-type="application/xhtml+xml"/><item id="tocpage" href="{toc_page_href}" media-type="application/xhtml+xml"/><item id="ncx" href="{ncx_href}" media-type="application/x-dtbncx+xml"/></manifest><spine toc="ncx"><itemref idref="intro"/><itemref idref="big"/><itemref idref="tocpage"/></spine></package>"#
            ),
        )
        .unwrap();

    let ncx_big_href = relative_zip_path(parent_zip_path(ncx_href), big_href);
    let toc_big_href = relative_zip_path(parent_zip_path(toc_page_href), big_href);
    let mut ncx = String::from(r#"<?xml version="1.0" encoding="UTF-8"?><ncx><navMap>"#);
    let mut toc_page = String::from(r#"<!DOCTYPE html><html><body>"#);
    let mut body = String::from("<p>preface</p>");
    for index in 1..=9 {
        ncx.push_str(&format!(
                r#"<navPoint id="nav{index}"><navLabel><text>Chapter {index}</text></navLabel><content src="{ncx_big_href}#c{index:03}"/></navPoint>"#
            ));
        toc_page.push_str(&format!(
            r#"<p><a href="{toc_big_href}#c{index:03}">Chapter {index}</a></p>"#
        ));
        body.push_str(&format!(
            r#"<span id="c{index:03}"></span><p>Chapter {index}</p><p>{}</p>"#,
            "正文".repeat(40_000)
        ));
    }
    ncx.push_str("</navMap></ncx>");
    toc_page.push_str("</body></html>");
    let xhtml = format!(r#"<!DOCTYPE html><html><head><title>Big</title></head><body>{body}</body></html>"#);
    let ncx_path = opf_dir.join(ncx_href.replace('/', std::path::MAIN_SEPARATOR_STR));
    let intro_path = opf_dir.join(intro_href.replace('/', std::path::MAIN_SEPARATOR_STR));
    let toc_page_path = opf_dir.join(toc_page_href.replace('/', std::path::MAIN_SEPARATOR_STR));
    let big_path = opf_dir.join(big_href.replace('/', std::path::MAIN_SEPARATOR_STR));
    for path in [&ncx_path, &intro_path, &toc_page_path, &big_path] {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
    }
    fs::write(ncx_path, ncx).unwrap();
    fs::write(intro_path, "<html><body>Intro</body></html>").unwrap();
    fs::write(toc_page_path, toc_page).unwrap();
    fs::write(big_path, xhtml).unwrap();

    normalize_unpacked_epub_structure(&root).expect("normalization succeeds");

    let opf = fs::read_to_string(&full_opf_path).unwrap();
    roxmltree::Document::parse(&opf).expect("normalized OPF parses");
    assert_eq!(opf.matches("<package").count(), 1);
    assert_eq!(opf.matches("<manifest").count(), 1);
    assert_eq!(opf.matches("<spine").count(), 1);
    assert!(opf.contains(r#"id="big_flow_split_0001""#));
    assert!(opf.contains(&format!(
        r#"href="{}""#,
        big_href.replace(".html", "-flow-split-0001.html")
    )));
    assert!(opf.contains(r#"<itemref idref="big_flow_split_0009"/>"#));
    assert!(!opf.contains(r#"<itemref idref="big"/>"#));
    let ncx = fs::read_to_string(opf_dir.join(ncx_href.replace('/', std::path::MAIN_SEPARATOR_STR))).unwrap();
    assert!(ncx.contains(&format!(r#"src="{first_ncx_src}""#)));
    assert!(ncx.contains(&format!(r#"src="{last_ncx_src}""#)));
    assert!(
        root.join(first_split_path.replace('/', std::path::MAIN_SEPARATOR_STR))
            .exists()
    );

    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn enabling_editing_waits_for_split_positions_and_discards_a_rejected_copy() {
    let root = temp_root("flow-reader-split-boundaries");
    let mut book = test_library_book(BookSourceFormat::Epub);
    book.editable = false;
    let storage = test_storage_with_book(&root, book);
    let dir = storage.book_dir("book");
    fs::create_dir_all(&dir).unwrap();
    let package = super::epub_import::tests::split_test_root(root.file_name().unwrap().to_str().unwrap());
    super::epub_import::tests::write_split_fixture(&package, 3);
    fs::write(package.join("mimetype"), "application/epub+zip").unwrap();
    write_epub_from_unpacked_dir(&package, &dir.join(BOOK_FILE), None).unwrap();
    fs::remove_dir_all(package).unwrap();

    let mut state = storage.read_book_state("book").unwrap();
    state.cfi = Some("epubcfi(/4/2!/4/12/1:3)".into());
    state.percentage = Some(0.42);
    state.annotations = vec![json!({"cfi":"epubcfi(/4/2!/4,/8/1:3,/12/1:7)","notes":"retain"})];
    storage.write_book_state("book", &state).unwrap();
    let tasks = TaskService::default();
    let enable = |resolution| switch_book_content_mode_impl(&storage, &tasks, "book".into(), true, resolution);
    let original = serde_json::to_value(storage.library_book("book").unwrap()).unwrap();
    let protect = || serde_json::from_value(json!({"protect":{"0":[[[3],[5]]]}})).unwrap();
    let result = enable(Some(protect())).unwrap();
    assert!(!storage.library_book("book").unwrap().editable);
    let response = serde_json::to_value(result).unwrap();
    let split = &response["splits"][0];
    assert_eq!(split["index"], 0);
    assert_eq!(split["starts"], json!([[], [6]]));
    let href = split["hrefs"][0].as_str().unwrap();
    let chapter = fs::read_to_string(dir.join(UNPACKED_DIR).join("OEBPS").join(href)).unwrap();
    assert!(chapter.contains("Section 0") && chapter.contains("Section 1") && !chapter.contains("Section 2"));
    let ncx = fs::read_to_string(dir.join(UNPACKED_DIR).join("OEBPS/toc.ncx")).unwrap();
    assert!(ncx.contains(&format!("{href}#nav_point_1")));
    let finish = |revision: u32, state: Value| {
        enable(Some(
            serde_json::from_value(json!({"split": {"revision":revision,"state":state}})).unwrap(),
        ))
    };
    assert!(finish(0, Value::Null).is_err());
    assert!(dir.join(UNPACKED_DIR).join("OEBPS").join(href).exists());
    assert!(finish(1, Value::Null).is_err());
    assert!(!dir.join(UNPACKED_DIR).exists());
    assert_eq!(
        serde_json::to_value(storage.library_book("book").unwrap()).unwrap(),
        original
    );
    assert_eq!(
        serde_json::to_value(storage.read_book_state("book").unwrap()).unwrap(),
        serde_json::to_value(&state).unwrap()
    );
    write_minimal_unpacked_package(&dir.join(UNPACKED_DIR), "uncommitted copy");
    let retry = enable(Some(protect())).unwrap();
    assert_eq!(retry.splits[0]["starts"], split["starts"]);
    let next = json!({"cfi":state.cfi, "annotations":[[state.annotations[0]["cfi"],{"index":0,"href":href}]]});
    let saved = finish(1, next).unwrap().book.unwrap();
    assert!(saved.editable);
    assert_eq!(saved.cfi, state.cfi);
    assert_eq!(saved.percentage, state.percentage);
    assert_eq!(saved.annotations[0]["notes"], "retain");
    assert_eq!(saved.annotations[0]["spine"]["href"], href);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn book_content_mode_switches_preserve_content_and_files() {
    let root = temp_root("flow-reader-content-mode-test");
    let mut book = test_library_book(BookSourceFormat::Epub);
    book.editable = false;
    let storage = test_storage_with_book(&root, book);
    let tasks = TaskService::default();
    let source = storage.book_dir("book").join(BOOK_FILE);
    write_minimal_epub_file(&source, "Mode Switch", "original");
    {
        let mut state = storage.inner.state.lock().unwrap();
        let book = &mut state.library.books[0];
        book.source_hash = hash_file(&source).unwrap();
        book.size = fs::metadata(&source).unwrap().len();
    }
    let unpacked = storage.book_dir("book").join(UNPACKED_DIR);

    let editable = switch_book_content_mode_impl(&storage, &tasks, "book".to_string(), true, None).unwrap();
    assert!(editable.book.unwrap().editable);
    assert!(unpacked.join("OEBPS/chapter.xhtml").exists());

    let direct_archive = switch_book_content_mode_impl(&storage, &tasks, "book".to_string(), false, None).unwrap();
    assert!(!direct_archive.book.unwrap().editable);
    assert!(!unpacked.exists());

    switch_book_content_mode_impl(&storage, &tasks, "book".to_string(), true, None).unwrap();
    fs::write(
        unpacked.join("OEBPS/chapter.xhtml"),
        r#"<html xmlns="http://www.w3.org/1999/xhtml"><body><p>edited</p></body></html>"#,
    )
    .unwrap();
    mark_library_book_content_updated(&storage, "book").unwrap();

    assert!(matches!(
        check_book_content_mode_switch_impl(&storage, "book".to_string(), false).unwrap(),
        Some(BookModeSwitchConflict::Changed)
    ));
    let changed = switch_book_content_mode_impl(&storage, &tasks, "book".to_string(), false, None).unwrap();
    assert!(matches!(changed.conflict, Some(BookModeSwitchConflict::Changed)));
    assert!(storage.library_book("book").unwrap().editable);
    assert!(unpacked.exists());

    let adopted = switch_book_content_mode_impl(
        &storage,
        &tasks,
        "book".to_string(),
        false,
        Some(BookModeSwitchResolution::Adopt),
    )
    .unwrap()
    .book
    .unwrap();
    assert!(!adopted.editable);
    assert!(adopted.source_revision > adopted.revision);
    assert!(!unpacked.exists());

    switch_book_content_mode_impl(&storage, &tasks, "book".to_string(), true, None).unwrap();
    fs::write(
        unpacked.join("OEBPS/chapter.xhtml"),
        r#"<html xmlns="http://www.w3.org/1999/xhtml"><body><p>replacement</p></body></html>"#,
    )
    .unwrap();
    mark_library_book_content_updated(&storage, "book").unwrap();
    fs::remove_file(&source).unwrap();

    assert!(matches!(
        check_book_content_mode_switch_impl(&storage, "book".to_string(), false).unwrap(),
        Some(BookModeSwitchConflict::Missing)
    ));
    let missing = switch_book_content_mode_impl(&storage, &tasks, "book".to_string(), false, None).unwrap();
    assert!(matches!(missing.conflict, Some(BookModeSwitchConflict::Missing)));

    let recreated = switch_book_content_mode_impl(
        &storage,
        &tasks,
        "book".to_string(),
        false,
        Some(BookModeSwitchResolution::Overwrite),
    )
    .unwrap()
    .book
    .unwrap();
    assert!(!recreated.editable);
    assert_eq!(recreated.latest_export_revision, Some(recreated.revision));
    assert_eq!(
        recreated.latest_export_hash.as_deref(),
        Some(recreated.source_hash.as_str())
    );
    assert!(source.exists());
    assert!(!unpacked.exists());

    let _ = fs::remove_dir_all(root);
}

#[test]
fn referenced_mode_switch_writes_only_the_defined_source_path_and_preserves_editable_content_on_failure() {
    let root = temp_root("flow-reader-referenced-mode-test");
    let source_dir = root.join("defined-source");
    let source = source_dir.join("defined.epub");
    write_minimal_epub_file(&source, "Referenced Mode", "original");

    let mut book = test_library_book(BookSourceFormat::Epub);
    book.editable = false;
    book.source_storage = SourceStorage::Referenced;
    book.source_path = source.clone();
    book.source_hash = hash_file(&source).unwrap();
    book.size = fs::metadata(&source).unwrap().len();
    let storage = test_storage_with_book(&root, book);
    let tasks = TaskService::default();
    let unpacked = storage.book_dir("book").join(UNPACKED_DIR);
    let chapter = unpacked.join("OEBPS/chapter.xhtml");

    switch_book_content_mode_impl(&storage, &tasks, "book".to_string(), true, None).unwrap();
    fs::write(&chapter, r#"<html><body><p>overwritten</p></body></html>"#).unwrap();
    mark_library_book_content_updated(&storage, "book").unwrap();
    let original_hash = hash_file(&source).unwrap();
    let overwritten = switch_book_content_mode_impl(
        &storage,
        &tasks,
        "book".to_string(),
        false,
        Some(BookModeSwitchResolution::Overwrite),
    )
    .unwrap()
    .book
    .unwrap();
    assert_eq!(overwritten.source_path, path_to_client_string(&source));
    assert_ne!(hash_file(&source).unwrap(), original_hash);
    assert_eq!(overwritten.source_hash, hash_file(&source).unwrap());

    switch_book_content_mode_impl(&storage, &tasks, "book".to_string(), true, None).unwrap();
    fs::write(&chapter, r#"<html><body><p>recreated</p></body></html>"#).unwrap();
    mark_library_book_content_updated(&storage, "book").unwrap();
    fs::remove_file(&source).unwrap();
    fs::remove_dir(&source_dir).unwrap();
    assert!(matches!(
        check_book_content_mode_switch_impl(&storage, "book".to_string(), false).unwrap(),
        Some(BookModeSwitchConflict::Missing)
    ));
    let recreated = switch_book_content_mode_impl(
        &storage,
        &tasks,
        "book".to_string(),
        false,
        Some(BookModeSwitchResolution::Overwrite),
    )
    .unwrap()
    .book
    .unwrap();
    assert_eq!(recreated.source_path, path_to_client_string(&source));
    assert_eq!(recreated.source_hash, hash_file(&source).unwrap());

    fs::remove_file(&source).unwrap();
    assert!(switch_book_content_mode_impl(&storage, &tasks, "book".to_string(), true, None).is_err());
    assert!(!storage.library_book("book").unwrap().editable);
    write_minimal_epub_file(&source, "Referenced Mode", "restored");
    switch_book_content_mode_impl(&storage, &tasks, "book".to_string(), true, None).unwrap();
    fs::write(&chapter, r#"<html><body><p>preserved</p></body></html>"#).unwrap();
    mark_library_book_content_updated(&storage, "book").unwrap();
    fs::remove_file(&source).unwrap();
    fs::remove_dir(&source_dir).unwrap();
    fs::write(&source_dir, b"not a directory").unwrap();
    assert!(
        switch_book_content_mode_impl(
            &storage,
            &tasks,
            "book".to_string(),
            false,
            Some(BookModeSwitchResolution::Overwrite),
        )
        .is_err()
    );
    assert!(storage.library_book("book").unwrap().editable);
    assert_eq!(
        fs::read_to_string(chapter).unwrap(),
        r#"<html><body><p>preserved</p></body></html>"#
    );
    assert!(!source.exists());

    let _ = fs::remove_dir_all(root);
}

#[test]
fn rejected_mode_switch_does_not_reuse_the_uncommitted_unpack_on_retry() {
    let root = temp_root("flow-reader-rejected-enable");
    let mut book = test_library_book(BookSourceFormat::Epub);
    book.editable = false;
    let storage = test_storage_with_book(&root, book);
    let dir = storage.book_dir("book");
    let source = dir.join(BOOK_FILE);
    write_minimal_epub_file(&source, "Book", "first body");
    let path = library_path(&root).unwrap();
    fs::create_dir(&path).unwrap();
    let tasks = TaskService::default();
    assert!(switch_book_content_mode_impl(&storage, &tasks, "book".into(), true, None).is_err());
    assert!(!storage.library_book("book").unwrap().editable);

    fs::remove_dir(path).unwrap();
    write_minimal_epub_file(&source, "Book", "current body");
    switch_book_content_mode_impl(&storage, &tasks, "book".into(), true, None).unwrap();
    let body = fs::read_to_string(dir.join(UNPACKED_DIR).join("OEBPS/chapter.xhtml")).unwrap();
    assert!(body.contains("current body"));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn mode_switch_with_unreadable_state_keeps_the_previous_publication() {
    let root = temp_root("flow-reader-mode-state-error");
    let storage = test_storage_with_book(&root, test_library_book(BookSourceFormat::Epub));
    let dir = storage.book_dir("book");
    write_minimal_unpacked_package(&dir.join(UNPACKED_DIR), "working copy");
    fs::write(dir.join(STATE_FILE), b"{").unwrap();
    storage.mark_library_dirty();
    storage.flush_content_dirty().unwrap();

    let result = switch_book_content_mode_impl(
        &storage,
        &TaskService::default(),
        "book".into(),
        false,
        Some(BookModeSwitchResolution::Overwrite),
    );
    assert!(result.is_err());
    assert!(storage.library_book("book").unwrap().editable);
    assert!(test_storage_from_disk(&root).library_book("book").unwrap().editable);
    assert!(dir.join(UNPACKED_DIR).join("OEBPS/content.opf").exists());
    assert!(!dir.join(BOOK_FILE).exists());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn mode_switch_restores_source_unpacked_and_book_when_library_flush_fails() {
    for resolution in [BookModeSwitchResolution::Overwrite, BookModeSwitchResolution::Adopt] {
        let root = temp_root("flow-reader-mode-rollback-test");
        let source = root.join("defined.epub");
        write_minimal_epub_file(&source, "Rollback", "original");
        let original_source = fs::read(&source).unwrap();

        let mut book = test_library_book(BookSourceFormat::Epub);
        book.source_storage = SourceStorage::Referenced;
        book.source_path = source.clone();
        book.source_hash = hash_file(&source).unwrap();
        book.source_revision = 1;
        book.revision = 2;
        book.content_edited_at = Some(10);
        let original_book = book.clone();
        let storage = test_storage_with_book(&root, book);
        let unpacked = storage.book_dir("book").join(UNPACKED_DIR);
        write_minimal_unpacked_package(&unpacked, "edited");
        let unpacked_opf = unpacked.join("OEBPS/content.opf");
        let original_unpacked_opf = fs::read(&unpacked_opf).unwrap();
        fs::create_dir_all(library_path(&root).unwrap()).unwrap();

        assert!(
            switch_book_content_mode_impl(
                &storage,
                &TaskService::default(),
                "book".to_string(),
                false,
                Some(resolution),
            )
            .is_err()
        );

        let restored = storage.stored_book("book").unwrap();
        assert!(restored.editable);
        assert_eq!(restored.source_hash, original_book.source_hash);
        assert_eq!(restored.source_revision, original_book.source_revision);
        assert_eq!(restored.revision, original_book.revision);
        assert_eq!(fs::read(&source).unwrap(), original_source);
        assert_eq!(fs::read(unpacked_opf).unwrap(), original_unpacked_opf);

        let _ = fs::remove_dir_all(root);
    }
}

#[test]
fn importing_the_latest_managed_epub_export_adopts_it_without_losing_editable_content() {
    let root = temp_root("flow-reader-epub-export-adoption-test");
    let source = root.join("original.epub");
    write_minimal_epub_file(&source, "Export Adoption", "original");
    let storage = test_storage_with_books(&root, Vec::new());
    storage.inner.state.lock().unwrap().settings["defaultEpubMode"] = json!("unpacked");
    let tasks = TaskService::default();
    let imported = import_single_epub_for_test(&storage, &source).unwrap();

    let stored = storage.stored_book(&imported.id).unwrap();
    get_book_reader_source_impl(&storage, &tasks, &stored).unwrap();
    let unpacked_chapter = storage
        .book_dir(&imported.id)
        .join(UNPACKED_DIR)
        .join("OEBPS/chapter.xhtml");
    let edited_content = r#"<html xmlns="http://www.w3.org/1999/xhtml"><body><p>edited export</p></body></html>"#;
    fs::write(&unpacked_chapter, edited_content).unwrap();
    let edited = mark_library_book_content_updated(&storage, &imported.id)
        .unwrap()
        .unwrap();
    let exported_path = root.join("exported-copy.epub");
    let exported = export_book_impl(
        &storage,
        imported.id.clone(),
        BookExportFormat::Epub,
        exported_path.clone(),
    )
    .unwrap()
    .unwrap();
    let exported_hash = hash_file(&exported_path).unwrap();

    let adopted = import_single_epub_for_test(&storage, &exported_path).unwrap();

    assert_eq!(adopted.id, imported.id);
    assert_eq!(adopted.revision, edited.revision);
    assert!(adopted.source_revision > edited.source_revision);
    assert_eq!(adopted.latest_export_revision, Some(exported.revision));
    assert_eq!(adopted.latest_export_hash.as_deref(), Some(exported_hash.as_str()));
    assert_eq!(adopted.source_hash, exported_hash);
    assert_eq!(
        hash_file(&storage.book_dir(&imported.id).join(BOOK_FILE)).unwrap(),
        exported_hash
    );
    assert_eq!(fs::read_to_string(unpacked_chapter).unwrap(), edited_content);

    let _ = fs::remove_dir_all(root);
}

#[test]
fn imported_content_repair_marks_epub_export_dirty() {
    let root = std::env::temp_dir().join(format!("flow-reader-import-repair-dirty-test-{}", std::process::id()));
    let mut book = test_library_book(BookSourceFormat::Epub);
    book.word_count = Some(100);
    let storage = test_storage_with_book(&root, book);

    let updated = mark_library_book_content_updated(&storage, "book")
        .unwrap()
        .expect("library book should be updated");

    assert_eq!(updated.word_count, None);
    assert_eq!(storage.library_book("book").unwrap().word_count, None);
    assert_eq!(updated.revision, 2);
    assert!(updated.content_edited_at.is_some());

    let _ = fs::remove_dir_all(root);
}

#[test]
fn existing_original_sources_can_be_revealed_in_any_storage_mode() {
    let root = std::env::temp_dir().join(format!("flow-reader-reveal-source-test-{}", std::process::id()));
    fs::create_dir_all(&root).unwrap();
    let source = root.join("source.epub");
    fs::write(&source, b"source").unwrap();

    let mut book = test_library_book(BookSourceFormat::Epub);
    book.source_path = source.clone();
    assert_eq!(revealable_book_source_path(&book), Some(source.as_path()));

    book.source_storage = SourceStorage::Referenced;
    assert_eq!(revealable_book_source_path(&book), Some(source.as_path()));

    fs::remove_file(&source).unwrap();
    assert!(revealable_book_source_path(&book).is_none());
    fs::remove_dir_all(&root).unwrap();
}

fn test_library_book(source_format: BookSourceFormat) -> StoredBook {
    StoredBook {
        id: "book".to_string(),
        scope: BookScope::Library,
        name: "book.txt".to_string(),
        size: 1,
        reading_status: None::<ReadingStatus>,
        source_format,
        generated_cover: source_format == BookSourceFormat::Txt,
        content_edited_at: None,
        word_count: None,
        source_hash: "hash".to_string(),
        archive_fingerprint: None,
        source_revision: 1,
        revision: 1,
        latest_export_revision: None,
        latest_export_hash: None,
        content_mode: BookContentMode::Normal,
        editable: true,
        source_storage: SourceStorage::Managed,
        source_path: "book.txt".into(),
        metadata: empty_object(),
        created_at: 1,
        updated_at: None,
        last_read_at: None,
        cfi: None,
        percentage: None,
        tag_ids: Vec::new(),
    }
}
