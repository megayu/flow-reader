import assert from 'node:assert/strict'

import { test, vi } from 'vitest'

import type { BookRecord } from '../../src/storage/types'
import { createTestBook } from '../support/book-fixtures'

const native = vi.hoisted(() => ({ invokeStorage: vi.fn() }))
vi.mock('../../src/storage/native', () => native)

test('failed folder tags still deliver the imported revision for reader refresh', async () => {
  const { applyFolderImportTagsToResult } = await import('../../src/file')
  const book = createTestBook({ sourcePath: 'Shelf/book.epub', sourceRevision: 2 })
  const imported = { imported: 1, books: [book], failures: [], skipped: [] }
  native.invokeStorage.mockRejectedValueOnce(new Error('Tag write failed'))
  const result = await applyFolderImportTagsToResult(imported, {
    candidates: [
      {
        path: book.sourcePath,
        format: 'epub',
        rootDirectory: 'Shelf',
        intermediateDirectories: [],
        directDirectory: 'Shelf',
      },
    ],
    tagRules: { rootDirectory: true, intermediateDirectories: false, directDirectory: false },
  })
  assert.deepEqual(result, { ...imported, folderTagsFailed: true })
})

test('keeps every completed book when a mixed import stops after reporting progress', async () => {
  vi.resetModules()
  const { db, importEpubPaths, importTextPaths, runBookImportBatch } = await import('../../src/storage/client')
  const committed = createTestBook({ id: 'accepted' })
  const second = createTestBook({ id: 'second' })
  native.invokeStorage.mockResolvedValueOnce([])
  await db.books.toArray()
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { transformCallback: () => 1 } })
  try {
    native.invokeStorage.mockImplementationOnce(async (_, { onProgress }) => {
      onProgress.onmessage({ book: committed, addedToLibrary: true })
      return { books: [], failures: [], skipped: [] }
    })
    native.invokeStorage.mockImplementationOnce(async (_, { onProgress }) => {
      onProgress.onmessage({ book: second, addedToLibrary: true })
      assert.equal(db.books.peekImport()?.addedBooks.length, 2)
      throw new Error('Import interrupted')
    })
    await assert.rejects(
      runBookImportBatch(async (batch) => {
        await importEpubPaths(['first.epub'], { batch })
        await importTextPaths([{ path: 'second.txt' }], { batch })
      }),
      /Import interrupted/,
    )
    assert.equal(db.books.peekImport(), undefined)
    assert.deepEqual(
      db.books.peekAll()?.map((book) => book.id),
      [committed.id, second.id],
    )
  } finally {
    vi.unstubAllGlobals()
    vi.resetModules()
  }
})

test('publishes imported content without reverting local progress since the preview', async () => {
  vi.resetModules()
  const { db, importEpubPaths } = await import('../../src/storage/client')
  const book = createTestBook({ cfi: 'previous', percentage: 0.2, lastReadAt: 100 })
  native.invokeStorage.mockResolvedValueOnce([book])
  await db.books.toArray()
  vi.stubGlobal('window', { __TAURI_INTERNALS__: { transformCallback: () => 1 } })
  try {
    native.invokeStorage.mockImplementationOnce(async (_, { onProgress }) => {
      onProgress.onmessage({ book: { ...book, sourceRevision: 2 } })
      db.books.updateCachedFields(book.id, { cfi: 'current', percentage: 0.1, lastReadAt: 200 })
      return { books: [], failures: [], skipped: [] }
    })
    await importEpubPaths(['book.epub'])
    const saved = db.books.peek(book.id)
    assert.equal(saved?.sourceRevision, 2)
    assert.equal(saved?.cfi, 'current')
    assert.equal(saved?.percentage, 0.1)
    assert.equal(saved?.lastReadAt, 200)
  } finally {
    vi.unstubAllGlobals()
    vi.resetModules()
  }
})

test('repairs the cached reading summary without replacing newer local progress', async () => {
  const { db } = await import('../../src/storage/client')
  const previous = createTestBook({ cfi: 'old-position', percentage: 0.2, updatedAt: 50, lastReadAt: 60 })
  native.invokeStorage.mockResolvedValueOnce([previous])
  await db.books.toArray()
  const saved = { ...previous, cfi: 'saved-position', percentage: 0.8, updatedAt: 100, lastReadAt: 200 }
  native.invokeStorage.mockResolvedValueOnce(saved)
  await db.books.get(previous.id)
  assert.equal(db.books.peek(previous.id)?.cfi, saved.cfi)
  assert.equal(db.books.peek(previous.id)?.percentage, saved.percentage)
  assert.equal(db.books.peek(previous.id)?.updatedAt, saved.updatedAt)
  assert.equal(db.books.peek(previous.id)?.lastReadAt, saved.lastReadAt)

  const pending = Promise.withResolvers<BookRecord>()
  native.invokeStorage.mockReturnValueOnce(pending.promise)
  const reading = db.books.get(previous.id)
  db.books.updateCachedFields(previous.id, { cfi: 'current-position', percentage: 0.9, lastReadAt: 300 })
  pending.resolve(saved)
  await reading
  assert.equal(db.books.peek(previous.id)?.cfi, 'current-position')
  assert.equal(db.books.peek(previous.id)?.percentage, 0.9)
  assert.equal(db.books.peek(previous.id)?.lastReadAt, 300)

  native.invokeStorage.mockResolvedValueOnce(saved)
  await db.books.get(previous.id)
  assert.equal(db.books.peek(previous.id)?.cfi, 'current-position')
  assert.equal(db.books.peek(previous.id)?.lastReadAt, 300)
})

test('publishes book metadata only after save and preserves reading progress recorded in flight', async () => {
  vi.resetModules()
  const { db } = await import('../../src/storage/client')
  const book = createTestBook()
  const metadata = { ...book.metadata, title: 'Revised title', creator: 'New author' }
  native.invokeStorage.mockResolvedValueOnce([book])
  const before = await db.books.toArray()
  const snapshots: (BookRecord[] | undefined)[] = []
  const unsubscribe = db.subscribe('books', () => snapshots.push(db.books.peekAll()))

  try {
    native.invokeStorage.mockRejectedValueOnce(new Error('Save failed'))
    await assert.rejects(db.books.update(book.id, { metadata }), /Save failed/)
    assert.deepEqual(before[0]?.metadata, book.metadata)
    assert.deepEqual(snapshots, [])

    const pending = Promise.withResolvers<null>()
    native.invokeStorage.mockReturnValueOnce(pending.promise)
    const save = db.books.update(book.id, { metadata })
    assert.deepEqual(db.books.peek(book.id)?.metadata, book.metadata)
    const progress = { cfi: 'new-position', percentage: 0.75, updatedAt: Date.now() + 10_000 }
    db.books.updateCachedFields(book.id, progress)
    pending.resolve(null)
    await save

    const after = await db.books.toArray()
    assert.notEqual(after, before)
    assert.deepEqual(snapshots, [after])
    assert.deepEqual(before[0]?.metadata, book.metadata)
    assert.deepEqual(after[0], { ...before[0], ...progress, metadata })
  } finally {
    unsubscribe()
  }
})
