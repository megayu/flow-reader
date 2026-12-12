use super::publication::normalize_zip_path;
use super::*;

fn collect_files_sorted(root: &Path) -> Result<Vec<PathBuf>, String> {
    let mut files = Vec::new();
    collect_files(root, &mut files)?;
    files.sort_by(|a, b| {
        let a = a.strip_prefix(root).unwrap_or(a);
        let b = b.strip_prefix(root).unwrap_or(b);
        a.cmp(b)
    });
    Ok(files)
}

fn collect_files(path: &Path, files: &mut Vec<PathBuf>) -> Result<(), String> {
    for entry in fs::read_dir(path).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        let file_type = entry.file_type().map_err(|error| error.to_string())?;
        if file_type.is_dir() {
            collect_files(&path, files)?;
        } else if file_type.is_file() {
            files.push(path);
        }
    }
    Ok(())
}

fn zip_relative_path(root: &Path, path: &Path) -> Result<String, String> {
    let relative = path.strip_prefix(root).map_err(|error| error.to_string())?;
    Ok(relative.to_string_lossy().replace('\\', "/"))
}

fn epub_entry_compression(relative: &str) -> CompressionMethod {
    let extension = relative
        .rsplit_once('.')
        .map(|(_, extension)| extension.to_ascii_lowercase())
        .unwrap_or_default();
    match extension.as_str() {
        "jpg" | "jpeg" | "png" | "gif" | "webp" | "avif" | "mp3" | "mp4" | "m4a" | "ogg" | "opus" | "woff"
        | "woff2" | "ttf" | "otf" => CompressionMethod::Stored,
        _ => CompressionMethod::Deflated,
    }
}

fn write_epub_file<W: Write + Seek>(
    writer: &mut ZipWriter<W>,
    relative: &str,
    path: &Path,
    deflate_level: Option<i64>,
    export_options: SimpleFileOptions,
) -> Result<(), String> {
    let compression_method = epub_entry_compression(relative);
    let mut content_options = export_options
        .compression_method(compression_method)
        .unix_permissions(0o644);
    if compression_method == CompressionMethod::Deflated {
        content_options = content_options.compression_level(deflate_level);
    }
    writer
        .start_file(relative, content_options)
        .map_err(|error| error.to_string())?;
    let mut file = fs::File::open(path).map_err(|error| error.to_string())?;
    std::io::copy(&mut file, writer).map_err(|error| error.to_string())?;
    Ok(())
}

fn epub_export_options() -> SimpleFileOptions {
    let modified = zip::DateTime::try_from(chrono::Local::now().naive_local()).unwrap_or_default();

    SimpleFileOptions::default().last_modified_time(modified)
}

fn epub_entry_is_editable_text(relative: &str) -> bool {
    let extension = relative
        .rsplit_once('.')
        .map(|(_, extension)| extension.to_ascii_lowercase())
        .unwrap_or_default();
    matches!(extension.as_str(), "htm" | "html" | "xhtml" | "opf" | "ncx")
}

fn unpacked_file_was_modified(path: &Path) -> Result<bool, String> {
    let metadata = fs::metadata(path).map_err(|error| error.to_string())?;
    let modified = metadata.modified().map_err(|error| error.to_string())?;
    let created = match metadata.created() {
        Ok(created) => created,
        Err(_) => return Ok(true),
    };

    Ok(created != modified)
}

fn should_copy_original_zip_entry(relative: &str, path: &Path) -> Result<bool, String> {
    if !epub_entry_is_editable_text(relative) {
        return Ok(true);
    }

    Ok(!unpacked_file_was_modified(path)?)
}

fn original_epub_file_count<R: Read + Seek>(archive: &mut ZipArchive<R>) -> Result<usize, String> {
    let mut count = 0usize;
    for index in 0..archive.len() {
        let name = archive
            .name_for_index(index)
            .ok_or_else(|| "Invalid EPUB entry index".to_string())?
            .map_err(|error| error.to_string())?
            .into_owned();
        let relative = normalize_zip_path(name.replace('\\', "/"));
        if relative.is_empty() {
            continue;
        }

        let entry = archive.by_index(index).map_err(|error| error.to_string())?;
        if !entry.is_dir() {
            count += 1;
        }
    }
    Ok(count)
}

