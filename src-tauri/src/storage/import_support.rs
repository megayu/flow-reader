//! Import identity, per-book publication, and file replacement.

use super::*;

const EAGER_IMPORT_ENV: &str = "FLOW_READER_EAGER_IMPORT";

pub(super) fn eager_import_materialization_enabled() -> bool {
    std::env::var(EAGER_IMPORT_ENV)
        .is_ok_and(|value| matches!(value.to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on"))
}

#[derive(Default)]
pub(super) struct BookImportLookupIndex {
    source_paths: HashMap<String, usize>,
    hashes: HashMap<String, usize>,
    export_hashes: HashMap<String, usize>,
    ids: HashMap<String, usize>,
    book_keys: Vec<Option<LibraryBookLookupKeys>>,
    external_books: HashMap<String, String>,
}

struct LibraryBookLookupKeys {
    source_path: String,
    hash: Option<String>,
    export_hash: Option<String>,
}

fn latest_export_hash_for_import_identity(book: &StoredBook) -> Option<&str> {
    (book.revision > book.source_revision
        && book.latest_export_revision == Some(book.revision)
        && (book.source_format == BookSourceFormat::Epub
            || (book.source_format == BookSourceFormat::Txt && book.source_storage == SourceStorage::Managed)))
        .then_some(book.latest_export_hash.as_deref())
        .flatten()
}

fn source_path_key(path: &Path) -> String {
    let path = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let key = path.to_string_lossy().replace('\\', "/");
    if cfg!(windows) { key.to_lowercase() } else { key }
}

pub(super) fn same_source_path(left: &Path, right: &Path) -> bool {
    source_path_key(left) == source_path_key(right)
}

impl BookImportLookupIndex {
    pub(super) fn load(storage: &AppStorage) -> Result<Self, String> {
        let state = storage.lock_state()?;
        Ok(Self::from_books(&state.library.books))
    }

    pub(super) fn from_books(books: &[StoredBook]) -> Self {
        Self::build(books, true)
    }

    fn build(books: &[StoredBook], include_paths: bool) -> Self {
        let mut source_paths = HashMap::new();
        let mut hashes = HashMap::with_capacity(books.len());
        let mut export_hashes = HashMap::with_capacity(books.len());
        let mut ids = HashMap::with_capacity(books.len());
        let mut book_keys = Vec::with_capacity(books.len());
        let mut external_books = HashMap::new();
        for (index, book) in books.iter().enumerate() {
            ids.entry(book.id.clone()).or_insert(index);
            if book.scope == BookScope::External {
                if !book.source_hash.is_empty() {
                    external_books.insert(book.source_hash.clone(), book.id.clone());
                }
                book_keys.push(None);
                continue;
            }
            let source_path = if include_paths {
                let path = source_path_key(&book.source_path);
                source_paths.entry(path.clone()).or_insert(index);
                path
            } else {
                String::new()
            };
            if !book.source_hash.is_empty() {
                hashes.entry(book.source_hash.clone()).or_insert(index);
            }
            if let Some(hash) = latest_export_hash_for_import_identity(book) {
                export_hashes.entry(hash.to_string()).or_insert(index);
            }
            book_keys.push(Some(LibraryBookLookupKeys {
                source_path,
                hash: (!book.source_hash.is_empty()).then(|| book.source_hash.clone()),
                export_hash: latest_export_hash_for_import_identity(book).map(str::to_string),
            }));
        }
        Self {
            source_paths,
            hashes,
            export_hashes,
            ids,
            book_keys,
            external_books,
        }
    }

    pub(super) fn source_path_index(&self, path: &Path) -> Option<usize> {
        self.source_paths.get(&source_path_key(path)).copied()
    }

    pub(super) fn hash_index(&self, hash: &str) -> Option<usize> {
        self.hashes.get(hash).copied()
    }

    pub(super) fn new_book_id(&self, hash: &str) -> Result<String, String> {
        if let Some(id) = self.external_books.get(hash) {
            return Ok(id.clone());
        }
        // Replacing a source preserves its book ID. The old content can return later.
        let id = id_from_hash(hash);
        if !self.ids.contains_key(&id) {
            return Ok(id);
        }
        hash.get(16..32)
            .filter(|id| !self.ids.contains_key(*id))
            .map(str::to_owned)
            .ok_or_else(|| "Book ID already in use".to_string())
    }

    pub(super) fn export_hash_index(&self, books: &[StoredBook], hash: &str) -> Option<usize> {
        let index = *self.export_hashes.get(hash)?;
        if latest_export_hash_for_import_identity(&books[index]) == Some(hash) {
            Some(index)
        } else {
            // Content repair can invalidate an export while preserving source identity.
            books.iter().position(|book| {
                book.scope == BookScope::Library && latest_export_hash_for_import_identity(book) == Some(hash)
            })
        }
    }

    pub(super) fn external_book<'a>(&self, books: &'a [StoredBook], hash: &str) -> Option<&'a StoredBook> {
        let id = self.external_books.get(hash)?;
        self.ids.get(id).map(|&index| &books[index])
    }

    pub(super) fn remember(&mut self, index: usize, book: &StoredBook) {
        self.ids.entry(book.id.clone()).or_insert(index);
        if self.book_keys.len() <= index {
            self.book_keys.resize_with(index + 1, || None);
        }
        if book.scope != BookScope::Library {
            self.external_books.insert(book.source_hash.clone(), book.id.clone());
            return;
        }
        self.external_books.remove(&book.source_hash);
        let source_path = source_path_key(&book.source_path);
        let hash = (!book.source_hash.is_empty()).then(|| book.source_hash.clone());
        let export_hash = latest_export_hash_for_import_identity(book).map(str::to_string);

        if let Some(Some(keys)) = self.book_keys.get_mut(index).map(Option::take) {
            for (map, old_key, new_key, kind) in [
                (
                    &mut self.source_paths,
                    Some(keys.source_path),
                    Some(source_path.as_str()),
                    0,
                ),
                (&mut self.hashes, keys.hash, hash.as_deref(), 1),
                (&mut self.export_hashes, keys.export_hash, export_hash.as_deref(), 2),
            ] {
                if old_key.as_deref() == new_key {
                    continue;
                }
                let Some(key) = old_key else { continue };
                if map.get(&key) != Some(&index) {
                    continue;
                }
                map.remove(&key);
                if let Some(replacement) = self.book_keys.iter().position(|keys| {
                    keys.as_ref().is_some_and(|keys| match kind {
                        0 => keys.source_path == key,
                        1 => keys.hash.as_ref() == Some(&key),
                        _ => keys.export_hash.as_ref() == Some(&key),
                    })
                }) {
                    map.insert(key, replacement);
                }
            }
        }

        self.source_paths
            .entry(source_path.clone())
            .and_modify(|stored| *stored = (*stored).min(index))
            .or_insert(index);
        if let Some(hash) = &hash {
            self.hashes
                .entry(hash.clone())
                .and_modify(|stored| *stored = (*stored).min(index))
                .or_insert(index);
        }
        if let Some(hash) = &export_hash {
            self.export_hashes
                .entry(hash.clone())
                .and_modify(|stored| *stored = (*stored).min(index))
                .or_insert(index);
        }
        let keys = LibraryBookLookupKeys {
            source_path,
            hash,
            export_hash,
        };
        self.book_keys[index] = Some(keys);
    }
}

