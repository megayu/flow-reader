use super::*;

#[cfg(test)]
pub(super) fn ensure_book_package_path_with_unpacker(
    storage: &AppStorage,
    tasks: &TaskService,
    book: &StoredBook,
    unpacker: impl FnOnce(&Path, &Path) -> Result<(), String>,
) -> Result<PathBuf, String> {
    ensure_book_package_path_with(storage, tasks, book, move |storage, book| {
        publish_unpacked_book_package_with(storage, book, move |source_path, unpacked_dir| {
            unpacker(source_path, unpacked_dir)?;
            normalize_unpacked_epub_structure(unpacked_dir)
        })
    })
}

fn ensure_book_package_path_with(
    storage: &AppStorage,
    tasks: &TaskService,
    book: &StoredBook,
    materialize: impl FnOnce(&AppStorage, &StoredBook) -> Result<PathBuf, String>,
) -> Result<PathBuf, String> {
    let started = Instant::now();
    if !book_content_still_current(storage, book)? {
        return Err("Unpacked package is stale".to_string());
    }
    if let Ok(opf_path) = find_unpacked_opf_path(&storage.book_dir(&book.id).join(UNPACKED_DIR)) {
        let mut fields = vec![
            ("book", book.id.clone()),
            ("cache", "hit".to_string()),
            (
                "search_memory_caches",
                storage.search_text_memory_cache_len().to_string(),
            ),
        ];
        fields.extend(tasks.diagnostic_fields());
        diagnostics::record_timing("book-materialize", started.elapsed(), &fields);
        return Ok(opf_path);
    }

    // The second check runs under the per-book lock, including for reentrant callers.
    let result = tasks.run_book_exclusive(&book.id, TaskPriority::Foreground, || {
        if !book_content_still_current(storage, book)? {
            return Err("Unpacked package is stale".to_string());
        }
        if let Ok(path) = find_unpacked_opf_path(&storage.book_dir(&book.id).join(UNPACKED_DIR)) {
            return Ok(path);
        }
        tasks.run_io_observed(storage.root(), book.size, TaskPriority::Foreground, || {
            materialize(storage, book)
        })
    });
    if result.is_ok() {
        let mut fields = vec![
            ("book", book.id.clone()),
            ("cache", "miss".to_string()),
            (
                "search_memory_caches",
                storage.search_text_memory_cache_len().to_string(),
            ),
        ];
        fields.extend(tasks.diagnostic_fields());
        diagnostics::record_timing("book-materialize", started.elapsed(), &fields);
    }
    result
}

pub(super) fn has_editable_package(storage: &AppStorage, book: &StoredBook) -> bool {
    book.editable && find_unpacked_opf_path(&storage.book_dir(&book.id).join(UNPACKED_DIR)).is_ok()
}

pub(super) fn ensure_book_package_path(
    storage: &AppStorage,
    tasks: &TaskService,
    book: &StoredBook,
) -> Result<PathBuf, String> {
    match book.source_format {
        BookSourceFormat::Epub => ensure_book_package_path_with(storage, tasks, book, |storage, book| {
            // A closed external book can enter the library with positions from the archive.
            // Only an explicit mode switch can remap them after changing the spine.
            let state = storage.read_book_state(&book.id)?;
            let has_positions = book.cfi.is_some()
                || state.cfi.is_some()
                || !state.annotations.is_empty()
                || state
                    .configuration
                    .as_ref()
                    .and_then(|config| config.get("spread"))
                    .is_some_and(|spread| !spread.is_null());
            if has_positions {
                publish_unpacked_book_package_with(storage, book, |source, dir| {
                    epub_import::materialize_with_splits(source, dir, None).map(|(changed, _)| changed)
                })
            } else {
                publish_unpacked_book_package_with(storage, book, materialize_epub_package)
            }
        }),
        BookSourceFormat::Txt => {
            ensure_book_package_path_with(storage, tasks, book, materialize_library_text_publication)
        }
    }
}

fn mode_switch_source_path(storage: &AppStorage, book: &StoredBook) -> PathBuf {
    match book.source_storage {
        SourceStorage::Managed => storage.book_dir(&book.id).join(BOOK_FILE),
        SourceStorage::Referenced => book.source_path.clone(),
    }
}

