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

fn manifest_documents(root: &Path) -> Result<HashSet<String>, String> {
    use super::publication::{href_without_fragment, join_zip_path, parent_zip_path, percent_decode_path};
    let opf = find_unpacked_opf_path(root)?;
    let relative = zip_relative_path(root, &opf)?;
    let xml = read_epub_xml_file(&opf, "EPUB package")?;
    let doc = roxmltree::Document::parse_with_options(
        &xml,
        roxmltree::ParsingOptions {
            allow_dtd: true,
            ..Default::default()
        },
    )
    .map_err(|e| e.to_string())?;
    let mut paths = HashSet::new();
    for item in doc.descendants().filter(|node| node.has_tag_name("item")) {
        if let Some(href) = item.attribute("href")
            && super::search::is_text_document_media_type(item.attribute("media-type").unwrap_or_default())
        {
            let path = join_zip_path(parent_zip_path(&relative), href_without_fragment(href));
            paths.insert(normalize_zip_path(percent_decode_path(&path)));
            paths.insert(normalize_zip_path(path));
        }
    }
    Ok(paths)
}

fn matches_original(path: &Path, entry: &mut impl Read) -> Result<bool, String> {
    let mut file = fs::File::open(path).map_err(|error| error.to_string())?;
    let mut original = [0u8; 8192];
    let mut current = [0u8; 8192];
    loop {
        let len = entry.read(&mut original).map_err(|error| error.to_string())?;
        if len == 0 {
            return file
                .read(&mut current[..1])
                .map(|n| n == 0)
                .map_err(|error| error.to_string());
        }
        if file.read_exact(&mut current[..len]).is_err() || current[..len] != original[..len] {
            return Ok(false);
        }
    }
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
    let documents = manifest_documents(unpacked_dir).unwrap_or_default();
    let mut archive = ZipArchive::new(source).map_err(|error| error.to_string())?;
    let files = collect_files_sorted(unpacked_dir)?;
    if original_epub_file_count(&mut archive)? != files.len() {
        drop(archive);
        return write_epub_from_unpacked_dir(unpacked_dir, output_path, None);
    }

    // Materialization can repair the original PNG cover, including images referenced by a cover page.
    let cover = match flow_epub_cover::inspect_epub_cover_archive(&mut archive) {
        Ok(inspection) => inspection.cover,
        Err(flow_epub_cover::CoverError::EntryNotFound(_)) => None,
        Err(error) => return Err(error.to_string()),
    };
    let changed_cover = if let Some(cover) = cover
        && (cover.media_type == "image/png" || cover.extension.eq_ignore_ascii_case("png"))
        && !matches_original(&unpacked_dir.join(&cover.archive_path), &mut cover.bytes.as_slice())?
    {
        Some(cover.archive_path)
    } else {
        None
    };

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

            let mut entry = archive.by_index(index).map_err(|error| error.to_string())?;
            if entry.is_dir() {
                continue;
            }
            let unpacked_path = unpacked_dir.join(relative.replace('/', std::path::MAIN_SEPARATOR_STR));
            if !unpacked_path.is_file() {
                continue;
            }

            let ext = unpacked_path
                .extension()
                .and_then(|ext| ext.to_str())
                .unwrap_or_default()
                .to_ascii_lowercase();
            // Original fonts are copied verbatim, so keep their original obfuscation declarations too.
            let compare = relative != "META-INF/encryption.xml"
                && (documents.contains(&relative)
                    || matches!(ext.as_str(), "htm" | "html" | "xht" | "xhtml" | "xml" | "opf" | "ncx"));
            if changed_cover.as_ref() != Some(&relative) && (!compare || matches_original(&unpacked_path, &mut entry)?)
            {
                drop(entry);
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
    let initial = storage.library_book(&id)?;
    let content_mode = inspect_book_content_access(storage, &initial)?;
    let dir = storage.book_dir(&id);
    let unpacked = dir.join(UNPACKED_DIR);
    let text = dir.join(SOURCE_TEXT_FILE);
    let copy_source = match format {
        BookExportFormat::Txt => {
            if initial.source_format != BookSourceFormat::Txt {
                return Err("Only TXT imports can be exported as TXT".to_string());
            }
            if initial.source_storage == SourceStorage::Referenced {
                return Err("A referenced TXT can only be exported as EPUB".to_string());
            }
            Some(text.clone())
        }
        BookExportFormat::Epub
            if initial.source_format == BookSourceFormat::Epub
                && (!initial.editable || content_mode == BookContentMode::ArchiveOnly || !unpacked.exists()) =>
        {
            Some(available_book_source_path(storage, &initial)?)
        }
        BookExportFormat::Epub => None,
    };
    if let Some(source) = copy_source {
        if !same_source_path(&source, &output_path) {
            if let Some(parent) = output_path.parent() {
                fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            crate::atomic_file::copy_file(&source, &output_path)?;
        } else if !source.is_file() {
            return Err("Book source is unavailable".to_string());
        }
    } else if initial.source_format == BookSourceFormat::Txt {
        // Export reuses the working copy to preserve text edits and annotation positions.
        // The OPF keeps the title and author from generation even if later library edits refresh the cover.
        if find_unpacked_opf_path(&unpacked).is_err() {
            materialize_library_text_publication(storage, &initial)?;
        }
        write_epub_from_unpacked_dir(&unpacked, &output_path, Some(TXT_EPUB_DEFLATE_LEVEL))?;
    } else if let Ok(source) = available_book_source_path(storage, &initial)
        && (initial.source_storage == SourceStorage::Managed
            || hash_file(&source).is_ok_and(|hash| hash == initial.source_hash))
    {
        write_epub_from_original_and_unpacked(&source, &unpacked, &output_path)?;
    } else {
        write_epub_from_unpacked_dir(&unpacked, &output_path, None)?;
    }

    // The output is complete. A missing record tells the client to keep the previous export badge.
    let record = (|| {
        let hash = match initial.source_format {
            BookSourceFormat::Epub => Some(hash_file(&output_path)?),
            BookSourceFormat::Txt if initial.source_storage == SourceStorage::Managed => Some(hash_file(&text)?),
            BookSourceFormat::Txt => None,
        };
        storage.writer()?.commit(|library| {
            let book = library
                .books
                .iter_mut()
                .find(|book| book.id == id && book.scope == BookScope::Library)
                .ok_or_else(|| "Book not found".to_string())?;
            apply_content_access(book, content_mode);
            mark_book_exported(book, current_book_revision(&initial), hash);
            storage.compose_book(book)
        })
    })();
    Ok(record
        .inspect_err(|error| eprintln!("Failed to record export for {id}: {error}"))
        .ok())
}