#[derive(Clone, Copy)]
pub(super) enum ExistingBookImport {
    SameContent(usize),
    AdoptSource(usize),
    ReplaceContent(usize),
    Skip,
}

pub(super) fn existing_book_import(
    lookup: &BookImportLookupIndex,
    books: &[StoredBook],
    source_path: &Path,
    hash: &str,
) -> Option<ExistingBookImport> {
    let source_path_index = lookup.source_path_index(source_path);
    let identity_index = lookup.hash_index(hash);
    let export_identity_index = lookup.export_hash_index(books, hash);
    if let Some(index) = source_path_index {
        let book = &books[index];
        return Some(
            if has_unexported_book_changes(book)
                || identity_index.is_some_and(|identity_index| identity_index != index)
                || export_identity_index.is_some_and(|identity_index| identity_index != index)
            {
                ExistingBookImport::Skip
            } else if book.source_hash == hash {
                ExistingBookImport::SameContent(index)
            } else if latest_export_hash_for_import_identity(book) == Some(hash) {
                ExistingBookImport::AdoptSource(index)
            } else {
                ExistingBookImport::ReplaceContent(index)
            },
        );
    }
    identity_index
        .map(ExistingBookImport::SameContent)
        .or_else(|| export_identity_index.map(ExistingBookImport::AdoptSource))
}