fn read_mode_switch_source(storage: &AppStorage, book: &StoredBook) -> (PathBuf, Option<(String, u64)>) {
    let path = mode_switch_source_path(storage, book);
    let source = fs::metadata(&path)
        .ok()
        .filter(|metadata| metadata.is_file())
        .and_then(|metadata| hash_file(&path).ok().map(|hash| (hash, metadata.len())));
    (path, source)
}

fn mode_switch_conflict(book: &StoredBook, source: Option<&(String, u64)>) -> Option<BookModeSwitchConflict> {
    let source_matches = source.is_some_and(|(hash, _)| {
        (book.source_revision >= book.revision && hash == &book.source_hash)
            || (book.revision > book.source_revision
                && book.latest_export_revision == Some(book.revision)
                && book.latest_export_hash.as_ref() == Some(hash))
    });
    (!source_matches).then_some(if source.is_some() {
        BookModeSwitchConflict::Changed
    } else {
        BookModeSwitchConflict::Missing
    })
}

pub(super) fn check_book_content_mode_switch_impl(
    storage: &AppStorage,
    id: String,
    editable: bool,
) -> Result<Option<BookModeSwitchConflict>, String> {
    let book = storage.library_book(&id)?;
    if book.source_format != BookSourceFormat::Epub {
        return Err("TXT books do not support content mode switching".to_string());
    }
    if editable {
        if book.content_mode == BookContentMode::ArchiveOnly {
            return Err("Archive-only EPUBs cannot be unpacked".to_string());
        }
        return Ok(None);
    }
    if !book.editable {
        return Ok(None);
    }

    let (_, source) = read_mode_switch_source(storage, &book);
    Ok(mode_switch_conflict(&book, source.as_ref()))
}

// A mode switch also discards the editable working copy. Keep the previous
// source by rename until both the new EPUB and its library entry are usable.
fn overwrite_epub_source(
    source: &Path,
    reuse_source: bool,
    unpacked: &Path,
    finish: impl FnOnce(Option<(String, u64)>) -> Result<BookRecord, String>,
) -> Result<BookRecord, String> {
    let parent = source.parent().ok_or_else(|| "Missing source directory".to_string())?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let work = import_work_path(parent, "flow-reader", "switch");
    fs::create_dir(&work).map_err(|error| error.to_string())?;
    let next = work.join("next");
    let previous = work.join("previous");
    let result = (|| {
        let exists = source.try_exists().map_err(|error| error.to_string())?;
        if exists && reuse_source {
            write_epub_from_original_and_unpacked(source, unpacked, &next)?;
        } else {
            write_epub_from_unpacked_dir(unpacked, &next, None)?;
        }
        inspect_epub_access(&next)?;
        let hash = hash_file(&next)?;
        let size = fs::metadata(&next).map_err(|error| error.to_string())?.len();
        if exists {
            fs::rename(source, &previous).map_err(|error| error.to_string())?;
        }
        let result = match fs::rename(&next, source) {
            Ok(()) => finish(Some((hash, size))),
            Err(error) if !exists => return Err(error.to_string()),
            Err(error) => Err(error.to_string()),
        };
        if let Err(error) = &result {
            if exists {
                fs::rename(&previous, source)
                    .map_err(|restore| format!("{error}; failed to restore {}: {restore}", previous.display()))?;
            } else {
                fs::remove_file(source)
                    .map_err(|restore| format!("{error}; failed to remove new source: {restore}"))?;
            }
        } else if exists {
            let _ = fs::remove_file(&previous);
        }
        result
    })();
    let _ = fs::remove_file(next);
    if let Err(error) = fs::remove_dir(&work) {
        eprintln!("Could not clean up {}: {error}", work.display());
    }
    result
}

