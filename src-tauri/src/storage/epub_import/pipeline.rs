//! EPUB import and external-open workflow orchestration.

use super::*;

pub(super) fn epub_import_temp_path(root: &Path, name: &str) -> PathBuf {
    import_work_path(root, "import", name)
}

pub(super) fn copy_epub_and_hash(source: &Path, target: &Path) -> Result<String, String> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }

    let mut input = BufReader::new(fs::File::open(source).map_err(|error| error.to_string())?);
    let mut output = BufWriter::new(fs::File::create(target).map_err(|error| error.to_string())?);
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 128 * 1024];

    loop {
        let read = input.read(&mut buffer).map_err(|error| error.to_string())?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        output.write_all(&buffer[..read]).map_err(|error| error.to_string())?;
    }
    output.flush().map_err(|error| error.to_string())?;

    Ok(hex::encode(hasher.finalize()))
}

pub(super) fn remove_epub_import_temp(path: &Path) {
    if let Err(error) = fs::remove_file(path)
        && path.exists()
    {
        eprintln!("Failed to remove temporary EPUB import file: {error}");
    }
}

pub(in crate::storage) fn materialize_epub_package(source_path: &Path, unpacked_dir: &Path) -> Result<bool, String> {
    materialize_with_splits(source_path, unpacked_dir, Some(Default::default())).map(|(changed, _)| changed)
}

pub(in crate::storage) fn materialize_with_splits(
    source_path: &Path,
    unpacked_dir: &Path,
    protected: Option<model::EpubRanges>,
) -> Result<(bool, Vec<Value>), String> {
    unpack_epub(source_path, unpacked_dir)?;
    let mut splits = Vec::new();
    let mut changed = normalize_with_splits(unpacked_dir, &mut splits, protected)?;
    if let Some((archive_path, data)) = read_epub_cover_png_repair(source_path)? {
        fs::write(unpacked_resource_path(unpacked_dir, &archive_path), data).map_err(|error| error.to_string())?;
        changed = true;
    }
    Ok((changed, splits))
}

pub(in crate::storage) struct PreparedEpubImport {
    source_path: PathBuf,
    source_storage: SourceStorage,
    size: u64,
    name: String,
    inspection: Option<(ParsedEpubInfo, BookContentMode)>,
    temp_path: PathBuf,
    hash: String,
}

fn epub_import_requires_inspection(
    storage: &AppStorage,
    import_index: &BookImportLookupIndex,
    source_path: &Path,
    hash: &str,
) -> Result<bool, String> {
    let state = storage.lock_state()?;
    Ok(
        match existing_book_import(import_index, &state.library.books, source_path, hash) {
            Some(ExistingBookImport::ReplaceContent(_)) => true,
            Some(_) => false,
            None => true,
        },
    )
}

pub(in crate::storage) fn prepare_epub_import(
    storage: &AppStorage,
    import_index: &BookImportLookupIndex,
    path: &Path,
) -> Result<PreparedEpubImport, String> {
    let books_root = books_root(storage.root());
    fs::create_dir_all(&books_root).map_err(|error| error.to_string())?;
    let source_path = path.to_path_buf();
    let source_storage = storage.import_source_storage();
    let size = fs::metadata(&source_path).map_err(|error| error.to_string())?.len();
    let name = source_path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "book.epub".to_string());
    let temp_path = epub_import_temp_path(&books_root, &name);

    let result = (|| {
        let hash = if source_storage == SourceStorage::Managed {
            copy_epub_and_hash(&source_path, &temp_path)?
        } else {
            hash_file(&source_path)?
        };
        let inspection = if epub_import_requires_inspection(storage, import_index, &source_path, &hash)? {
            let inspected_path = if source_storage == SourceStorage::Managed {
                temp_path.as_path()
            } else {
                source_path.as_path()
            };
            Some(inspect_epub_info(inspected_path)?)
        } else {
            None
        };
        Ok(PreparedEpubImport {
            source_path,
            source_storage,
            size,
            name,
            inspection,
            temp_path: temp_path.clone(),
            hash,
        })
    })();

    if result.is_err() {
        remove_epub_import_temp(&temp_path);
    }
    result
}