// Resolve identity under the import lock; the importer re-reads the book after acquiring its book lock.
pub(super) fn import_book_id(
    storage: &AppStorage,
    index: &BookImportLookupIndex,
    source_path: &Path,
    hash: &str,
) -> Result<String, String> {
    let state = storage.lock_state()?;
    Ok(
        match existing_book_import(index, &state.library.books, source_path, hash) {
            Some(
                ExistingBookImport::SameContent(i)
                | ExistingBookImport::AdoptSource(i)
                | ExistingBookImport::ReplaceContent(i),
            ) => state.library.books[i].id.clone(),
            Some(ExistingBookImport::Skip) => id_from_hash(hash),
            None => index.new_book_id(hash)?,
        },
    )
}

pub(super) fn same_content_book(existing: &StoredBook, name: &str, size: u64, source_path: &Path) -> StoredBook {
    let mut book = existing.clone();
    if book.name != name || book.source_path != source_path {
        book.name = name.to_owned();
        book.source_path = source_path.to_owned();
        book.updated_at = Some(now_ms());
    }
    book.size = size;
    book
}

impl BookImportLookupIndex {
    pub(super) fn publish_book(
        &mut self,
        storage: &AppStorage,
        mut book: StoredBook,
        expected_scope: Option<BookScope>,
    ) -> Result<BookRecord, String> {
        let writer = storage.writer()?;
        let state = writer.state()?;
        let books = &state.library.books;
        let index = match self.ids.get(&book.id).copied() {
            Some(i) if Some(books[i].scope) == expected_scope => {
                let current = &books[i];
                if book.scope == BookScope::External {
                    let mut updated = current.clone();
                    updated.name = book.name;
                    updated.size = book.size;
                    updated.source_path = book.source_path;
                    updated.last_read_at = book.last_read_at.max(current.last_read_at);
                    book = updated;
                } else {
                    preserve_book_reading_state(&mut book, current);
                }
                i
            }
            None if expected_scope.is_none()
                && (book.scope == BookScope::External
                    || existing_book_import(self, books, &book.source_path, &book.source_hash).is_none()) =>
            {
                books.len()
            }
            _ => return Err("Library changed while the book was being imported".to_string()),
        };
        drop(state);
        let record = storage.compose_book(&book)?;
        self.remember(index, &book);
        let mut state = writer.state()?;
        let books = &mut state.library.books;
        if index == books.len() {
            books.push(book);
        } else {
            books[index] = book;
        }
        state.library_dirty = true;
        Ok(record)
    }
}

fn preserve_book_reading_state(book: &mut StoredBook, current: &StoredBook) {
    book.reading_status = current.reading_status.clone();
    book.cfi = current.cfi.clone();
    book.percentage = current.percentage;
    book.tag_ids = current.tag_ids.clone();
    book.last_read_at = book.last_read_at.max(current.last_read_at);
    book.updated_at = book.updated_at.max(current.updated_at);
}

static IMPORT_WORK_SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub(super) fn import_work_path(root: &Path, prefix: &str, name: &str) -> PathBuf {
    let sequence = IMPORT_WORK_SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let name = name
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.') {
                character
            } else {
                '-'
            }
        })
        .collect::<String>();
    root.join(format!(".{prefix}-{}-{sequence}-{name}", std::process::id()))
}

pub(super) struct BookFileTransaction {
    scope: BookFileScope,
    book_dir: PathBuf,
    book_dir_existed: bool,
    backup_dir: PathBuf,
    moved: Vec<(PathBuf, PathBuf)>,
    prepared: bool,
}

#[derive(Clone, Copy)]
enum BookFileScope {
    Book,
    State,
    Cover,
    WorkingCopy { managed_text: bool },
    ManagedSource { cover: bool },
}

