use crate::storage_activity::StorageAccess;

use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, mpsc},
    time::Instant,
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{State, ipc::Channel};

use crate::{
    diagnostics,
    file_manager::{open_directory_in_file_manager, reveal_file_in_file_manager},
    tasks::{TaskPriority, TaskService},
};

use super::model::ReadingStatus;
use super::*;

pub(super) fn clean_tag_name(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn same_tag_name(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

pub(super) fn revealable_book_source_path(book: &StoredBook) -> Option<&Path> {
    book.source_path.is_file().then_some(book.source_path.as_path())
}

fn tag_id(created_at: u64) -> String {
    format!("tag-{created_at}")
}

pub(super) fn next_tag_id(tags: &[LibraryTagRecord], created_at: u64) -> String {
    let base_id = tag_id(created_at);
    if !tags.iter().any(|tag| tag.id == base_id) {
        return base_id;
    }

    let mut suffix = 2;
    loop {
        let id = format!("{base_id}-{suffix}");
        if !tags.iter().any(|tag| tag.id == id) {
            return id;
        }
        suffix += 1;
    }
}

#[tauri::command]
pub fn list_books(storage: StorageAccess<'_, AppStorage>) -> Result<Vec<BookRecord>, String> {
    let state = storage.lock_state()?;
    Ok(state
        .library
        .books
        .iter()
        .filter(|book| book.scope == BookScope::Library)
        .map(|book| storage.compose_book_summary(book))
        .collect())
}

#[tauri::command]
pub fn list_tags(storage: StorageAccess<'_, AppStorage>) -> Result<Vec<LibraryTagRecord>, String> {
    let state = storage.lock_state()?;

    Ok(state.library.tags.clone())
}

#[tauri::command]
pub fn get_library_pins(storage: StorageAccess<'_, AppStorage>) -> Result<LibraryPins, String> {
    let state = storage.lock_state()?;
    Ok(state.library.pins.clone())
}

#[tauri::command]
pub fn get_recent_book_ids(storage: StorageAccess<'_, AppStorage>) -> Result<Vec<String>, String> {
    let state = storage.lock_state()?;
    Ok(state.library.recent_book_ids.clone())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LibraryPinKind {
    Author,
    Tag,
}

#[tauri::command]
pub fn update_library_pin(
    storage: StorageAccess<'_, AppStorage>,
    kind: LibraryPinKind,
    id: String,
    pinned: bool,
) -> Result<LibraryPins, String> {
    let mut writer = storage.writer()?;
    let state = writer.state()?;
    let library = &state.library;
    let mut pins = library.pins.clone();
    let (items, value) = match kind {
        LibraryPinKind::Author => {
            let author = clean_tag_name(&id);
            if pinned
                && !library
                    .books
                    .iter()
                    .filter(|book| book.scope == BookScope::Library)
                    .filter_map(library_book_author)
                    .any(|candidate| candidate == author)
            {
                return Ok(pins);
            }
            (&mut pins.authors, author)
        }
        LibraryPinKind::Tag => {
            let tag_id = id.trim().to_string();
            if pinned && !library.tags.iter().any(|tag| tag.id == tag_id) {
                return Ok(pins);
            }
            (&mut pins.tag_ids, tag_id)
        }
    };
    if value.is_empty() {
        return Ok(pins);
    }
    items.retain(|item| item != &value);
    if pinned {
        items.insert(0, value);
    }
    if pins == library.pins {
        return Ok(pins);
    }
    drop(state);
    writer.commit(|library| {
        library.pins = pins.clone();
        Ok(pins)
    })
}

#[tauri::command]
pub fn create_tag(storage: StorageAccess<'_, AppStorage>, name: String) -> Result<Option<LibraryTagRecord>, String> {
    let name = clean_tag_name(&name);
    if name.is_empty() {
        return Ok(None);
    }

    let mut writer = storage.writer()?;
    if let Some(tag) = writer
        .state()?
        .library
        .tags
        .iter()
        .find(|tag| same_tag_name(&tag.name, &name))
    {
        return Ok(Some(tag.clone()));
    }
    writer.commit(|library| {
        let created_at = now_ms();
        let id = next_tag_id(&library.tags, created_at);

        let tag = LibraryTagRecord {
            id,
            name,
            created_at,
            updated_at: None,
        };
        library.tags.push(tag.clone());
        Ok(Some(tag))
    })
}

#[tauri::command]
pub fn update_tag(
    storage: StorageAccess<'_, AppStorage>,
    id: String,
    name: String,
) -> Result<Option<LibraryTagRecord>, String> {
    let name = clean_tag_name(&name);
    if name.is_empty() {
        return Ok(None);
    }

    let mut writer = storage.writer()?;
    let state = writer.state()?;
    let tags = &state.library.tags;
    if tags.iter().any(|tag| tag.id != id && same_tag_name(&tag.name, &name)) {
        return Ok(None);
    }
    let Some(index) = tags.iter().position(|tag| tag.id == id) else {
        return Ok(None);
    };
    drop(state);
    writer.commit(|library| {
        let tag = &mut library.tags[index];
        tag.name = name;
        tag.updated_at = Some(now_ms());
        Ok(Some(tag.clone()))
    })
}

pub(super) fn delete_tags_impl(storage: &AppStorage, ids: Vec<String>) -> Result<Vec<BookRecord>, String> {
    let ids = ids.into_iter().filter(|id| !id.is_empty()).collect::<HashSet<_>>();
    if ids.is_empty() {
        return Ok(Vec::new());
    }

    let mut books = Vec::new();
    storage.writer()?.commit(|library| {
        library.tags.retain(|tag| !ids.contains(&tag.id));
        let updated_at = now_ms();
        for book in &mut library.books {
            if book.scope != BookScope::Library {
                continue;
            }
            let previous_len = book.tag_ids.len();
            book.tag_ids.retain(|tag_id| !ids.contains(tag_id));
            if book.tag_ids.len() != previous_len {
                book.updated_at = Some(updated_at);
                books.push(storage.compose_book_summary(book));
            }
        }
        library.pins.tag_ids.retain(|tag_id| !ids.contains(tag_id));
        Ok(books)
    })
}

#[tauri::command]
pub fn delete_tags(storage: StorageAccess<'_, AppStorage>, ids: Vec<String>) -> Result<Vec<BookRecord>, String> {
    delete_tags_impl(&storage, ids)
}

#[derive(Debug, Serialize)]
pub struct TagMergeResult {
    pub(super) tag: LibraryTagRecord,
    pub(super) books: Vec<BookRecord>,
}

pub(super) fn merge_tags_impl(
    storage: &AppStorage,
    ids: Vec<String>,
    target_id: Option<String>,
    target_name: Option<String>,
) -> Result<TagMergeResult, String> {
    let source_ids = ids.into_iter().filter(|id| !id.is_empty()).collect::<HashSet<_>>();
    if source_ids.len() < 2 {
        return Err("at least two tags are required".to_string());
    }

    let mut books = Vec::new();
    storage.writer()?.commit(|library| {
        let existing_ids = library.tags.iter().map(|tag| &tag.id).collect::<HashSet<_>>();
        if source_ids.iter().any(|id| !existing_ids.contains(id)) {
            return Err("selected tag does not exist".to_string());
        }

        let target = if let Some(target_id) = target_id {
            if !source_ids.contains(&target_id) {
                return Err("merge target must be selected".to_string());
            }
            library
                .tags
                .iter()
                .find(|tag| tag.id == target_id)
                .cloned()
                .ok_or_else(|| "merge target does not exist".to_string())?
        } else {
            let name = clean_tag_name(target_name.as_deref().unwrap_or_default());
            if name.is_empty() {
                return Err("merge target name is required".to_string());
            }
            if let Some(existing) = library.tags.iter().find(|tag| same_tag_name(&tag.name, &name)).cloned() {
                if !source_ids.contains(&existing.id) {
                    return Err("merge target name already exists".to_string());
                }
                existing
            } else {
                let created_at = now_ms();
                let tag = LibraryTagRecord {
                    id: next_tag_id(&library.tags, created_at),
                    name,
                    created_at,
                    updated_at: None,
                };
                library.tags.push(tag.clone());
                tag
            }
        };

        let updated_at = now_ms();
        for book in &mut library.books {
            if book.scope != BookScope::Library {
                continue;
            }
            if !book.tag_ids.iter().any(|tag_id| source_ids.contains(tag_id)) {
                continue;
            }
            let previous_tag_ids = book.tag_ids.clone();
            book.tag_ids.retain(|tag_id| !source_ids.contains(tag_id));
            book.tag_ids.push(target.id.clone());
            if book.tag_ids == previous_tag_ids {
                continue;
            }
            book.updated_at = Some(updated_at);
            books.push(storage.compose_book_summary(book));
        }

        let pinned = library.pins.tag_ids.iter().any(|tag_id| source_ids.contains(tag_id));
        library.pins.tag_ids.retain(|tag_id| !source_ids.contains(tag_id));
        if pinned {
            library.pins.tag_ids.insert(0, target.id.clone());
        }
        library
            .tags
            .retain(|tag| !source_ids.contains(&tag.id) || tag.id == target.id);
        Ok(TagMergeResult { tag: target, books })
    })
}

#[tauri::command]
pub fn merge_tags(
    storage: StorageAccess<'_, AppStorage>,
    ids: Vec<String>,
    target_id: Option<String>,
    target_name: Option<String>,
) -> Result<TagMergeResult, String> {
    merge_tags_impl(&storage, ids, target_id, target_name)
}

#[tauri::command]
pub fn update_book_tags(
    storage: StorageAccess<'_, AppStorage>,
    ids: Vec<String>,
    add_tag_ids: Vec<String>,
    remove_tag_ids: Vec<String>,
) -> Result<Vec<BookRecord>, String> {
    let id_set = ids.into_iter().collect::<std::collections::HashSet<_>>();
    let add_tag_ids = add_tag_ids
        .into_iter()
        .filter(|tag_id| !tag_id.is_empty())
        .collect::<Vec<_>>();
    let remove_tag_ids = remove_tag_ids
        .into_iter()
        .filter(|tag_id| !tag_id.is_empty())
        .collect::<std::collections::HashSet<_>>();

    let mut books = Vec::new();
    storage.writer()?.commit_if_changed(|library| {
        let existing_tags = library
            .tags
            .iter()
            .map(|tag| tag.id.clone())
            .collect::<std::collections::HashSet<_>>();
        let updated_at = now_ms();
        for book in &mut library.books {
            if book.scope != BookScope::Library || !id_set.contains(&book.id) {
                continue;
            }

            let previous_tag_ids = book.tag_ids.clone();
            book.tag_ids.retain(|tag_id| !remove_tag_ids.contains(tag_id));
            let mut assigned_tags = book.tag_ids.iter().cloned().collect::<HashSet<_>>();
            for tag_id in &add_tag_ids {
                if existing_tags.contains(tag_id) && assigned_tags.insert(tag_id.clone()) {
                    book.tag_ids.push(tag_id.clone());
                }
            }
            if book.tag_ids != previous_tag_ids {
                book.updated_at = Some(updated_at);
                books.push(storage.compose_book_summary(book));
            }
        }
        let changed = !books.is_empty();
        Ok((books, changed))
    })
}

#[tauri::command]
pub fn update_book_reading_status(
    storage: StorageAccess<'_, AppStorage>,
    ids: Vec<String>,
    reading_status: Option<ReadingStatus>,
) -> Result<(), String> {
    let id_set = ids.into_iter().collect::<std::collections::HashSet<_>>();

    let mut writer = storage.writer()?;
    let needs_update = |book: &StoredBook| {
        book.scope == BookScope::Library && id_set.contains(&book.id) && book.reading_status != reading_status
    };
    if !writer.state()?.library.books.iter().any(needs_update) {
        return Ok(());
    }
    writer.commit(|library| {
        let updated_at = now_ms();
        for book in &mut library.books {
            if needs_update(book) {
                book.reading_status = reading_status.clone();
                book.updated_at = Some(updated_at);
            }
        }
        Ok(())
    })
}

#[tauri::command]
pub fn get_book(storage: StorageAccess<'_, AppStorage>, id: String) -> Result<Option<BookRecord>, String> {
    get_book_impl(&storage, id)
}

pub(super) fn get_book_impl(storage: &AppStorage, id: String) -> Result<Option<BookRecord>, String> {
    // Checkpoints use the same lock: do not publish a summary read before a newer write.
    let writer = storage.writer()?;
    let mut state = writer.state()?;
    let Some(book) = state.library.books.iter_mut().find(|book| book.id == id) else {
        return Ok(None);
    };
    let record = storage.compose_book(book)?;
    if book.cfi != record.cfi
        || book.percentage != record.percentage
        || book.updated_at != record.updated_at
        || book.last_read_at != record.last_read_at
    {
        book.cfi = record.cfi.clone();
        book.percentage = record.percentage;
        book.updated_at = record.updated_at;
        book.last_read_at = record.last_read_at;
        state.library_dirty = true;
    }
    Ok(Some(record))
}

#[tauri::command(async)]
pub fn open_book_directory(storage: StorageAccess<'_, AppStorage>, id: String) -> Result<(), String> {
    let path = {
        let state = storage.lock_state()?;

        if !state
            .library
            .books
            .iter()
            .any(|book| book.id == id && book.scope == BookScope::Library)
        {
            return Err("book not found".to_string());
        }

        storage.book_dir(&id)
    };

    if !path.is_dir() {
        return Err(format!("book directory does not exist: {}", path.display()));
    }

    open_directory_in_file_manager(&path)
}

#[tauri::command(async)]
pub fn reveal_book_source(storage: StorageAccess<'_, AppStorage>, id: String) -> Result<bool, String> {
    let path = {
        let state = storage.lock_state()?;
        let Some(book) = state
            .library
            .books
            .iter()
            .find(|book| book.id == id && book.scope == BookScope::Library)
        else {
            return Ok(false);
        };

        revealable_book_source_path(book).map(Path::to_path_buf)
    };

    let Some(path) = path else {
        return Ok(false);
    };
    reveal_file_in_file_manager(&path)?;
    Ok(true)
}

#[tauri::command(async)]
pub fn reveal_exported_file(path: String) -> Result<(), String> {
    let path = PathBuf::from(path);
    if !path.is_absolute() {
        return Err("exported file path must be absolute".to_string());
    }
    if !path.is_file() {
        return Err(format!("exported file does not exist: {}", path.display()));
    }
    reveal_file_in_file_manager(&path)
}

#[tauri::command(async)]
pub fn list_covers(
    storage: StorageAccess<'_, AppStorage>,
    ids: Option<Vec<String>>,
) -> Result<Vec<CoverRecord>, String> {
    let ids = {
        let state = storage.lock_state()?;
        match ids {
            Some(ids) => {
                let requested = ids.into_iter().collect::<HashSet<_>>();
                state
                    .library
                    .books
                    .iter()
                    .filter(|book| book.scope == BookScope::Library && requested.contains(&book.id))
                    .map(|book| book.id.clone())
                    .collect::<Vec<_>>()
            }
            None => state
                .library
                .books
                .iter()
                .filter(|book| book.scope == BookScope::Library)
                .map(|book| book.id.clone())
                .collect::<Vec<_>>(),
        }
    };

    ids.into_iter().map(|id| read_cover_record(&storage, id)).collect()
}

#[tauri::command]
pub async fn import_epub_paths(
    storage: StorageAccess<'_, AppStorage>,
    tasks: State<'_, TaskService>,
    paths: Vec<String>,
    on_progress: Channel<BookImportProgress>,
) -> Result<BookImportResult, String> {
    let storage = (*storage).clone();
    let tasks = (*tasks).clone();
    tauri::async_runtime::spawn_blocking(move || import_epub_paths_impl(&storage, &tasks, paths, Some(on_progress)))
        .await
        .map_err(|error| error.to_string())?
}

pub(super) fn import_epub_paths_impl(
    storage: &AppStorage,
    tasks: &TaskService,
    paths: Vec<String>,
    on_progress: Option<Channel<BookImportProgress>>,
) -> Result<BookImportResult, String> {
    let _import_guard = storage.lock_import()?;
    let started = Instant::now();
    let source_count = paths.len();
    let mut books = Vec::new();
    let mut failures = Vec::new();
    let mut skipped = Vec::new();
    let mut batch = ImportBatch::new(storage)?;

    let paths = paths
        .into_iter()
        .map(PathBuf::from)
        .filter(|path| is_epub_file(path))
        .collect::<Vec<_>>();
    let mut progress = BookImportProgressReporter::new(on_progress, paths.len());
    if !paths.is_empty() {
        check_import_library_writable(storage)?;
    }
    let prepare_window = tasks.io_writer_limit().clamp(1, 4);

    for chunk in paths.chunks(prepare_window) {
        let prepared = std::thread::scope(|scope| {
            let prepare_index = &batch.index;
            let handles = chunk
                .iter()
                .map(|path| {
                    scope.spawn(move || {
                        let bytes = fs::metadata(path).map(|metadata| metadata.len()).unwrap_or(0);
                        tasks.run_io_observed(storage.root(), bytes, TaskPriority::Foreground, || {
                            prepare_epub_import(storage, prepare_index, path)
                        })
                    })
                })
                .collect::<Vec<_>>();
            handles
                .into_iter()
                .map(|handle| {
                    handle
                        .join()
                        .unwrap_or_else(|_| Err("EPUB import prepare worker panicked".to_string()))
                })
                .collect::<Vec<_>>()
        });

        for (path, prepared) in chunk.iter().zip(prepared) {
            let result =
                prepared.and_then(|prepared| commit_prepared_epub_import(storage, tasks, prepared, &mut batch));
            match result {
                Ok(Some((book, added_to_library))) => {
                    if let Some(book) = progress.emit_success(storage, book, added_to_library) {
                        books.push(book);
                    }
                }
                Ok(None) => {
                    progress.emit_skip();
                    skipped.push(book_import_filename(path));
                }
                Err(error) => {
                    let failure = book_import_failure(path, error);
                    progress.emit_failure();
                    failures.push(failure);
                }
            }
        }
    }

    let library_save_failed = batch.commit(storage, tasks).is_err();

    let mut fields = vec![
        ("sources", source_count.to_string()),
        ("imported", progress.imported.to_string()),
        ("failed", failures.len().to_string()),
        ("skipped", skipped.len().to_string()),
    ];
    fields.extend(tasks.diagnostic_fields());
    diagnostics::record_timing("epub-import", started.elapsed(), &fields);
    Ok(BookImportResult {
        imported: progress.imported,
        books,
        failures,
        skipped,
        library_save_failed,
    })
}

fn book_import_failure(path: &Path, error: String) -> BookImportFailure {
    BookImportFailure {
        filename: book_import_filename(path),
        path: path.to_string_lossy().to_string(),
        error,
    }
}

fn book_import_filename(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| path.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn open_external_epub_paths(
    storage: StorageAccess<'_, AppStorage>,
    tasks: State<'_, TaskService>,
    paths: Vec<String>,
) -> Result<BookImportResult, String> {
    let storage = (*storage).clone();
    let tasks = (*tasks).clone();
    tauri::async_runtime::spawn_blocking(move || open_external_epub_paths_impl(&storage, &tasks, paths))
        .await
        .map_err(|error| error.to_string())?
}

pub(super) fn open_external_epub_paths_impl(
    storage: &AppStorage,
    tasks: &TaskService,
    paths: Vec<String>,
) -> Result<BookImportResult, String> {
    let _import_guard = storage.lock_import()?;
    let started = Instant::now();
    let source_count = paths.len();
    let mut books = Vec::new();
    let mut failures = Vec::new();
    let mut batch = ImportBatch::for_external(storage)?;

    for path in paths {
        let path = PathBuf::from(path);
        if !is_epub_file(&path) {
            continue;
        }

        let bytes = std::fs::metadata(&path).map(|metadata| metadata.len()).unwrap_or(0);
        match tasks.run_io_observed(storage.root(), bytes, TaskPriority::Foreground, || {
            open_external_epub_path_unflushed_impl(storage, &path, &mut batch)
        }) {
            Ok(book) => books.push(book),
            Err(error) => failures.push(book_import_failure(&path, error)),
        }
    }

    batch.commit(storage, tasks)?;

    let mut fields = vec![
        ("sources", source_count.to_string()),
        ("opened", books.len().to_string()),
        ("failed", failures.len().to_string()),
    ];
    fields.extend(tasks.diagnostic_fields());
    diagnostics::record_timing("epub-open-external", started.elapsed(), &fields);
    Ok(BookImportResult {
        imported: books.len(),
        books,
        failures,
        skipped: Vec::new(),
        library_save_failed: false,
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookImportFailure {
    pub path: String,
    pub filename: String,
    pub error: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookImportResult {
    pub imported: usize,
    pub books: Vec<BookRecord>,
    pub failures: Vec<BookImportFailure>,
    pub skipped: Vec<String>,
    pub library_save_failed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookImportProgress {
    total: usize,
    completed: usize,
    imported: usize,
    failed: usize,
    skipped: usize,
    book: Option<Arc<BookRecord>>,
    cover: Option<CoverRecord>,
    added_to_library: bool,
}

struct BookImportProgressReporter {
    channel: Option<Channel<BookImportProgress>>,
    total: usize,
    completed: usize,
    imported: usize,
    failed: usize,
    skipped: usize,
}

impl BookImportProgressReporter {
    fn new(channel: Option<Channel<BookImportProgress>>, total: usize) -> Self {
        Self {
            channel,
            total,
            completed: 0,
            imported: 0,
            failed: 0,
            skipped: 0,
        }
    }

    fn emit(
        &mut self,
        book: Option<BookRecord>,
        cover: Option<CoverRecord>,
        added_to_library: bool,
    ) -> Option<BookRecord> {
        let Some(channel) = &self.channel else {
            return book;
        };

        let book = book.map(Arc::new);
        let fallback = book.as_ref().map(Arc::clone);
        if channel
            .send(BookImportProgress {
                total: self.total,
                completed: self.completed,
                imported: self.imported,
                failed: self.failed,
                skipped: self.skipped,
                book,
                cover,
                added_to_library,
            })
            .is_err()
        {
            return fallback.and_then(|book| Arc::try_unwrap(book).ok());
        }
        None
    }

    fn emit_success(&mut self, storage: &AppStorage, book: BookRecord, added_to_library: bool) -> Option<BookRecord> {
        self.completed += 1;
        self.imported += 1;
        let cover = read_cover_record(storage, book.id.clone()).ok();
        self.emit(Some(book), cover, added_to_library)
    }

    fn emit_failure(&mut self) {
        self.completed += 1;
        self.failed += 1;
        let _ = self.emit(None, None, false);
    }

    fn emit_skip(&mut self) {
        self.completed += 1;
        self.skipped += 1;
        let _ = self.emit(None, None, false);
    }
}

#[tauri::command]
pub fn get_text_import_encodings() -> Vec<TextImportEncodingOption> {
    text_import_encoding_options()
}

#[tauri::command]
pub async fn preview_text_import_paths(
    storage: StorageAccess<'_, AppStorage>,
    tasks: State<'_, TaskService>,
    paths: Vec<String>,
    encodings: HashMap<String, String>,
) -> Result<Vec<TextImportPreview>, String> {
    let rules = Some(storage.text_import_rules()?);
    let storage = (*storage).clone();
    let tasks = (*tasks).clone();
    tauri::async_runtime::spawn_blocking(move || {
        preview_text_import_paths_impl(&storage, &tasks, paths, encodings, rules)
    })
    .await
    .map_err(|error| error.to_string())?
}

pub(super) fn preview_text_import_paths_impl(
    storage: &AppStorage,
    tasks: &TaskService,
    paths: Vec<String>,
    encodings: HashMap<String, String>,
    rules: Option<TextImportRulesInput>,
) -> Result<Vec<TextImportPreview>, String> {
    let started = Instant::now();
    let paths = paths
        .into_iter()
        .map(PathBuf::from)
        .filter(|path| is_txt_file(path))
        .collect::<Vec<_>>();
    let source_count = paths.len();
    let rules = rules.as_ref();
    let result = if paths.len() <= 1 {
        Ok(paths
            .iter()
            .map(|path| preview_text_import_path(storage, tasks, path, &encodings, rules))
            .collect::<Vec<_>>())
    } else {
        let queue = Arc::new(Mutex::new(paths.into_iter().enumerate().collect::<VecDeque<_>>()));
        let results = Arc::new(Mutex::new(
            std::iter::repeat_with(|| None)
                .take(
                    queue
                        .lock()
                        .map_err(|_| "text import queue lock poisoned".to_string())?
                        .len(),
                )
                .collect::<Vec<Option<TextImportPreview>>>(),
        ));
        let workers = text_import_prepare_worker_count(results.lock().unwrap().len());

        std::thread::scope(|scope| {
            for _ in 0..workers {
                let queue = Arc::clone(&queue);
                let results = Arc::clone(&results);
                let encodings = &encodings;
                scope.spawn(move || {
                    loop {
                        let item = queue.lock().ok().and_then(|mut queue| queue.pop_front());
                        let Some((index, path)) = item else {
                            break;
                        };
                        let preview = preview_text_import_path(storage, tasks, &path, encodings, rules);
                        if let Ok(mut results) = results.lock() {
                            results[index] = Some(preview);
                        }
                    }
                });
            }
        });

        results
            .lock()
            .map_err(|_| "text import results lock poisoned".to_string())?
            .iter_mut()
            .map(|result| {
                result
                    .take()
                    .ok_or_else(|| "text import preview worker did not produce a result".to_string())
            })
            .collect()
    };
    if let Ok(previews) = &result {
        let mut fields = vec![
            ("sources", source_count.to_string()),
            ("previews", previews.len().to_string()),
        ];
        fields.extend(tasks.diagnostic_fields());
        diagnostics::record_timing("txt-preview", started.elapsed(), &fields);
    }
    result
}

fn preview_text_import_path(
    storage: &AppStorage,
    tasks: &TaskService,
    path: &Path,
    encodings: &HashMap<String, String>,
    rules: Option<&TextImportRulesInput>,
) -> TextImportPreview {
    let key = path_to_client_string(path);
    let encoding = encodings.get(&key).map(String::as_str);
    let prepared = match prepare_text_import(storage, tasks, path, encoding, rules, false) {
        Ok(prepared) => prepared,
        Err(error) => return create_text_import_error_preview(path, error, rules),
    };
    if should_skip_prepared_text_import_preview(storage, &prepared).unwrap_or(false) {
        create_skipped_text_import_preview(&prepared)
    } else {
        tasks
            .run_cpu(TaskPriority::Foreground, || {
                Ok(create_text_import_preview_from_prepared(&prepared, rules))
            })
            .unwrap_or_else(|error| create_text_import_error_preview(path, error, rules))
    }
}

fn text_import_prepare_worker_count(file_count: usize) -> usize {
    file_count.clamp(1, 2)
}

#[tauri::command]
pub async fn import_text_paths(
    storage: StorageAccess<'_, AppStorage>,
    tasks: State<'_, TaskService>,
    imports: Vec<TextImportSelection>,
    copy_source_files: Option<bool>,
    on_progress: Channel<BookImportProgress>,
) -> Result<BookImportResult, String> {
    let rules = Some(storage.text_import_rules()?);
    let storage = (*storage).clone();
    let tasks = (*tasks).clone();
    tauri::async_runtime::spawn_blocking(move || {
        import_text_paths_impl(&storage, &tasks, imports, copy_source_files, rules, Some(on_progress))
    })
    .await
    .map_err(|error| error.to_string())?
}

pub(super) fn import_text_paths_impl(
    storage: &AppStorage,
    tasks: &TaskService,
    imports: Vec<TextImportSelection>,
    copy_source_files: Option<bool>,
    rules: Option<TextImportRulesInput>,
    on_progress: Option<Channel<BookImportProgress>>,
) -> Result<BookImportResult, String> {
    let _import_guard = storage.lock_import()?;
    let started = Instant::now();
    let source_count = imports.len();
    let copy_source_file = storage.should_copy_text_import(copy_source_files);
    let rules = rules.as_ref();
    let imports = imports
        .into_iter()
        .filter(|import| is_txt_file(Path::new(&import.path)))
        .collect::<Vec<_>>();
    if !imports.is_empty() {
        check_import_library_writable(storage)?;
    }
    let mut progress = BookImportProgressReporter::new(on_progress, imports.len());
    let mut batch = ImportBatch::new(storage)?;
    let mut state = TextImportBatchState {
        batch: &mut batch,
        progress: &mut progress,
    };
    let result = if imports.len() <= 1 {
        Ok(import_text_paths_direct(
            storage,
            tasks,
            imports,
            copy_source_file,
            rules,
            &mut state,
        ))
    } else {
        import_text_paths_with_pipeline(storage, tasks, imports, copy_source_file, rules, &mut state)
    };
    let library_save_failed = batch.commit(storage, tasks).is_err();
    let mut result = result?;
    result.library_save_failed = library_save_failed;

    let mut fields = vec![
        ("sources", source_count.to_string()),
        ("imported", progress.imported.to_string()),
        ("failed", result.failures.len().to_string()),
        ("skipped", result.skipped.len().to_string()),
    ];
    fields.extend(tasks.diagnostic_fields());
    diagnostics::record_timing("txt-import", started.elapsed(), &fields);
    Ok(result)
}

struct TextImportBatchState<'a> {
    batch: &'a mut ImportBatch,
    progress: &'a mut BookImportProgressReporter,
}

fn commit_prepared_text_selection(
    storage: &AppStorage,
    tasks: &TaskService,
    import: &TextImportSelection,
    prepared: PreparedTextSelection,
    rules: Option<&TextImportRulesInput>,
    state: &mut TextImportBatchState<'_>,
) -> Result<Option<(BookRecord, bool)>, BookImportFailure> {
    import_text_path_impl(storage, tasks, prepared, import, rules, state.batch)
        .map_err(|error| book_import_failure(Path::new(&import.path), error))
}

fn import_text_paths_direct(
    storage: &AppStorage,
    tasks: &TaskService,
    imports: Vec<TextImportSelection>,
    copy_source_file: bool,
    rules: Option<&TextImportRulesInput>,
    state: &mut TextImportBatchState<'_>,
) -> BookImportResult {
    let mut books = Vec::new();
    let mut failures = Vec::new();
    let mut skipped = Vec::new();
    for import in imports {
        let path = PathBuf::from(&import.path);
        let prepared = match prepare_text_selection(
            storage,
            tasks,
            &path,
            import.encoding.as_deref(),
            rules,
            copy_source_file,
        ) {
            Ok(prepared) => prepared,
            Err(error) => {
                let failure = book_import_failure(&path, error);
                state.progress.emit_failure();
                failures.push(failure);
                continue;
            }
        };
        let result = match commit_prepared_text_selection(storage, tasks, &import, prepared, rules, state) {
            Ok(result) => result,
            Err(failure) => {
                state.progress.emit_failure();
                failures.push(failure);
                continue;
            }
        };
        let Some((book, added_to_library)) = result else {
            state.progress.emit_skip();
            skipped.push(book_import_filename(&path));
            continue;
        };
        if let Some(book) = state.progress.emit_success(storage, book, added_to_library) {
            books.push(book);
        }
    }
    BookImportResult {
        imported: state.progress.imported,
        books,
        failures,
        skipped,
        library_save_failed: false,
    }
}

struct TextImportPrepareMessage {
    index: usize,
    import: TextImportSelection,
    prepared: Result<PreparedTextSelection, String>,
}

fn import_text_paths_with_pipeline(
    storage: &AppStorage,
    tasks: &TaskService,
    imports: Vec<TextImportSelection>,
    copy_source_file: bool,
    rules: Option<&TextImportRulesInput>,
    state: &mut TextImportBatchState<'_>,
) -> Result<BookImportResult, String> {
    let queue = Arc::new(Mutex::new(imports.into_iter().enumerate().collect::<VecDeque<_>>()));
    let result_len = queue
        .lock()
        .map_err(|_| "text import queue lock poisoned".to_string())?
        .len();
    let workers = text_import_prepare_worker_count(result_len);
    let (sender, receiver) = mpsc::sync_channel::<TextImportPrepareMessage>(0);
    let mut books = std::iter::repeat_with(|| None)
        .take(result_len)
        .collect::<Vec<Option<BookRecord>>>();
    let mut failures = Vec::new();
    let mut skipped = Vec::new();
    std::thread::scope(|scope| -> Result<(), String> {
        for _ in 0..workers {
            let queue = Arc::clone(&queue);
            let sender = sender.clone();
            scope.spawn(move || {
                loop {
                    let item = queue.lock().ok().and_then(|mut queue| queue.pop_front());
                    let Some((index, import)) = item else {
                        break;
                    };
                    let path = PathBuf::from(&import.path);
                    let prepared = prepare_text_selection(
                        storage,
                        tasks,
                        &path,
                        import.encoding.as_deref(),
                        rules,
                        copy_source_file,
                    );
                    storage.begin_text_import_prepared_handoff();
                    if sender
                        .send(TextImportPrepareMessage {
                            index,
                            import,
                            prepared,
                        })
                        .is_err()
                    {
                        storage.end_text_import_prepared_handoff();
                        break;
                    }
                }
            });
        }
        drop(sender);

        for _ in 0..result_len {
            let message = receiver
                .recv()
                .map_err(|_| "text import prepare worker stopped before completing".to_string())?;
            match message.prepared {
                Ok(prepared) => {
                    let result =
                        commit_prepared_text_selection(storage, tasks, &message.import, prepared, rules, state);
                    storage.end_text_import_prepared_handoff();
                    match result {
                        Ok(Some((book, added_to_library))) => {
                            books[message.index] = state.progress.emit_success(storage, book, added_to_library);
                        }
                        Ok(None) => {
                            state.progress.emit_skip();
                            skipped.push(book_import_filename(Path::new(&message.import.path)));
                        }
                        Err(failure) => {
                            state.progress.emit_failure();
                            failures.push(failure);
                        }
                    }
                }
                Err(error) => {
                    storage.end_text_import_prepared_handoff();
                    let failure = book_import_failure(Path::new(&message.import.path), error);
                    state.progress.emit_failure();
                    failures.push(failure);
                }
            }
        }

        Ok(())
    })?;
    let books = books.into_iter().flatten().collect::<Vec<_>>();
    Ok(BookImportResult {
        imported: state.progress.imported,
        books,
        failures,
        skipped,
        library_save_failed: false,
    })
}

// Check current access without rewriting the library or reserving access for the batch.
fn check_import_library_writable(storage: &AppStorage) -> Result<(), String> {
    let path = library_path(storage.root())?;
    let check = || -> io::Result<()> {
        match fs::OpenOptions::new().write(true).open(&path) {
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        fs::create_dir_all(storage.root())?;
        let probe = import_work_path(storage.root(), "import-check", "library");
        let file = fs::OpenOptions::new().write(true).create_new(true).open(&probe)?;
        drop(file);
        fs::remove_file(probe)
    };
    check().map_err(|error| format!("Cannot access library storage for import ({}): {error}", path.display()))
}

#[tauri::command]
pub async fn get_book_reader_source(
    storage: StorageAccess<'_, AppStorage>,
    tasks: State<'_, TaskService>,
    id: String,
) -> Result<BookReaderSource, String> {
    let storage = (*storage).clone();
    let tasks = (*tasks).clone();
    tauri::async_runtime::spawn_blocking(move || {
        tasks.run_book_exclusive(&id, TaskPriority::Foreground, || {
            let book = storage.stored_book(&id)?;
            let source = get_book_reader_source_impl(&storage, &tasks, &book)?;
            if let Err(error) = storage.set_derived_cache_active(&id, true) {
                storage.release_archive_resource(&id);
                return Err(error);
            }
            Ok(source)
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn check_book_content_mode_switch(
    storage: StorageAccess<'_, AppStorage>,
    id: String,
    editable: bool,
) -> Result<Option<BookModeSwitchConflict>, String> {
    let storage = (*storage).clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _import_guard = storage.lock_import()?;
        check_book_content_mode_switch_impl(&storage, id, editable)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn switch_book_content_mode(
    storage: StorageAccess<'_, AppStorage>,
    tasks: State<'_, TaskService>,
    id: String,
    editable: bool,
    resolution: Option<BookModeSwitchResolution>,
) -> Result<BookModeSwitchResult, String> {
    let storage = (*storage).clone();
    let tasks = (*tasks).clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _import_guard = storage.lock_import()?;
        tasks.run_book_exclusive(&id, TaskPriority::Critical, || {
            switch_book_content_mode_impl(&storage, &tasks, id.clone(), editable, resolution)
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn check_book_source_statuses(
    storage: StorageAccess<'_, AppStorage>,
    ids: Vec<String>,
) -> Result<Vec<BookSourceStatusRecord>, String> {
    let storage = (*storage).clone();
    tauri::async_runtime::spawn_blocking(move || check_book_source_statuses_impl(&storage, ids))
        .await
        .map_err(|error| error.to_string())?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookSearchRequest {
    id: String,
    on_started: tauri::ipc::JavaScriptChannelId,
}

#[derive(Deserialize)]
pub struct BookSearchQuery {
    keyword: String,
    limit: Option<usize>,
    positions: Option<Vec<(usize, usize)>>,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum BookSearchResponse {
    Results(Vec<SearchTextResult>),
    Excerpts(Vec<String>),
}

#[tauri::command]
pub async fn search_book_text(
    storage: StorageAccess<'_, AppStorage>,
    tasks: State<'_, TaskService>,
    webview: tauri::Webview,
    id: String,
    query: BookSearchQuery,
    request: Option<BookSearchRequest>,
) -> Result<BookSearchResponse, String> {
    let request = request
        .map(|input| {
            let request = webview.state::<SearchRequests>().start(input.id)?;
            // Acknowledge registration before accepting cancellation, even if IPC delivery is reordered.
            input
                .on_started
                .channel_on(webview.clone())
                .send(())
                .map_err(|error| error.to_string())?;
            Ok::<_, String>(request)
        })
        .transpose()?;
    let storage = (*storage).clone();
    let tasks = (*tasks).clone();
    tauri::async_runtime::spawn_blocking(move || {
        if request.as_ref().is_some_and(|request| request.cancelled()) {
            return Ok(BookSearchResponse::Results(Vec::new()));
        }
        let book = storage.stored_book(&id)?;
        let cache = load_or_build_search_text_cache(&storage, &tasks, &book)?;
        if let Some(positions) = query.positions {
            let keyword_len = query.keyword.trim().chars().count().max(1);
            return Ok(BookSearchResponse::Excerpts(
                positions
                    .into_iter()
                    .map(|(section, offset)| {
                        let Ok(index) = cache
                            .sections
                            .binary_search_by_key(&section, |entry| entry.section_index)
                        else {
                            return String::new();
                        };
                        super::search::search_text_excerpt(&cache.sections[index].text, offset, keyword_len)
                    })
                    .collect(),
            ));
        }
        Ok(BookSearchResponse::Results(match request {
            Some(request) => {
                search_text_in_cache_cancellable(&cache, &query.keyword, query.limit, || request.cancelled())
            }
            None => search_text_in_cache(&cache, &query.keyword, query.limit),
        }))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn cancel_book_text_search(requests: State<'_, SearchRequests>, request_id: String) -> Result<(), String> {
    requests.cancel(&request_id)
}

#[tauri::command]
pub async fn get_book_word_count(
    storage: StorageAccess<'_, AppStorage>,
    tasks: State<'_, TaskService>,
    id: String,
) -> Result<u64, String> {
    let storage = (*storage).clone();
    let tasks = (*tasks).clone();
    tauri::async_runtime::spawn_blocking(move || get_or_compute_book_word_count(&storage, &tasks, &id))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn load_book_image_index(
    storage: StorageAccess<'_, AppStorage>,
    tasks: State<'_, TaskService>,
    id: String,
) -> Result<Arc<ImageIndexCache>, String> {
    let storage = (*storage).clone();
    let tasks = (*tasks).clone();
    tauri::async_runtime::spawn_blocking(move || {
        let book = storage.stored_book(&id)?;
        if book.source_format == BookSourceFormat::Txt {
            return Ok(Arc::new(ImageIndexCache {
                version: IMAGE_INDEX_CACHE_VERSION,
                source_revision: book.source_revision,
                revision: book.revision,
                sections: Vec::new(),
            }));
        }
        load_or_build_image_index_cache(&storage, &tasks, &book)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn release_book_reader_cache(
    storage: StorageAccess<'_, AppStorage>,
    tasks: State<'_, TaskService>,
    id: String,
) -> Result<(), String> {
    let storage = (*storage).clone();
    let tasks = (*tasks).clone();
    tauri::async_runtime::spawn_blocking(move || {
        tasks.run_book_exclusive(&id, TaskPriority::Critical, || {
            let result = storage.set_derived_cache_active(&id, false);
            storage.release_archive_resource(&id);
            result
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn clear_book_caches(
    storage: StorageAccess<'_, AppStorage>,
    tasks: State<'_, TaskService>,
    discard_unexported_edits: bool,
    preserved_unpacked_book_ids: Vec<String>,
    on_progress: Channel<BookCacheClearProgress>,
) -> Result<Vec<BookRecord>, String> {
    let storage = (*storage).clone();
    let tasks = (*tasks).clone();
    tauri::async_runtime::spawn_blocking(move || {
        let preserved_unpacked_book_ids = preserved_unpacked_book_ids.into_iter().collect::<HashSet<_>>();
        clear_book_caches_impl(
            &storage,
            &tasks,
            discard_unexported_edits,
            preserved_unpacked_book_ids,
            |completed, total| {
                let _ = on_progress.send(BookCacheClearProgress { completed, total });
            },
        )
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BookCacheClearProgress {
    completed: usize,
    total: usize,
}

#[tauri::command]
pub async fn replace_book_text(
    storage: StorageAccess<'_, AppStorage>,
    tasks: State<'_, TaskService>,
    id: String,
    expected_revision: u32,
    target: BookTextReplaceTarget,
    old_text: String,
    new_text: String,
) -> Result<BookTextReplaceResult, String> {
    let storage = (*storage).clone();
    let tasks = (*tasks).clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _import_guard = storage.lock_import()?;
        let lock_id = id.clone();
        tasks.run_book_exclusive(&lock_id, TaskPriority::Foreground, || {
            if current_book_revision(&storage.library_book(&id)?) != expected_revision {
                return Err("TEXT_REPLACE_NODE_STALE".to_string());
            }
            replace_book_text_impl(&storage, id, target, old_text, new_text)
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn export_book(
    storage: StorageAccess<'_, AppStorage>,
    tasks: State<'_, TaskService>,
    id: String,
    format: BookExportFormat,
    output_path: String,
) -> Result<Option<BookRecord>, String> {
    let storage = (*storage).clone();
    let tasks = (*tasks).clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _import_guard = storage.lock_import()?;
        let lock_id = id.clone();
        tasks.run_book_exclusive(&lock_id, TaskPriority::Foreground, || {
            export_book_impl(&storage, id, format, PathBuf::from(output_path))
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn cleanup_external_book(
    storage: StorageAccess<'_, AppStorage>,
    tasks: State<'_, TaskService>,
    id: String,
) -> Result<(), String> {
    let storage = (*storage).clone();
    let tasks = (*tasks).clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _import_guard = storage.lock_import()?;
        tasks.run_book_exclusive(&id, TaskPriority::Critical, || {
            // A close request can arrive after the book has reopened or entered the library.
            if storage.derived_cache_is_active(&id)? || storage.stored_book(&id)?.scope != BookScope::External {
                return Ok(());
            }
            cleanup_external_book_heavy_files(&storage, &id)
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn update_book(
    storage: StorageAccess<'_, AppStorage>,
    tasks: State<'_, TaskService>,
    id: String,
    changes: Value,
) -> Result<Option<CoverRecord>, String> {
    let storage = (*storage).clone();
    let tasks = (*tasks).clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _import_guard = storage.lock_import()?;
        tasks.run_book_exclusive(&id, TaskPriority::Foreground, || {
            update_book_impl(&storage, id.clone(), changes)
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

pub(super) fn update_book_impl(
    storage: &AppStorage,
    id: String,
    changes: Value,
) -> Result<Option<CoverRecord>, String> {
    let Some(object) = changes.as_object() else {
        return Ok(None);
    };
    let Some(metadata) = object.get("metadata") else {
        return Ok(None);
    };
    let generated = storage.writer()?.commit_if_changed(|library| {
        let Some(book) = library
            .books
            .iter_mut()
            .find(|book| book.id == id && book.scope == BookScope::Library)
        else {
            return Ok((None, false));
        };
        let previous_author = library_book_author(book);
        book.metadata = metadata.clone();
        let generated = book.generated_cover.then(|| (book.source_format, book.name.clone()));
        book.updated_at = book.updated_at.max(object.get("updatedAt").and_then(Value::as_u64));
        if let Some(previous_author) = previous_author
            && library_book_author(book).as_ref() != Some(&previous_author)
            && !library
                .books
                .iter()
                .filter(|book| book.scope == BookScope::Library)
                .filter_map(library_book_author)
                .any(|candidate| candidate == previous_author)
        {
            library.pins.authors.retain(|author| author != &previous_author);
        }
        Ok((generated, true))
    })?;

    let Some((format, name)) = generated else {
        return Ok(None);
    };
    let cover = create_text_cover_input(metadata, Path::new(&name).file_stem().and_then(|name| name.to_str()));
    if format == BookSourceFormat::Txt
        && let Some(cover) = &cover
        && let Err(error) = write_text_cover_to_unpacked(&storage.book_dir(&id).join(UNPACKED_DIR), cover)
    {
        eprintln!("Failed to update the generated publication cover for {id}: {error}");
    }
    let updated = write_cover(storage, &id, cover).and_then(|()| read_cover_record(storage, id.clone()));
    Ok(updated
        .inspect_err(|error| eprintln!("Failed to refresh the shelf cover for {id}: {error}"))
        .ok())
}

#[tauri::command]
pub async fn delete_books(
    storage: StorageAccess<'_, AppStorage>,
    tasks: State<'_, TaskService>,
    ids: Vec<String>,
) -> Result<(), String> {
    let storage = (*storage).clone();
    let tasks = (*tasks).clone();
    tauri::async_runtime::spawn_blocking(move || delete_books_impl(&storage, &tasks, ids))
        .await
        .map_err(|error| error.to_string())?
}