fn write_export_file(
    output_path: &Path,
    write: impl FnOnce(&mut fs::File) -> Result<(), String>,
) -> Result<(), String> {
    if let Some(parent) = output_path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    crate::atomic_file::write_file(output_path, crate::atomic_file::Durability::Buffered, |file| {
        write(file).map_err(io::Error::other)
    })
}

pub(super) fn write_epub_from_unpacked_dir(
    unpacked_dir: &Path,
    output_path: &Path,
    deflate_level: Option<i64>,
) -> Result<(), String> {
    // Enumerate before staging so an output inside this directory cannot include its own temporary file.
    let files = collect_files_sorted(unpacked_dir)?;
    write_export_file(output_path, |file| {
        let mut writer = ZipWriter::new(BufWriter::with_capacity(EPUB_ZIP_WRITER_BUFFER_SIZE, file));
        let stored = epub_export_options()
            .compression_method(CompressionMethod::Stored)
            .unix_permissions(0o644);

        writer
            .start_file("mimetype", stored)
            .map_err(|error| error.to_string())?;
        let mimetype = fs::read(unpacked_dir.join("mimetype")).unwrap_or_else(|_| b"application/epub+zip".to_vec());
        writer.write_all(&mimetype).map_err(|error| error.to_string())?;

        for path in files {
            let relative = zip_relative_path(unpacked_dir, &path)?;
            if relative == "mimetype" {
                continue;
            }
            write_epub_file(&mut writer, &relative, &path, deflate_level, stored)?;
        }

        let mut output = writer.finish().map_err(|error| error.to_string())?;
        output.flush().map_err(|error| error.to_string())?;
        Ok(())
    })
}

pub(super) fn write_epub_from_original_and_unpacked(
    original_epub: &Path,
    unpacked_dir: &Path,
    output_path: &Path,
) -> Result<(), String> {
    if let Some(parent) = output_path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }

    let source = fs::File::open(original_epub).map_err(|error| error.to_string())?;
    let mut archive = ZipArchive::new(source).map_err(|error| error.to_string())?;
    let files = collect_files_sorted(unpacked_dir)?;
    if original_epub_file_count(&mut archive)? != files.len() {
        drop(archive);
        return write_epub_from_unpacked_dir(unpacked_dir, output_path, None);
    }

    write_export_file(output_path, |file| {
        let mut writer = ZipWriter::new(BufWriter::with_capacity(EPUB_ZIP_WRITER_BUFFER_SIZE, file));
        let stored = epub_export_options()
            .compression_method(CompressionMethod::Stored)
            .unix_permissions(0o644);

        writer
            .start_file("mimetype", stored)
            .map_err(|error| error.to_string())?;
        let mimetype = fs::read(unpacked_dir.join("mimetype")).unwrap_or_else(|_| b"application/epub+zip".to_vec());
        writer.write_all(&mimetype).map_err(|error| error.to_string())?;

        let mut written = HashSet::from(["mimetype".to_string()]);
        for index in 0..archive.len() {
            let name = archive
                .name_for_index(index)
                .ok_or_else(|| "Invalid EPUB entry index".to_string())?
                .map_err(|error| error.to_string())?
                .into_owned();
            let relative = normalize_zip_path(name.replace('\\', "/"));
            if relative.is_empty() || relative == "mimetype" {
                continue;
            }

            let entry = archive.by_index(index).map_err(|error| error.to_string())?;
            if entry.is_dir() {
                continue;
            }
            drop(entry);

            let unpacked_path = unpacked_dir.join(relative.replace('/', std::path::MAIN_SEPARATOR_STR));
            if !unpacked_path.is_file() {
                continue;
            }

            if should_copy_original_zip_entry(&relative, &unpacked_path)? {
                let raw_entry = archive.by_index(index).map_err(|error| error.to_string())?;
                if !raw_entry.comment().is_ascii() && raw_entry.flags().as_u16() & (1 << 11) == 0 {
                    // Raw copying keeps the legacy-name flag but writes decoded comments as UTF-8.
                    // Re-encode the name too so both fields use the UTF-8 language-encoding flag.
                    writer
                        .raw_copy_file_rename(raw_entry, name)
                        .map_err(|error| error.to_string())?;
                } else {
                    writer.raw_copy_file(raw_entry).map_err(|error| error.to_string())?;
                }
            } else {
                write_epub_file(&mut writer, &relative, &unpacked_path, None, stored)?;
            }
            written.insert(relative);
        }

        for path in files {
            let relative = zip_relative_path(unpacked_dir, &path)?;
            if written.contains(&relative) {
                continue;
            }
            write_epub_file(&mut writer, &relative, &path, None, stored)?;
        }

        let mut output = writer.finish().map_err(|error| error.to_string())?;
        output.flush().map_err(|error| error.to_string())?;
        drop(archive);
        Ok(())
    })
}