pub(in crate::storage) fn commit_prepared_epub_import(
    storage: &AppStorage,
    tasks: &TaskService,
    prepared: PreparedEpubImport,
    batch: &mut ImportBatch,
) -> Result<Option<(BookRecord, bool)>, String> {
    let lock = (|| {
        let id = import_support::import_book_id(storage, &batch.index, &prepared.source_path, &prepared.hash)?;
        let permit = tasks.acquire_book(&id, TaskPriority::Foreground)?;
        let cache = storage
            .inner
            .derived_cache_flush_lock
            .lock()
            .map_err(|_| "derived cache flush lock poisoned".to_string())?;
        Ok((permit, cache))
    })();
    let (_permit, _cache_flush_guard) = match lock {
        Ok(guard) => guard,
        Err(error) => {
            remove_epub_import_temp(&prepared.temp_path);
            return Err(error);
        }
    };
    let import_index = &mut batch.index;
    let PreparedEpubImport {
        source_path,
        source_storage,
        size,
        name,
        mut inspection,
        temp_path,
        hash,
    } = prepared;

    let mut file_transaction = None;
    let default_editable = storage.default_epub_editable();
    let result = (|| -> Result<Option<(BookRecord, bool)>, String> {
        if inspection.is_none() && epub_import_requires_inspection(storage, import_index, &source_path, &hash)? {
            let inspected_path = if source_storage == SourceStorage::Managed {
                temp_path.as_path()
            } else {
                source_path.as_path()
            };
            inspection = Some(inspect_epub_info(inspected_path)?);
        }

        let (mut book, id, refresh_content, adopt_source_only, is_new, external_promotion) = {
            let state = storage.lock_state()?;
            let existing = existing_book_import(import_index, &state.library.books, &source_path, &hash);
            let external_promotion = existing
                .is_none()
                .then(|| import_index.external_book(&state.library.books, &hash).cloned())
                .flatten();

            if let Some(ExistingBookImport::SameContent(index)) = existing {
                let book = import_support::same_content_book(&state.library.books[index], &name, size, &source_path);
                let id = book.id.clone();
                (book, id, false, false, false, external_promotion)
            } else if let Some(ExistingBookImport::AdoptSource(index)) = existing {
                let mut book = state.library.books[index].clone();
                book.name = name.clone();
                adopt_book_source_fields(&mut book, hash.clone(), size)?;
                book.source_storage = source_storage;
                book.source_path = source_path.clone();
                book.updated_at = Some(now_ms());
                let id = book.id.clone();
                (book, id, false, true, false, external_promotion)
            } else if let Some(ExistingBookImport::ReplaceContent(index)) = existing {
                let (parsed, content_mode) = inspection
                    .as_ref()
                    .ok_or_else(|| "EPUB inspection is unavailable for changed content".to_string())?;
                let mut book = state.library.books[index].clone();
                book.name = name.clone();
                adopt_book_source_fields(&mut book, hash.clone(), size)?;
                book.generated_cover = parsed.generated_cover;
                apply_content_access(&mut book, *content_mode);
                book.source_storage = source_storage;
                book.source_path = source_path.clone();
                book.updated_at = Some(now_ms());
                let id = book.id.clone();
                (book, id, true, false, false, external_promotion)
            } else if matches!(existing, Some(ExistingBookImport::Skip)) {
                return Ok(None);
            } else {
                let id = import_index.new_book_id(&hash)?;
                let now = now_ms();
                let book = if let Some(mut book) = external_promotion.clone() {
                    let (_, content_mode) = inspection
                        .as_ref()
                        .ok_or_else(|| "EPUB inspection is unavailable for external promotion".to_string())?;
                    book.scope = BookScope::Library;
                    book.name = name.clone();
                    book.size = size;
                    book.content_mode = *content_mode;
                    book.editable = *content_mode == BookContentMode::Normal && default_editable;
                    book.source_storage = source_storage;
                    book.source_path = source_path.clone();
                    book.created_at = now;
                    book.updated_at = Some(now);
                    book
                } else {
                    let (parsed, content_mode) = inspection
                        .as_ref()
                        .ok_or_else(|| "EPUB inspection is unavailable for new content".to_string())?;
                    StoredBook {
                        id: id.clone(),
                        scope: BookScope::Library,
                        name: name.clone(),
                        size,
                        reading_status: None,
                        source_format: BookSourceFormat::Epub,
                        generated_cover: parsed.generated_cover,
                        content_edited_at: None,
                        word_count: None,
                        source_hash: hash.clone(),
                        archive_fingerprint: None,
                        source_revision: 1,
                        revision: 1,
                        latest_export_revision: None,
                        latest_export_hash: None,
                        content_mode: *content_mode,
                        editable: *content_mode == BookContentMode::Normal && default_editable,
                        source_storage,
                        source_path: source_path.clone(),
                        metadata: parsed.metadata.clone(),
                        created_at: now,
                        updated_at: None,
                        last_read_at: None,
                        cfi: None,
                        percentage: None,
                        tag_ids: Vec::new(),
                    }
                };
                let refresh_content = external_promotion.is_none();
                (book, id, refresh_content, false, true, external_promotion)
            }
        };
        if source_storage == SourceStorage::Referenced
            && let Some((parsed, _)) = &inspection
        {
            book.archive_fingerprint = Some(parsed.archive_fingerprint.clone());
        }
        let normalize_new_cover = refresh_content && is_new;
        let mut publication_changed = false;

        if let Some(book) = &external_promotion {
            storage.read_book_state(&book.id)?;
        }
        if external_promotion.is_some() || adopt_source_only {
            if adopt_source_only {
                storage.remove_derived_memory_cache_data(&id);
                remove_book_derived_cache_files(storage, &id)?;
            }
            let cover = if external_promotion.is_some()
                && let Some((parsed, BookContentMode::Normal)) = inspection.as_mut()
                && normalize_epub_cover_png(&mut parsed.cover).is_some()
            {
                parsed.cover.take().map(|cover| cover.input)
            } else {
                None
            };
            if source_storage == SourceStorage::Managed {
                file_transaction = Some(BookFileTransaction::begin_managed_source(
                    storage,
                    &id,
                    cover.is_some(),
                )?);
                fs::rename(&temp_path, storage.book_dir(&id).join(BOOK_FILE)).map_err(|error| error.to_string())?;
            } else {
                remove_epub_import_temp(&temp_path);
                if cover.is_some() {
                    file_transaction = Some(BookFileTransaction::begin_cover(storage, &id)?);
                }
            }
            if cover.is_some() {
                write_cover(storage, &id, cover)?;
            }
        } else if refresh_content {
            let (parsed, content_mode) = inspection
                .take()
                .ok_or_else(|| "EPUB inspection is unavailable for imported content".to_string())?;
            storage.remove_derived_memory_cache_data(&id);
            file_transaction = Some(BookFileTransaction::begin(storage, &id)?);
            let dir = storage.book_dir(&id);
            let book_path = dir.join(BOOK_FILE);
            let unpacked_dir = dir.join(UNPACKED_DIR);
            let package_path = if source_storage == SourceStorage::Managed {
                fs::rename(&temp_path, &book_path).map_err(|error| error.to_string())?;
                book_path.as_path()
            } else {
                source_path.as_path()
            };
            let mut cover = parsed.cover;
            if normalize_new_cover && content_mode == BookContentMode::Normal {
                normalize_epub_cover_png(&mut cover);
            }
            if eager_import_materialization_enabled() && book.editable && content_mode == BookContentMode::Normal {
                publication_changed |= materialize_epub_package(package_path, &unpacked_dir)?;
            }
            write_cover(storage, &id, cover.map(|cover| cover.input))?;
        } else {
            remove_epub_import_temp(&temp_path);
        }

        if publication_changed {
            let now = now_ms();
            mark_book_content_updated_fields(&mut book, now)?;
            book.updated_at = Some(now);
        }

        let expected_scope = if external_promotion.is_some() {
            Some(BookScope::External)
        } else {
            (!is_new).then_some(BookScope::Library)
        };
        let record = import_index.publish_book(storage, book, expected_scope)?;
        Ok(Some((record, is_new)))
    })();

    if !matches!(&result, Ok(Some(_))) {
        remove_epub_import_temp(&temp_path);
    }
    batch.finish_book(file_transaction, result)
}