pub(super) fn switch_book_content_mode_impl(
    storage: &AppStorage,
    tasks: &TaskService,
    id: String,
    editable: bool,
    resolution: Option<BookModeSwitchResolution>,
) -> Result<BookModeSwitchResult, String> {
    let book = storage.library_book(&id)?;
    if book.source_format != BookSourceFormat::Epub {
        return Err("TXT books do not support content mode switching".to_string());
    }
    if let Some(BookModeSwitchResolution::Split { revision, .. }) = &resolution
        && (!editable || book.editable || current_book_revision(&book) != *revision)
    {
        return Err("Book changed during EPUB split".into());
    }
    if editable && book.content_mode == BookContentMode::ArchiveOnly {
        return Err("Archive-only EPUBs cannot be unpacked".to_string());
    }
    let complete = |book| BookModeSwitchResult {
        book: Some(book),
        ..Default::default()
    };
    if editable == book.editable && (!editable || has_editable_package(storage, &book)) {
        return storage.compose_book(&book).map(complete);
    }
    if editable {
        let finish = |repaired, locations: Option<model::SplitLocations>, splits: Vec<Value>| {
            let mut writer = storage.writer()?;
            let mut files = Vec::new();
            let result = writer.commit(|library| {
                let current = library
                    .books
                    .iter_mut()
                    .find(|current| current.id == id && current.scope == BookScope::Library)
                    .ok_or_else(|| "Book not found".to_string())?;
                if !splits.is_empty() {
                    current.editable = false;
                    return Ok(BookModeSwitchResult {
                        splits,
                        ..Default::default()
                    });
                }
                let now = now_ms();
                if repaired {
                    mark_book_content_updated_fields(current, now)?;
                }
                current.editable = true;
                current.updated_at = current.updated_at.max(Some(now));
                if let Some(locations) = locations {
                    let mut state = storage.read_existing_book_state(&id)?.unwrap_or_else(|| BookState {
                        percentage: current.percentage,
                        ..BookState::default()
                    });
                    if state.annotations.len() != locations.annotations.len() {
                        return Err("Book changed during EPUB split".into());
                    }
                    for (note, (cfi, spine)) in state.annotations.iter_mut().zip(locations.annotations) {
                        note["cfi"] = Value::String(cfi);
                        note["spine"] = spine;
                    }
                    if let Some(Value::Object(config)) = &mut state.configuration {
                        config.remove("spread");
                    }
                    state.cfi = locations.cfi;
                    state.updated_at = current.updated_at;
                    current.cfi = state.cfi.clone();
                    current.percentage = state.percentage;
                    files.push(BookFileTransaction::begin_state(storage, &id)?);
                    storage.write_book_state(&id, &state)?;
                }
                storage.compose_book(current).map(complete)
            });
            BookFileTransaction::finish(files, result)
        };
        let unpacked = storage.book_dir(&id).join(UNPACKED_DIR);
        let result = if let Some(BookModeSwitchResolution::Split { state, .. }) = resolution {
            find_unpacked_opf_path(&unpacked)?;
            let result = match state {
                Some(state) => finish(true, Some(state), Vec::new()),
                None => Err("Invalid EPUB split result".into()),
            };
            if result.is_err() {
                fs::remove_dir_all(&unpacked).map_err(|error| error.to_string())?;
            }
            result?
        } else if resolution.is_none() && find_unpacked_opf_path(&unpacked).is_ok() {
            finish(false, None, Vec::new())?
        } else {
            // A leftover copy has no confirmed locations. Plan from the archive on every retry.
            let protected = match resolution {
                Some(BookModeSwitchResolution::Protect(ranges)) => ranges,
                _ => Some(Default::default()),
            };
            tasks.run_io_observed(storage.root(), book.size, TaskPriority::Foreground, || {
                with_unpacked_package(
                    storage,
                    &book,
                    |src, dir| epub_import::materialize_with_splits(src, dir, protected),
                    |_, repaired, splits| finish(repaired, None, splits),
                )
            })?
        };
        storage.release_archive_resource(&id);
        return Ok(result);
    }

    let (source_path, source) = read_mode_switch_source(storage, &book);
    if let Some(conflict) = mode_switch_conflict(&book, source.as_ref()).filter(|_| resolution.is_none()) {
        return Ok(BookModeSwitchResult {
            conflict: Some(conflict),
            ..Default::default()
        });
    }

    let unpacked_dir = storage.book_dir(&id).join(UNPACKED_DIR);
    let overwrite = matches!(resolution, Some(BookModeSwitchResolution::Overwrite));
    let finish = |source: Option<(String, u64)>| {
        if source.is_some() {
            remove_book_derived_cache_files(storage, &id)?;
        }
        let files = BookFileTransaction::begin_working_copy(storage, &id, false)?;
        let result = storage.writer().and_then(|mut writer| {
            writer.commit(|library| {
                let current = library
                    .books
                    .iter_mut()
                    .find(|current| current.id == id && current.scope == BookScope::Library)
                    .ok_or_else(|| "Book not found".to_string())?;
                if let Some((hash, size)) = source {
                    if overwrite {
                        mark_book_exported(current, current_book_revision(current), Some(hash.clone()));
                    }
                    adopt_book_source_fields(current, hash, size)?;
                }
                current.editable = false;
                current.updated_at = current.updated_at.max(Some(now_ms()));
                storage.compose_book(current)
            })
        });
        BookFileTransaction::finish(vec![files], result)
    };
    let record = if overwrite {
        find_unpacked_opf_path(&unpacked_dir)?;
        storage.release_archive_resource(&book.id);
        overwrite_epub_source(
            &source_path,
            source.as_ref().is_some_and(|(hash, _)| *hash == book.source_hash),
            &unpacked_dir,
            finish,
        )?
    } else {
        let adopted = if matches!(resolution, Some(BookModeSwitchResolution::Adopt)) {
            let source = source.ok_or_else(|| "Book source is unavailable".to_string())?;
            inspect_epub_access(&source_path)?;
            Some(source)
        } else if book.revision > book.source_revision {
            source
        } else {
            None
        };
        finish(adopted)?
    };
    storage.remove_derived_memory_caches(&id);
    Ok(complete(record))
}

