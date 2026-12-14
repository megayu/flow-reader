use super::*;

pub(super) struct StorageState {
    pub(super) library: Library,
    pub(super) library_dirty: bool,
    pub(super) settings_dirty: bool,
    pub(super) settings: Value,
    pub(super) text_import_rules: TextImportRulesInput,
}

impl StorageState {
    pub(super) fn new(library: Library, settings: Value) -> Self {
        let text_import_rules = settings::text_import_rules_from_settings(&settings);
        Self {
            library,
            library_dirty: false,
            settings_dirty: false,
            settings,
            text_import_rules,
        }
    }
}

// All mutations take the writer before touching live state. Reads can continue
// against the last published library while a candidate is being saved.
pub(super) struct StorageWriter<'a> {
    storage: &'a AppStorage,
    _guard: std::sync::MutexGuard<'a, ()>,
}

impl StorageWriter<'_> {
    pub(super) fn state(&self) -> Result<std::sync::MutexGuard<'_, StorageState>, String> {
        self.storage.lock_state_mut()
    }

    pub(super) fn commit<T>(&mut self, prepare: impl FnOnce(&mut Library) -> Result<T, String>) -> Result<T, String> {
        self.commit_if_changed(|library| prepare(library).map(|result| (result, true)))
    }

    pub(super) fn commit_if_changed<T>(
        &mut self,
        prepare: impl FnOnce(&mut Library) -> Result<(T, bool), String>,
    ) -> Result<T, String> {
        let mut next = self.state()?.library.clone();
        let (result, changed) = prepare(&mut next)?;
        if changed {
            write_json(&library_path(self.storage.root())?, &next)?;
            // The file has already been replaced. Publish before releasing the writer.
            let mut state = self
                .storage
                .inner
                .state
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            std::mem::swap(&mut state.library, &mut next);
            state.library_dirty = false;
        }
        Ok(result)
    }
}

impl AppStorage {
    pub(super) fn lock_state(&self) -> Result<impl std::ops::Deref<Target = StorageState> + '_, String> {
        self.lock_state_mut()
    }

    fn lock_state_mut(&self) -> Result<std::sync::MutexGuard<'_, StorageState>, String> {
        self.inner
            .state
            .lock()
            .map_err(|_| "storage state lock poisoned".to_string())
    }

    pub(super) fn writer(&self) -> Result<StorageWriter<'_>, String> {
        let guard = self
            .inner
            .write_lock
            .lock()
            .map_err(|_| "storage write lock poisoned".to_string())?;
        Ok(StorageWriter {
            storage: self,
            _guard: guard,
        })
    }

    pub fn flush_for_exit(&self) {
        if let Err(error) = self.flush_all_derived_caches() {
            eprintln!("Failed to flush derived book caches: {error}");
        }
        if let Err(error) = self.flush_all_dirty() {
            eprintln!("Failed to flush app storage: {error}");
        }
    }

    pub(super) fn flush_content_dirty(&self) -> Result<(), String> {
        self.flush_selected_dirty(true, false)
    }

    pub(super) fn flush_settings_dirty(&self) -> Result<(), String> {
        self.flush_selected_dirty(false, true)
    }

    pub(super) fn flush_all_dirty(&self) -> Result<(), String> {
        self.flush_selected_dirty(true, true)
    }

    fn flush_selected_dirty(&self, flush_library: bool, flush_settings: bool) -> Result<(), String> {
        let writer = self.writer()?;
        let (library, settings) = {
            let state = writer.state()?;
            (
                (flush_library && state.library_dirty).then(|| state.library.clone()),
                (flush_settings && state.settings_dirty).then(|| state.settings.clone()),
            )
        };
        if let Some(library) = library {
            write_json(&library_path(self.root())?, &library)?;
            writer.state()?.library_dirty = false;
        }
        if let Some(settings) = settings {
            write_json(&settings_path(self.root())?, &settings)?;
            writer.state()?.settings_dirty = false;
        }
        Ok(())
    }
}