impl BookFileScope {
    fn targets(self, book_dir: &Path) -> io::Result<Vec<PathBuf>> {
        let mut targets = match self {
            Self::State => return Ok(vec![book_dir.join(STATE_FILE)]),
            Self::WorkingCopy { managed_text } => {
                let mut paths = vec![book_dir.join(UNPACKED_DIR)];
                if managed_text {
                    paths.push(book_dir.join(SOURCE_TEXT_FILE));
                }
                return Ok(paths);
            }
            Self::ManagedSource { cover: false } => return Ok(vec![book_dir.join(BOOK_FILE)]),
            Self::ManagedSource { cover: true } => vec![book_dir.join(BOOK_FILE)],
            Self::Cover => Vec::new(),
            Self::Book => [BOOK_FILE, SOURCE_TEXT_FILE, UNPACKED_DIR]
                .map(|name| book_dir.join(name))
                .to_vec(),
        };
        for entry in fs::read_dir(book_dir)? {
            let entry = entry?;
            let path = entry.path();
            let included = if matches!(self, Self::Book) {
                entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| name.starts_with(&format!("{COVER_STEM}.")) || is_derived_cache_file_name(name))
            } else {
                book_assets::is_cover_file(&path) && !entry.file_type()?.is_dir()
            };
            if included {
                targets.push(path);
            }
        }
        Ok(targets)
    }
}

impl BookFileTransaction {
    pub(super) fn begin(storage: &AppStorage, id: &str) -> Result<Self, String> {
        Self::begin_scoped(storage, id, BookFileScope::Book)
    }

    pub(super) fn begin_state(storage: &AppStorage, id: &str) -> Result<Self, String> {
        Self::begin_scoped(storage, id, BookFileScope::State)
    }

    pub(super) fn begin_cover(storage: &AppStorage, id: &str) -> Result<Self, String> {
        Self::begin_scoped(storage, id, BookFileScope::Cover)
    }

    pub(super) fn begin_working_copy(storage: &AppStorage, id: &str, managed_text: bool) -> Result<Self, String> {
        Self::begin_scoped(storage, id, BookFileScope::WorkingCopy { managed_text })
    }

    pub(super) fn begin_managed_source(storage: &AppStorage, id: &str, cover: bool) -> Result<Self, String> {
        Self::begin_scoped(storage, id, BookFileScope::ManagedSource { cover })
    }

    fn begin_scoped(storage: &AppStorage, id: &str, scope: BookFileScope) -> Result<Self, String> {
        let book_dir = storage.book_dir(id);
        let book_dir_existed = book_dir.exists();
        fs::create_dir_all(&book_dir).map_err(|error| error.to_string())?;
        let backup_dir = import_work_path(&books_root(storage.root()), "import-backup", id);

        let mut transaction = Self {
            scope,
            book_dir,
            book_dir_existed,
            backup_dir,
            moved: Vec::new(),
            prepared: false,
        };
        if !book_dir_existed {
            transaction.prepared = true;
            return Ok(transaction);
        }
        let targets = scope
            .targets(&transaction.book_dir)
            .map_err(|error| error.to_string())?;
        fs::create_dir(&transaction.backup_dir).map_err(|error| error.to_string())?;
        for target in targets {
            let Some(name) = target.file_name() else {
                continue;
            };
            let backup = transaction.backup_dir.join(name);
            let result = match fs::symlink_metadata(&target) {
                Ok(_) => fs::rename(&target, &backup),
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => Err(error),
            };
            if let Err(error) = result {
                return match transaction.rollback() {
                    Ok(()) => Err(error.to_string()),
                    Err(rollback_error) => Err(format!("{error}; {rollback_error}")),
                };
            }
            transaction.moved.push((backup, target));
        }
        transaction.prepared = true;
        Ok(transaction)
    }

    pub(super) fn finish<T>(files: Vec<Self>, result: Result<T, String>) -> Result<T, String> {
        let value = match result {
            Ok(value) => value,
            Err(error) => return Err(Self::restore_all(files, error)),
        };
        for file in files {
            file.discard_backup();
        }
        Ok(value)
    }

    fn discard_backup(self) {
        if !self.book_dir_existed {
            return;
        }
        for (path, _) in self.moved {
            if let Err(error) = remove_import_artifact(&path) {
                eprintln!("Failed to clean up {}: {error}", path.display());
            }
        }
        if let Err(error) = fs::remove_dir(&self.backup_dir) {
            eprintln!("Failed to remove {}: {error}", self.backup_dir.display());
        }
    }

    fn restore_all(files: Vec<Self>, mut error: String) -> String {
        for file in files.into_iter().rev() {
            if let Err(rollback) = file.rollback() {
                error.push_str(&format!("; failed to restore book files: {rollback}"));
            }
        }
        error
    }