#[cfg(test)]
pub(in crate::storage) fn open_external_epub_path_impl(
    storage: &AppStorage,
    path: &Path,
) -> Result<BookRecord, String> {
    let tasks = TaskService::default();
    let mut batch = ImportBatch::for_external(storage)?;
    let book = open_external_epub_path_unflushed_impl(storage, path, &mut batch)?;
    batch.commit(storage, &tasks)?;
    Ok(book)
}

pub(in crate::storage) fn open_external_epub_path_unflushed_impl(
    storage: &AppStorage,
    path: &Path,
    batch: &mut ImportBatch,
) -> Result<BookRecord, String> {
    if let Some(book) = managed_library_book_for_epub_path(storage, path)? {
        return Ok(book);
    }

    fs::create_dir_all(books_root(storage.root())).map_err(|error| error.to_string())?;

    let source_path = path.to_path_buf();
    let size = fs::metadata(&source_path).map_err(|error| error.to_string())?.len();
    let name = source_path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| "book.epub".to_string());
    let hash = hash_file(&source_path)?;
    let existing = {
        let state = storage.lock_state()?;
        let books = &state.library.books;
        batch
            .index
            .hash_index(&hash)
            .or_else(|| batch.index.export_hash_index(books, &hash))
            .map(|index| &books[index])
            .or_else(|| batch.index.external_book(books, &hash))
            .cloned()
    };
    let now = now_ms();
    if let Some(mut book) = existing {
        if book.scope == BookScope::Library {
            // Opening a duplicate must keep a working reference. A moved file can
            // reclaim its book ID even if a different EPUB now occupies the old path.
            if book.source_storage == SourceStorage::Referenced
                && book.source_format == BookSourceFormat::Epub
                && book.source_hash == hash
                && book.source_path != source_path
                && !has_editable_package(storage, &book)
                && !hash_file(&book.source_path).is_ok_and(|old_hash| old_hash == hash)
            {
                let relinked = import_support::same_content_book(&book, &name, size, &source_path);
                return batch.index.publish_book(storage, relinked, Some(BookScope::Library));
            }
            return storage.compose_book(&book);
        }
        book.name = name;
        book.size = size;
        book.source_path = source_path;
        book.last_read_at = Some(now);
        return batch.index.publish_book(storage, book, Some(BookScope::External));
    }

    let id = batch.index.new_book_id(&hash)?;
    let (parsed, content_mode) = inspect_epub_info(&source_path)?;
    let files = BookFileTransaction::begin_cover(storage, &id)?;
    let result = (|| {
        write_cover(storage, &id, parsed.cover.map(|cover| cover.input))?;
        let book = StoredBook {
            id,
            scope: BookScope::External,
            name,
            size,
            reading_status: None,
            source_format: BookSourceFormat::Epub,
            generated_cover: parsed.generated_cover,
            content_edited_at: None,
            word_count: None,
            source_hash: hash,
            archive_fingerprint: None,
            source_revision: 1,
            revision: 1,
            latest_export_revision: None,
            latest_export_hash: None,
            content_mode,
            editable: false,
            source_storage: SourceStorage::Referenced,
            source_path,
            metadata: parsed.metadata,
            created_at: now,
            updated_at: None,
            last_read_at: Some(now),
            cfi: None,
            percentage: None,
            tag_ids: Vec::new(),
        };
        batch.index.publish_book(storage, book, None)
    })();
    batch.finish_book(Some(files), result)
}

pub(super) fn managed_library_book_for_epub_path(
    storage: &AppStorage,
    path: &Path,
) -> Result<Option<BookRecord>, String> {
    let Ok(path) = fs::canonicalize(path) else {
        return Ok(None);
    };
    if !is_epub_file(&path) {
        return Ok(None);
    }
    let Ok(root) = fs::canonicalize(books_root(storage.root())) else {
        return Ok(None);
    };
    let Ok(relative) = path.strip_prefix(root) else {
        return Ok(None);
    };
    let mut components = relative.components();
    let Some(id) = components.next() else {
        return Ok(None);
    };
    let Some(filename) = components.next() else {
        return Ok(None);
    };
    if components.next().is_some() || filename.as_os_str() != BOOK_FILE {
        return Ok(None);
    }
    let Some(id) = id.as_os_str().to_str() else {
        return Ok(None);
    };

    let state = storage.lock_state()?;
    let Some(book) = state
        .library
        .books
        .iter()
        .find(|book| book.id == id && book.scope == BookScope::Library)
        .cloned()
    else {
        return Ok(None);
    };

    storage.compose_book(&book).map(Some)
}