pub(super) fn inspect_book_content_access(storage: &AppStorage, book: &StoredBook) -> Result<BookContentMode, String> {
    if book.content_mode == BookContentMode::ArchiveOnly {
        return Ok(BookContentMode::ArchiveOnly);
    }
    if book.source_format != BookSourceFormat::Epub {
        return Ok(BookContentMode::Normal);
    }

    let book_path = storage.book_dir(&book.id).join(BOOK_FILE);
    if !book_path.exists() {
        return Ok(BookContentMode::Normal);
    }

    inspect_epub_access(&book_path)
}

pub(super) fn apply_content_access(book: &mut StoredBook, mode: BookContentMode) {
    book.content_mode = mode;
    if mode == BookContentMode::ArchiveOnly {
        book.editable = false;
    }
}

pub(super) fn inspect_and_store_book_content_access(
    storage: &AppStorage,
    book: &StoredBook,
) -> Result<BookContentMode, String> {
    let content_mode = inspect_book_content_access(storage, book)?;
    if content_mode != book.content_mode {
        storage.writer()?.commit(|library| {
            let current = library
                .books
                .iter_mut()
                .find(|current| current.id == book.id)
                .ok_or_else(|| "Book not found".to_string())?;
            apply_content_access(current, content_mode);
            Ok(())
        })?;
    }
    Ok(content_mode)
}

const BOOK_SOURCE_MISSING_ERROR: &str = "BOOK_SOURCE_MISSING";
const BOOK_SOURCE_UNREADABLE_ERROR: &str = "BOOK_SOURCE_UNREADABLE";

fn source_path_status(path: &Path) -> BookSourceStatus {
    match fs::metadata(path) {
        Ok(metadata) if metadata.is_file() => BookSourceStatus::Available,
        Ok(_) => BookSourceStatus::Unreadable,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => BookSourceStatus::Missing,
        Err(_) => BookSourceStatus::Unreadable,
    }
}

pub(super) fn source_status_error(status: BookSourceStatus) -> Option<&'static str> {
    match status {
        BookSourceStatus::Available => None,
        BookSourceStatus::Missing => Some(BOOK_SOURCE_MISSING_ERROR),
        BookSourceStatus::Unreadable => Some(BOOK_SOURCE_UNREADABLE_ERROR),
    }
}