    pub(super) fn rollback(self) -> Result<(), String> {
        let mut errors = Vec::new();
        // Until preparation completes, paths not in `moved` still contain originals.
        if self.prepared {
            let current_targets = self.scope.targets(&self.book_dir).map_err(|error| {
                format!(
                    "Cannot inspect {}; backup retained at {}: {error}",
                    self.book_dir.display(),
                    self.backup_dir.display()
                )
            })?;
            for target in current_targets {
                if let Err(error) = remove_import_artifact(&target) {
                    errors.push(format!("Cannot remove {}: {error}", target.display()));
                }
            }
        }
        for (backup, target) in self.moved {
            if let Err(error) = fs::rename(&backup, &target) {
                errors.push(format!(
                    "Cannot restore {} to {}: {error}",
                    backup.display(),
                    target.display()
                ));
            }
        }
        if !errors.is_empty() {
            return Err(format!(
                "{}; backup retained at {}",
                errors.join("; "),
                self.backup_dir.display()
            ));
        }
        // Remove only empty directories, never unexpected files or recovery material.
        let empty_dir = if self.book_dir_existed {
            self.backup_dir
        } else {
            self.book_dir
        };
        fs::remove_dir(&empty_dir).map_err(|error| format!("Cannot remove {}: {error}", empty_dir.display()))?;
        Ok(())
    }
}

pub(super) struct ImportBatch {
    pub(super) index: BookImportLookupIndex,
    pending_deletes: Vec<PathBuf>,
}

impl ImportBatch {
    pub(super) fn new(storage: &AppStorage) -> Result<Self, String> {
        Ok(Self {
            index: BookImportLookupIndex::load(storage)?,
            pending_deletes: Vec::new(),
        })
    }

    pub(super) fn for_external(storage: &AppStorage) -> Result<Self, String> {
        let state = storage.lock_state()?;
        let index = BookImportLookupIndex::build(&state.library.books, false);
        Ok(Self {
            index,
            pending_deletes: Vec::new(),
        })
    }

    pub(super) fn finish_book<T>(
        &mut self,
        files: Option<BookFileTransaction>,
        result: Result<T, String>,
    ) -> Result<T, String> {
        let Some(files) = files else { return result };
        if result.is_err() || !files.moved.iter().any(|(_, target)| target.ends_with(UNPACKED_DIR)) {
            return BookFileTransaction::finish(vec![files], result);
        }
        // Only recursive removal of replaced publications needs background work.
        match deletion::rename_path_for_deletion(&files.backup_dir) {
            Ok(Some(path)) => self.pending_deletes.push(path),
            Ok(None) => {}
            Err(error) => eprintln!("Failed to clean up imported book files: {error}"),
        }
        result
    }

    pub(super) fn commit(self, storage: &AppStorage, tasks: &TaskService) -> Result<(), String> {
        deletion::enqueue_pending_delete_cleanup(tasks, self.pending_deletes);
        storage
            .flush_content_dirty()
            .inspect_err(|error| eprintln!("Failed to save imported books: {error}"))
    }
}

fn remove_import_artifact(path: &Path) -> Result<(), String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.to_string()),
    };
    if metadata.file_type().is_dir() {
        fs::remove_dir_all(path).map_err(|error| error.to_string())
    } else {
        fs::remove_file(path).map_err(|error| error.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_import_rollback_preserves_unrestored_backup() {
        let root = std::env::temp_dir().join(format!(
            "flow-reader-import-restore-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let book_dir = root.join("book");
        let backup_dir = root.join("backup");
        fs::create_dir_all(&backup_dir).unwrap();
        // A file blocks access to the destination directory on every platform.
        fs::write(&book_dir, b"unrelated blocker").unwrap();
        let backup = backup_dir.join(SOURCE_TEXT_FILE);
        fs::write(&backup, b"original source").unwrap();
        let transaction = BookFileTransaction {
            scope: BookFileScope::Book,
            book_dir: book_dir.clone(),
            book_dir_existed: true,
            backup_dir: backup_dir.clone(),
            moved: vec![(backup.clone(), book_dir.join(SOURCE_TEXT_FILE))],
            prepared: true,
        };
        assert!(transaction.rollback().is_err());
        assert_eq!(fs::read(backup).unwrap(), b"original source");
        assert_eq!(fs::read(&book_dir).unwrap(), b"unrelated blocker");
        fs::remove_dir_all(root).unwrap();
    }
}