pub(super) fn export_book_impl(
    storage: &AppStorage,
    id: String,
    format: BookExportFormat,
    output_path: PathBuf,
) -> Result<Option<BookRecord>, String> {
    let initial_book = storage.library_book(&id)?;
    let exported_revision = current_book_revision(&initial_book);
    let source_format = initial_book.source_format;
    let content_mode = inspect_and_store_book_content_access(storage, &initial_book)?;
    let book_dir = storage.book_dir(&id);

    match format {
        BookExportFormat::Epub => {
            let unpacked_dir = book_dir.join(UNPACKED_DIR);
            match source_format {
                BookSourceFormat::Epub
                    if !initial_book.editable
                        || content_mode == BookContentMode::ArchiveOnly
                        || !unpacked_dir.exists() =>
                {
                    let book_path = available_book_source_path(storage, &initial_book)?;
                    if let Some(parent) = output_path.parent() {
                        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
                    }
                    if !same_source_path(&book_path, &output_path) {
                        crate::atomic_file::copy_file(&book_path, &output_path)?;
                    }
                }
                BookSourceFormat::Epub => {
                    let original_epub = available_book_source_path(storage, &initial_book).ok();
                    if let Some(book_path) = original_epub {
                        write_epub_from_original_and_unpacked(&book_path, &unpacked_dir, &output_path)?;
                    } else {
                        write_epub_from_unpacked_dir(&unpacked_dir, &output_path, None)?;
                    }
                }
                BookSourceFormat::Txt => {
                    if !unpacked_dir.exists() {
                        materialize_library_text_publication(storage, &initial_book)?;
                    }
                    write_epub_from_unpacked_dir(&unpacked_dir, &output_path, Some(TXT_EPUB_DEFLATE_LEVEL))?;
                }
            }
        }
        BookExportFormat::Txt => {
            if source_format != BookSourceFormat::Txt {
                return Err("Only TXT imports can be exported as TXT".to_string());
            }
            if initial_book.source_storage == SourceStorage::Referenced {
                return Err("A referenced TXT can only be exported as EPUB".to_string());
            }
            if let Some(parent) = output_path.parent() {
                fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            let source = book_dir.join(SOURCE_TEXT_FILE);
            if !same_source_path(&source, &output_path) {
                crate::atomic_file::copy_file(&source, &output_path)?;
            }
        }
    }

    let exported_hash = match source_format {
        BookSourceFormat::Epub => Some(hash_file(&output_path)?),
        BookSourceFormat::Txt if initial_book.source_storage == SourceStorage::Managed => {
            Some(hash_file(&book_dir.join(SOURCE_TEXT_FILE))?)
        }
        BookSourceFormat::Txt => None,
    };

    let book = {
        let mut state = storage.lock_state()?;
        let Some(book) = state
            .library
            .books
            .iter_mut()
            .find(|book| book.id == id && book.scope == BookScope::Library)
        else {
            return Ok(None);
        };
        book.source_format = source_format;
        mark_book_exported(book, exported_revision, exported_hash);
        book.clone()
    };

    storage.mark_library_dirty();
    storage.flush_content_dirty()?;

    storage.compose_book(&book).map(Some)
}