pub(super) fn available_book_source_path(storage: &AppStorage, book: &StoredBook) -> Result<PathBuf, String> {
    let path = match book.source_storage {
        SourceStorage::Managed => storage.book_dir(&book.id).join(match book.source_format {
            BookSourceFormat::Epub => BOOK_FILE,
            BookSourceFormat::Txt => SOURCE_TEXT_FILE,
        }),
        SourceStorage::Referenced => book.source_path.clone(),
    };
    let status = source_path_status(&path);
    if let Some(error) = source_status_error(status) {
        return Err(error.to_string());
    }
    Ok(path)
}

pub(super) fn check_book_source_statuses_impl(
    storage: &AppStorage,
    ids: Vec<String>,
) -> Result<Vec<BookSourceStatusRecord>, String> {
    let sources = {
        let state = storage.lock_state()?;
        let mut paths = HashMap::new();
        for book in &state.library.books {
            if book.scope == BookScope::Library
                && book.source_storage == SourceStorage::Referenced
                && book.source_format == BookSourceFormat::Epub
                && !book.editable
            {
                paths.entry(book.id.as_str()).or_insert(book.source_path.as_path());
            }
        }
        ids.into_iter()
            .filter_map(|id| paths.get(id.as_str()).map(|path| (id, path.to_path_buf())))
            .collect::<Vec<_>>()
    };

    Ok(sources
        .into_iter()
        .map(|(id, path)| BookSourceStatusRecord {
            id,
            status: source_path_status(&path),
        })
        .collect())
}

pub(super) fn record_referenced_archive(
    storage: &AppStorage,
    book: &StoredBook,
    fingerprint: String,
    mode: BookContentMode,
    hash: String,
    size: u64,
) -> Result<(), String> {
    // Libraries without a fingerprint only need a baseline if the full hash still matches.
    let changed = hash != book.source_hash;
    // An import keeps its hash index for the entire batch. Never wait for its lock
    // while holding the book lock, since imports acquire these in the opposite order.
    let _import = if changed {
        Some(
            storage
                .inner
                .import_lock
                .try_lock()
                .map_err(|_| "EPUB changed during import. Reopen it when the import finishes.")?,
        )
    } else {
        None
    };
    storage.writer()?.commit(|library| {
        let current = library
            .books
            .iter_mut()
            .find(|b| b.id == book.id)
            .ok_or("Book not found")?;
        if current.source_revision != book.source_revision
            || current.revision != book.revision
            || current.source_path != book.source_path
            || current.editable != book.editable
        {
            return Err("Book changed while opening its source".into());
        }
        if changed {
            adopt_book_source_fields(current, hash, size)?;
            apply_content_access(current, mode);
        }
        current.archive_fingerprint = Some(fingerprint);
        Ok(())
    })?;
    if changed {
        storage.remove_derived_memory_cache_data(&book.id);
    }
    Ok(())
}

pub(super) fn get_book_reader_source_impl(
    storage: &AppStorage,
    tasks: &TaskService,
    book: &StoredBook,
) -> Result<BookReaderSource, String> {
    let book_dir = storage.book_dir(&book.id);
    let unpacked_dir = book_dir.join(UNPACKED_DIR);
    let content_mode = inspect_and_store_book_content_access(storage, book)?;
    let reads_archive = book.source_format == BookSourceFormat::Epub
        && (!book.editable || content_mode == BookContentMode::ArchiveOnly);
    let (mode, source_path, root_path, mut image_candidates) = if reads_archive {
        let book_path = available_book_source_path(storage, book)?;
        (BookReaderSourceMode::Epub, book_path, None, Vec::new())
    } else {
        let opf_path = ensure_book_package_path(storage, tasks, book)?;
        let mut candidates = Vec::new();
        if let Ok(opf_xml) = read_epub_xml_file(&opf_path, "EPUB package document") {
            deobfuscate_unpacked_idpf_fonts(&unpacked_dir, &opf_xml)?;
            if book.source_format == BookSourceFormat::Epub
                && let Ok(relative_opf) = opf_path.strip_prefix(&unpacked_dir)
            {
                let relative_opf = relative_opf.to_string_lossy().replace('\\', "/");
                candidates = publication::image_candidates(
                    &relative_opf,
                    &opf_xml,
                    &mut publication::UnpackedPublicationSource::new(&unpacked_dir),
                )
                .iter()
                .map(|path| path_to_client_string(&unpacked_dir.join(path)))
                .collect();
            }
        }
        (BookReaderSourceMode::Opf, opf_path, Some(unpacked_dir), candidates)
    };

    let archive_urls = (mode == BookReaderSourceMode::Epub)
        .then(|| storage.register_archive_resource(book, &source_path))
        .transpose()?;

    let current = storage.stored_book(&book.id)?;
    let updated_book = (current.source_revision != book.source_revision
        || current.revision != book.revision
        || current.content_mode != book.content_mode
        || current.editable != book.editable)
        .then(|| commands::get_book_impl(storage, book.id.clone()))
        .transpose()?
        .flatten();
    let reading_metrics = super::reading_metrics::load_or_build_reading_metrics(
        storage,
        tasks,
        &book.id,
        current.source_revision,
        mode,
        root_path.as_deref(),
    )
    .inspect_err(|error| eprintln!("Failed to load reading metrics for {}: {error}", book.id))
    .ok();

    let (mode, path, root_path) = if let Some(urls) = archive_urls {
        image_candidates = urls.image_candidates;
        (BookReaderSourceMode::Opf, urls.package, Some(urls.root))
    } else {
        (
            mode,
            path_to_client_string(&source_path),
            root_path.as_deref().map(path_to_client_string),
        )
    };

    Ok(BookReaderSource {
        mode,
        path,
        root_path,
        updated_book,
        reading_metrics,
        image_candidates,
    })
}

