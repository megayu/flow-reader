use crate::storage_activity::StorageAccess;

use super::*;
use std::collections::HashSet;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookStateCheckpoint {
    pub(super) cfi: Option<String>,
    pub(super) percentage: Option<f64>,
    #[serde(default)]
    pub(super) definitions: Vec<String>,
    #[serde(default)]
    pub(super) annotations: Vec<Value>,
    pub(super) configuration: Option<Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookStateCheckpointInput {
    pub(super) id: String,
    pub(super) state: BookStateCheckpoint,
    pub(super) state_updated_at: Option<u64>,
    pub(super) last_read_at: Option<u64>,
}

#[tauri::command]
pub async fn persist_book_state(
    storage: StorageAccess<'_, AppStorage>,
    checkpoint: BookStateCheckpointInput,
    flush: bool,
) -> Result<(), String> {
    let storage = (*storage).clone();
    tauri::async_runtime::spawn_blocking(move || {
        if flush {
            persist_book_states_and_flush(&storage, vec![checkpoint])
        } else {
            apply_book_state_checkpoints(&storage, vec![checkpoint])
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

pub(super) fn persist_book_states_and_flush(
    storage: &AppStorage,
    books: Vec<BookStateCheckpointInput>,
) -> Result<(), String> {
    apply_book_state_checkpoints(storage, books)?;
    storage.flush_content_dirty()
}

pub(super) fn apply_book_state_checkpoints(
    storage: &AppStorage,
    books: Vec<BookStateCheckpointInput>,
) -> Result<(), String> {
    if books.is_empty() {
        return Ok(());
    }

    let writer = storage.writer()?;
    let state = writer.state()?;
    let mut seen = HashSet::with_capacity(books.len());
    let mut resolved = Vec::with_capacity(books.len());

    for checkpoint in &books {
        if checkpoint.id.is_empty() || !is_valid_book_storage_id(&checkpoint.id) {
            return Err("Invalid book id".to_string());
        }
        if !seen.insert(checkpoint.id.as_str()) {
            return Err(format!("Duplicate book checkpoint: {}", checkpoint.id));
        }

        let index = state
            .library
            .books
            .iter()
            .position(|book| book.id == checkpoint.id)
            .ok_or_else(|| format!("Book not found: {}", checkpoint.id))?;
        let book = &state.library.books[index];
        resolved.push((
            index,
            book.updated_at.max(checkpoint.state_updated_at),
            book.last_read_at.max(checkpoint.last_read_at),
        ));
    }
    drop(state);

    for (checkpoint, (index, updated_at, last_read_at)) in books.into_iter().zip(resolved) {
        storage.write_book_state(
            &checkpoint.id,
            &BookState {
                version: BOOK_STATE_VERSION,
                updated_at,
                last_read_at,
                cfi: checkpoint.state.cfi.clone(),
                percentage: checkpoint.state.percentage,
                definitions: checkpoint.state.definitions,
                annotations: checkpoint.state.annotations,
                configuration: checkpoint.state.configuration,
            },
        )?;
        // Publish each summary only after its state commits. A later book may fail.
        let mut state = writer.state()?;
        let book = &mut state.library.books[index];
        book.cfi = checkpoint.state.cfi;
        book.percentage = checkpoint.state.percentage;
        book.updated_at = updated_at;
        book.last_read_at = last_read_at;
        state.library_dirty = true;
    }
    Ok(())
}