pub(super) fn publish_unpacked_book_package_with(
    storage: &AppStorage,
    book: &StoredBook,
    materialize: impl FnOnce(&Path, &Path) -> Result<bool, String>,
) -> Result<PathBuf, String> {
    with_unpacked_package(
        storage,
        book,
        |src, dir| materialize(src, dir).map(|changed| (changed, ())),
        |path, changed, ()| {
            if changed {
                mark_library_book_content_updated(storage, &book.id)?;
            }
            Ok(path)
        },
    )
}

fn with_unpacked_package<T, P>(
    storage: &AppStorage,
    book: &StoredBook,
    materialize: impl FnOnce(&Path, &Path) -> Result<(bool, P), String>,
    publish: impl FnOnce(PathBuf, bool, P) -> Result<T, String>,
) -> Result<T, String> {
    let book_dir = storage.book_dir(&book.id);
    let unpacked_dir = book_dir.join(UNPACKED_DIR);
    // Deferred generation checks only library revisions. Replacing a referenced EPUB or TXT file
    // after import can leave the working copy out of sync with the stored source hash.
    let book_path = available_book_source_path(storage, book)?;

    let temp_dir = unpack_temp_dir(&unpacked_dir);
    let result = (|| {
        let (changed, payload) = materialize(&book_path, &temp_dir)?;
        let opf = find_unpacked_opf_path(&temp_dir)?;
        let relative = opf.strip_prefix(&temp_dir).map_err(|error| error.to_string())?;
        if !book_content_still_current(storage, book)? {
            return Err("Unpacked package is stale".to_string());
        }
        if changed {
            storage.remove_derived_memory_caches(&book.id);
            remove_book_derived_cache_files(storage, &book.id)?;
        }
        let files = BookFileTransaction::begin_working_copy(storage, &book.id, false)?;
        let result = fs::rename(&temp_dir, &unpacked_dir)
            .map_err(|error| error.to_string())
            .and_then(|()| publish(unpacked_dir.join(relative), changed, payload));
        BookFileTransaction::finish(vec![files], result)
    })();
    if result.is_err()
        && let Err(error) = fs::remove_dir_all(&temp_dir)
        && error.kind() != io::ErrorKind::NotFound
    {
        eprintln!("Failed to remove {}: {error}", temp_dir.display());
    }
    result
}

fn unpack_temp_dir(unpacked_dir: &Path) -> PathBuf {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    let name = unpacked_dir
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("unpacked");
    unpacked_dir.with_file_name(format!("{name}.tmp-{}-{nonce}", std::process::id()))
}

fn book_content_still_current(storage: &AppStorage, book: &StoredBook) -> Result<bool, String> {
    let current = storage.stored_book(&book.id)?;
    Ok(current.source_revision == book.source_revision && current.revision == book.revision)
}
