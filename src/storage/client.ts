import { Channel } from '@tauri-apps/api/core'

import { RecentReadingModel } from '../library/recentReading'
import type { Settings } from '../settings/configuration'

import { protectedRanges, remapEpubPositions } from './epubSplit'
import { storagePathToUrl as filePathToUrl, invokeStorage as invoke } from './native'
import type {
  BookCacheClearProgress,
  BookExportFormat,
  BookImportProgress,
  BookImportResult,
  BookModeSwitchResolution,
  BookReaderPreparation,
  BookRecord,
  BookStateCheckpointInput,
  BookTextReplaceResult,
  BookTextReplaceTarget,
  CoverRecord,
  FolderImportTagAssignment,
  LibraryPins,
  LibraryTagRecord,
  ReadingStatus,
  TextImportSelection,
} from './types'

type Listener = () => void
type TableName = 'books' | 'bookImports' | 'covers' | 'pins' | 'recentBooks' | 'tags'
const readingSummaryFields = ['cfi', 'percentage', 'updatedAt', 'lastReadAt'] as const

interface BookImportCache {
  books: Map<string, BookRecord>
  addedBooks: BookRecord[]
  covers: Map<string, CoverRecord>
}

let bookImportCache: BookImportCache | undefined

const listeners = new Map<TableName, Set<Listener>>()
let booksCache: BookRecord[] | undefined
let booksCacheEpoch = 0
let booksListPromise: Promise<BookRecord[]> | undefined
let coversCache: CoverRecord[] | undefined
let tagsCache: LibraryTagRecord[] | undefined
let pinsCache: LibraryPins | undefined
const recentReading = new RecentReadingModel()
let recentBooksLoaded = false
let recentBooksPromise: Promise<string[]> | undefined
const pendingNativeWrites = new Set<Promise<unknown>>()

function beginBooksMutation() {
  booksCacheEpoch++
}

function subscribe(table: TableName, listener: Listener) {
  let set = listeners.get(table)
  if (!set) {
    set = new Set()
    listeners.set(table, set)
  }
  set.add(listener)

  return () => {
    set?.delete(listener)
  }
}

function notify(...tables: TableName[]) {
  tables.forEach((table) => {
    listeners.get(table)?.forEach((listener) => listener())
  })
}

function stripBookState(book: BookRecord): BookRecord {
  // Native records omit normal archive mode and absent counts. Clear both on cache updates.
  return {
    ...book,
    archive: book.archive,
    wordCount: book.wordCount,
    annotations: [],
    definitions: [],
    configuration: undefined,
  }
}

// A content command can return a snapshot taken before a local turn or status change.
function mergeContentSummary(current: BookRecord, incoming: BookRecord) {
  incoming.readingStatus = current.readingStatus
  incoming.tagIds = current.tagIds
  if ((current.updatedAt ?? 0) > (incoming.updatedAt ?? 0)) incoming.updatedAt = current.updatedAt
  if ((current.lastReadAt ?? 0) > (incoming.lastReadAt ?? 0)) {
    incoming.lastReadAt = current.lastReadAt
    incoming.cfi = current.cfi
    incoming.percentage = current.percentage
  }
  return incoming
}

function upsertCachedBook(book: BookRecord) {
  if (book.scope !== 'library' || !booksCache) return

  const cacheableBook = stripBookState(book)
  const cached = booksCache.find((candidate) => candidate.id === book.id)
  if (cached) Object.assign(cached, mergeContentSummary(cached, cacheableBook))
  else booksCache.push(cacheableBook)
  booksCache = [...booksCache]
}

function updateCachedBook(id: string, changes: Partial<BookRecord>) {
  const book = booksCache?.find((candidate) => candidate.id === id)
  if (book) Object.assign(book, changes)
}

function cacheBooks(books: BookRecord[]) {
  booksCache = books.filter((book) => book.scope === 'library').map(stripBookState)
}

function upsertCachedBooks(books: BookRecord[]) {
  if (!books.length || !booksCache) return

  const updates = new Map(
    books.filter((book) => book.scope === 'library').map((book) => [book.id, stripBookState(book)]),
  )
  if (!updates.size) return

  const seen = new Set<string>()
  const next = booksCache.map((book) => {
    const update = updates.get(book.id)
    if (!update) return book
    seen.add(book.id)
    return mergeContentSummary(book, update)
  })
  updates.forEach((book) => {
    if (!seen.has(book.id)) next.push(book)
  })
  booksCache = next
}

function forgetBooks(ids: string[]) {
  if (booksCache) {
    const removed = new Set(ids)
    booksCache = booksCache.filter((book) => !removed.has(book.id))
  }
}

function rememberCovers(covers: CoverRecord[]) {
  coversCache = covers.map(normalizeCoverRecord)
  return coversCache
}

function upsertCachedById<T extends { id: string }>(items: T[], value: T) {
  const index = items.findIndex((item) => item.id === value.id)
  return index >= 0 ? [...items.slice(0, index), value, ...items.slice(index + 1)] : [...items, value]
}

function rememberCover(cover: CoverRecord) {
  if (!coversCache) return
  coversCache = upsertCachedById(coversCache, normalizeCoverRecord(cover))
}

function forgetCovers(ids: string[]) {
  if (!ids.length || !coversCache?.length) return
  if (ids.length === 1) {
    coversCache = coversCache.filter((cover) => cover.id !== ids[0])
    return
  }

  const removed = new Set(ids)
  coversCache = coversCache.filter((cover) => !removed.has(cover.id))
}

function rememberTags(tags: LibraryTagRecord[]) {
  tagsCache = tags
}

function rememberTag(tag: LibraryTagRecord) {
  if (!tagsCache) return
  tagsCache = upsertCachedById(tagsCache, tag)
}

function applyTagBookUpdates(books: BookRecord[]) {
  if (!books.length || !booksCache?.length) return

  const updates = new Map(books.map((book) => [book.id, book]))
  let next: BookRecord[] | undefined
  for (const [index, book] of booksCache.entries()) {
    const update = updates.get(book.id)
    if (!update) continue

    // Preserve any reading state updated while the tag command was in flight.
    next ??= booksCache.slice()
    next[index] = { ...book, tagIds: update.tagIds, updatedAt: Math.max(book.updatedAt ?? 0, update.updatedAt ?? 0) }
  }
  if (next) booksCache = next
}

function runTagMutation<T>(operation: () => Promise<T>) {
  const previousWrites = Promise.allSettled([...pendingNativeWrites])
  return trackNativeWrite(previousWrites.then(operation))
}

function rememberPins(pins: LibraryPins) {
  pinsCache = pins
}

async function updateLibraryPin(kind: 'author' | 'tag', id: string, pinned: boolean) {
  const pins = await trackNativeWrite(invoke('update_library_pin', { kind, id, pinned }))
  rememberPins(pins)
  notify('pins')
  return pins
}

function invalidatePins() {
  pinsCache = undefined
}

function loadRecentBooks() {
  if (recentBooksLoaded) return Promise.resolve(recentReading.snapshot())
  if (recentBooksPromise) return recentBooksPromise

  const request = invoke('get_recent_book_ids').then((ids) => {
    recentReading.replace([...recentReading.snapshot(), ...(ids ?? [])])
    recentBooksLoaded = true
    return recentReading.snapshot()
  })
  const tracked = request.finally(() => {
    if (recentBooksPromise === tracked) recentBooksPromise = undefined
  })
  recentBooksPromise = tracked
  return tracked
}

function trackNativeWrite<T>(promise: Promise<T>) {
  const tracked = promise.finally(() => {
    pendingNativeWrites.delete(tracked)
  })

  pendingNativeWrites.add(tracked)
  return tracked
}

async function waitForPendingNativeWrites() {
  while (pendingNativeWrites.size) {
    await Promise.allSettled(Array.from(pendingNativeWrites))
  }
}

async function fetchCurrentBooks(): Promise<BookRecord[]> {
  await waitForPendingNativeWrites()
  if (booksCache) return booksCache

  const requestEpoch = booksCacheEpoch
  const books = await invoke('list_books')
  if (requestEpoch !== booksCacheEpoch) return fetchCurrentBooks()

  cacheBooks(books)
  return booksCache ?? []
}

function loadBooks() {
  if (booksCache) return Promise.resolve(booksCache)
  if (booksListPromise) return booksListPromise

  const request = fetchCurrentBooks()
  const tracked = request.finally(() => {
    if (booksListPromise === tracked) booksListPromise = undefined
  })
  booksListPromise = tracked
  return tracked
}

function addCacheBuster(url: string, version: string | number = Date.now()) {
  return `${url}${url.includes('?') ? '&' : '?'}v=${encodeURIComponent(String(version))}`
}

function normalizeCoverRecord(record: CoverRecord) {
  const cover = record.cover ? filePathToUrl(record.cover) : null
  return {
    ...record,
    cover: cover ? addCacheBuster(cover) : null,
  }
}

export async function runBookImportBatch<T>(operation: (batch: BookImportCache) => Promise<T>) {
  // Register the whole batch before yielding so mixed-format imports cannot interleave.
  const previousWrites = Promise.allSettled([...pendingNativeWrites])
  return trackNativeWrite(
    previousWrites.then(async () => {
      beginBooksMutation()
      const batch: BookImportCache = { books: new Map(), addedBooks: [], covers: new Map() }
      bookImportCache = batch
      notify('bookImports')
      try {
        return await operation(batch)
      } finally {
        // Progress reports completed books, including those imported before a later interruption.
        upsertCachedBooks([...batch.books.values()])
        if (coversCache && batch.covers.size) {
          coversCache = coversCache.map((cover) => {
            const update = batch.covers.get(cover.id)
            batch.covers.delete(cover.id)
            return update ?? cover
          })
          for (const cover of batch.covers.values()) coversCache.push(cover)
        }
        bookImportCache = undefined
        if (batch.books.size) invalidatePins()
        notify('books', 'covers', 'pins', 'bookImports')
      }
    }),
  )
}

function logBookImportFailures(command: string, result: BookImportResult) {
  if (!import.meta.env.DEV) return

  for (const failure of result.failures) {
    console.error('[Flow Reader] Book import/open failed', { command, ...failure })
  }
}

type BookImportRequest =
  | { command: 'import_epub_paths'; args: { paths: string[] } }
  | { command: 'import_text_paths'; args: { imports: TextImportSelection[]; copySourceFiles?: boolean } }

async function importBooksWithProgress(
  request: BookImportRequest,
  onProgress: ((progress: BookImportProgress) => void) | undefined,
  batch?: BookImportCache,
): Promise<BookImportResult> {
  if (!batch) {
    return runBookImportBatch((batch) => importBooksWithProgress(request, onProgress, batch))
  }

  const books = new Map<string, BookRecord>()
  const progressChannel = new Channel<BookImportProgress>((progress) => {
    // Accepted trade-off: large progress messages may arrive after the batch closes,
    // leaving a saved book out of the immediate results. This timing has not been
    // reproduced on desktop, so we avoid an extra IPC read to reconcile the batch.
    if (bookImportCache?.books !== batch.books) return
    if (progress.book) {
      const received = batch.books.has(progress.book.id)
      books.set(progress.book.id, progress.book)
      batch.books.set(progress.book.id, progress.book)
      if (!received && progress.addedToLibrary) batch.addedBooks.push(progress.book)
    }
    if (progress.cover) batch.covers.set(progress.cover.id, normalizeCoverRecord(progress.cover))
    bookImportCache = { ...batch }
    notify('bookImports')
    onProgress?.(progress)
  })
  const result =
    request.command === 'import_epub_paths'
      ? await invoke('import_epub_paths', { ...request.args, onProgress: progressChannel })
      : await invoke('import_text_paths', { ...request.args, onProgress: progressChannel })
  logBookImportFailures(request.command, result)
  result.books.forEach((book) => {
    books.set(book.id, book)
    batch.books.set(book.id, book)
  })
  if (result.books.length && coversCache) {
    try {
      const fallbackCovers = await invoke('list_covers', {
        ids: result.books.map((book) => book.id),
      })
      fallbackCovers.forEach((cover) => batch.covers.set(cover.id, normalizeCoverRecord(cover)))
    } catch (error) {
      coversCache = undefined
      console.error(error)
    }
  }
  return { ...result, books: [...books.values()] }
}

async function switchContentMode(id: string, editable: boolean, resolution?: BookModeSwitchResolution) {
  if (!editable) return invoke('switch_book_content_mode', { id, editable, resolution })
  const book = await invoke('get_book', { id })
  if (!book || !(book.cfi || book.annotations.length || book.configuration?.spread))
    return invoke('switch_book_content_mode', { id, editable })

  const protect = protectedRanges(book)
  const result = await invoke('switch_book_content_mode', { id, editable, resolution: { protect } })
  if (!result.splits?.length) return result

  const state = remapEpubPositions(book, result.splits)
  const revision = Math.max(book.sourceRevision, book.revision)
  return invoke('switch_book_content_mode', { id, editable, resolution: { split: { revision, state } } })
}

export const db = {
  subscribe,
  notify,
  waitForPendingWrites: waitForPendingNativeWrites,
  books: {
    peekImport() {
      return bookImportCache
    },
    async toArray() {
      return loadBooks()
    },
    async get(id: string): Promise<BookRecord | undefined> {
      const cached = booksCache?.find((book) => book.id === id)
      const previous = cached && readingSummaryFields.map((field) => cached[field])
      const book = await invoke('get_book', { id })
      // The native read can repair a stale summary. Preserve unsaved local state
      // and progress recorded in flight; never reinsert a deleted/replaced entry.
      if (
        book &&
        cached &&
        previous &&
        booksCache?.includes(cached) &&
        (book.lastReadAt ?? 0) >= (cached.lastReadAt ?? 0) &&
        (book.updatedAt ?? 0) >= (cached.updatedAt ?? 0) &&
        readingSummaryFields.every((field, index) => cached[field] === previous[index]) &&
        readingSummaryFields.some((field) => cached[field] !== book[field])
      ) {
        beginBooksMutation()
        Object.assign(cached, {
          cfi: book.cfi,
          percentage: book.percentage,
          updatedAt: book.updatedAt,
          lastReadAt: book.lastReadAt,
        })
        booksCache = [...booksCache]
        notify('books')
      }
      return book ?? undefined
    },
    peek(id: string) {
      return booksCache?.find((book) => book.id === id)
    },
    peekAll() {
      return booksCache
    },
    openDirectory(id: string) {
      return invoke('open_book_directory', { id })
    },
    revealSource(id: string) {
      return invoke('reveal_book_source', { id })
    },
    async getWordCount(id: string) {
      const { sourceRevision, revision } = db.books.peek(id) ?? {}
      const wordCount = await invoke('get_book_word_count', { id })
      const current = db.books.peek(id)
      if (current && current.sourceRevision === sourceRevision && current.revision === revision) {
        updateCachedBook(id, { wordCount })
      }
      return wordCount
    },
    updateCachedFields(
      id: string,
      changes: Partial<Pick<BookRecord, 'cfi' | 'lastReadAt' | 'percentage' | 'updatedAt'>>,
    ) {
      updateCachedBook(id, changes)
    },
    persistState(checkpoint: BookStateCheckpointInput, flush: boolean) {
      return trackNativeWrite(invoke('persist_book_state', { checkpoint, flush }))
    },
    async update(id: string, changes: Pick<BookRecord, 'metadata'>) {
      beginBooksMutation()
      const committedChanges = { ...changes, updatedAt: Date.now() }

      const updatedCover = await trackNativeWrite(
        invoke('update_book', {
          id,
          changes: committedChanges,
        }),
      )

      if (booksCache) {
        const cached = booksCache.find((book) => book.id === id)
        if (cached) {
          booksCache = upsertCachedById(booksCache, {
            ...cached,
            metadata: committedChanges.metadata,
            updatedAt: Math.max(cached.updatedAt ?? 0, committedChanges.updatedAt),
          })
        }
      }
      if (updatedCover) rememberCover(updatedCover)
      invalidatePins()
      notify(...(['books', updatedCover ? 'covers' : undefined, 'pins'].filter(Boolean) as TableName[]))
    },
    checkSourceStatuses(ids: string[]) {
      return invoke('check_book_source_statuses', {
        ids,
      })
    },
    checkContentModeSwitch(id: string, editable: boolean) {
      return invoke('check_book_content_mode_switch', { id, editable })
    },
    async switchContentMode(id: string, editable: boolean, resolution?: BookModeSwitchResolution) {
      beginBooksMutation()
      const result = await trackNativeWrite(switchContentMode(id, editable, resolution))
      if (result.book) {
        upsertCachedBook(result.book)
        notify('books')
      }
      return result
    },
    async bulkDelete(ids: string[]) {
      beginBooksMutation()
      await trackNativeWrite(invoke('delete_books', { ids }))
      forgetBooks(ids)
      forgetCovers(ids)
      invalidatePins()
      notify('books', 'covers', 'pins')
    },
    async updateReadingStatus(ids: string[], readingStatus: ReadingStatus | null) {
      beginBooksMutation()
      const updatedAt = Date.now()
      await trackNativeWrite(
        invoke('update_book_reading_status', {
          ids,
          readingStatus,
        }),
      )
      if (booksCache && ids.length) {
        const remaining = new Set(ids)
        let next: BookRecord[] | undefined
        for (const [index, book] of booksCache.entries()) {
          if (!remaining.delete(book.id)) continue
          if (book.readingStatus !== readingStatus) {
            next ??= booksCache.slice()
            next[index] = { ...book, readingStatus, updatedAt: Math.max(book.updatedAt ?? 0, updatedAt) }
          }
          if (!remaining.size) break
        }
        if (next) booksCache = next
      }
      notify('books')
    },
    updateTags(
      ids: string[],
      { addTagIds = [], removeTagIds = [] }: { addTagIds?: string[]; removeTagIds?: string[] },
    ) {
      return runTagMutation(async () => {
        beginBooksMutation()
        const books = await invoke('update_book_tags', { ids, addTagIds, removeTagIds })
        applyTagBookUpdates(books)
        notify('books')
      })
    },
  },
  tags: {
    async toArray() {
      if (tagsCache) return tagsCache

      const tags = await invoke('list_tags')
      rememberTags(tags)
      return tags
    },
    peekAll() {
      return tagsCache
    },
    create(name: string) {
      return runTagMutation(async () => {
        const tag = await invoke('create_tag', { name })
        if (tag) rememberTag(tag)
        notify('tags')
        return tag ?? undefined
      })
    },
    update(id: string, name: string) {
      return runTagMutation(async () => {
        const tag = await invoke('update_tag', { id, name })
        if (tag) rememberTag(tag)
        notify('tags')
        return tag ?? undefined
      })
    },
    deleteMany(ids: string[]) {
      return runTagMutation(async () => {
        beginBooksMutation()
        const books = await invoke('delete_tags', { ids })
        applyTagBookUpdates(books)
        const removed = new Set(ids)
        if (tagsCache) tagsCache = tagsCache.filter((tag) => !removed.has(tag.id))
        invalidatePins()
        notify('tags', 'books', 'pins')
      })
    },
    merge(ids: string[], target: { id?: string; name?: string }) {
      return runTagMutation(async () => {
        beginBooksMutation()
        const { tag, books } = await invoke('merge_tags', {
          ids,
          targetId: target.id,
          targetName: target.name,
        })
        applyTagBookUpdates(books)
        const removed = new Set(ids)
        if (tagsCache) tagsCache = tagsCache.filter((item) => !removed.has(item.id) || item.id === tag.id)
        rememberTag(tag)
        invalidatePins()
        notify('tags', 'books', 'pins')
        return tag
      })
    },
  },
  pins: {
    async get() {
      if (pinsCache) return pinsCache

      const pins = await invoke('get_library_pins')
      rememberPins(pins)
      return pins
    },
    peek() {
      return pinsCache
    },
    set(kind: 'author' | 'tag', id: string, pinned: boolean) {
      return updateLibraryPin(kind, id, pinned)
    },
  },
  recentBooks: {
    get: loadRecentBooks,
    peek() {
      return recentBooksLoaded ? recentReading.snapshot() : undefined
    },
    beginSession(bookId: string, baselineCfi?: string) {
      recentReading.beginSession(bookId, baselineCfi)
    },
    cancelSession(bookId: string) {
      recentReading.cancelSession(bookId)
    },
    record(bookId: string) {
      if (!recentReading.record(bookId)) return false
      notify('recentBooks')
      return true
    },
    observePosition(bookId: string, cfi: string | undefined, userNavigation: boolean) {
      if (!recentReading.observePosition(bookId, cfi, userNavigation)) return false
      notify('recentBooks')
      return true
    },
  },
  files: {
    reveal(path: string) {
      return invoke('reveal_exported_file', { path })
    },
    async openReader(id: string): Promise<BookReaderPreparation> {
      const result = await invoke('get_book_reader_source', { id })
      const updatedBook = result.updatedBook
      if (updatedBook) {
        beginBooksMutation()
        upsertCachedBook(updatedBook)
        notify('books')
      }
      return {
        source: {
          mode: result.mode,
          url: filePathToUrl(result.path),
          rootUrl: result.rootPath ? filePathToUrl(result.rootPath) : undefined,
          readingMetrics: result.readingMetrics,
          imageCandidates: result.imageCandidates?.map(filePathToUrl),
        },
        updatedBook,
      }
    },
    closeReader(id: string) {
      return invoke('release_book_reader_cache', { id })
    },
  },
  covers: {
    async toArray() {
      if (coversCache) return coversCache

      const covers = await invoke('list_covers', { ids: null })
      return rememberCovers(covers)
    },
    peekAll() {
      return coversCache
    },
  },
}

export async function importEpubPaths(
  paths: string[],
  {
    batch,
    onProgress,
  }: {
    batch?: BookImportCache
    onProgress?: (progress: BookImportProgress) => void
  } = {},
) {
  return importBooksWithProgress({ command: 'import_epub_paths', args: { paths } }, onProgress, batch)
}

export async function openExternalEpubPaths(paths: string[]) {
  await waitForPendingNativeWrites()
  beginBooksMutation()
  const result = await trackNativeWrite(invoke('open_external_epub_paths', { paths }))
  logBookImportFailures('open_external_epub_paths', result)
  // Opening a moved EPUB can repair the library's reference to its source.
  const references = result.books.filter((book) => book.scope === 'library' && !book.managed && !book.editable)
  if (references.length) {
    upsertCachedBooks(references)
    notify('books')
  }
  return result
}

export function getTextImportEncodings() {
  return invoke('get_text_import_encodings')
}

export async function previewTextImportPaths(paths: string[], encodings: Record<string, string> = {}) {
  return invoke('preview_text_import_paths', {
    paths,
    encodings,
  })
}

export async function importTextPaths(
  imports: TextImportSelection[],
  {
    copySourceFiles,
    batch,
    onProgress,
  }: {
    copySourceFiles?: boolean
    batch?: BookImportCache
    onProgress?: (progress: BookImportProgress) => void
  } = {},
) {
  return importBooksWithProgress(
    { command: 'import_text_paths', args: { imports, copySourceFiles } },
    onProgress,
    batch,
  )
}

export function scanImportFolder(root: string, recursive: boolean) {
  return invoke('scan_import_folder', { root, recursive })
}

export async function applyFolderImportTags(assignments: FolderImportTagAssignment[]) {
  if (!assignments.length) return { books: [], tags: tagsCache ?? [] }

  return runTagMutation(async () => {
    beginBooksMutation()
    const result = await invoke('apply_folder_import_tags', { assignments })
    applyTagBookUpdates(result.books)
    rememberTags(result.tags)
    notify('books', 'tags')
    return result
  })
}

export async function searchBookText(id: string, keyword: string, limit?: number, signal?: AbortSignal) {
  if (signal?.aborted) return []
  const requestId = signal ? crypto.randomUUID() : undefined
  let started = false
  const cancel = () => {
    if (started && requestId) {
      void invoke('cancel_book_text_search', { requestId }).catch((error) => {
        console.error('Failed to cancel book search', error)
      })
    }
  }
  const onStarted = signal
    ? new Channel<null>(() => {
        started = true
        if (signal.aborted) cancel()
      })
    : undefined
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    return await invoke('search_book_text', {
      id,
      query: { keyword, limit },
      request: requestId && onStarted ? { id: requestId, onStarted } : undefined,
    })
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
}

export function loadBookImageIndex(id: string) {
  return invoke('load_book_image_index', { id })
}

export function replaceBookText(
  input: { id: string; expectedRevision: number; target: BookTextReplaceTarget; oldText: string; newText: string },
  afterSave: (result: BookTextReplaceResult) => Promise<void>,
) {
  beginBooksMutation()
  // Close must wait for the displayed position and checkpoint produced by the edit.
  return trackNativeWrite(
    invoke('replace_book_text', input).then(async (result) => {
      upsertCachedBook(result.book)
      notify('books')
      try {
        await afterSave(result)
      } catch (error) {
        console.error(error)
      }
    }),
  )
}

export async function exportBook(id: string, format: BookExportFormat, outputPath: string) {
  beginBooksMutation()
  const book = await trackNativeWrite(invoke('export_book', { id, format, outputPath }))
  if (book) {
    upsertCachedBook(book)
    notify('books')
    return book
  }
  return undefined
}

export async function clearBookCaches(
  discardUnexportedEdits: boolean,
  preservedUnpackedBookIds: string[],
  onProgress: (progress: BookCacheClearProgress) => void,
) {
  onProgress({ completed: 0, total: 0 })
  const progressChannel = new Channel<BookCacheClearProgress>(onProgress)

  beginBooksMutation()
  const books = await trackNativeWrite(
    invoke('clear_book_caches', {
      discardUnexportedEdits,
      preservedUnpackedBookIds,
      onProgress: progressChannel,
    }),
  )
  upsertCachedBooks(books)
  if (books.length) notify('books')
  return books
}

export function cleanupExternalBook(id: string) {
  return trackNativeWrite(invoke('cleanup_external_book', { id }))
}

export async function getSettingsFromStorage() {
  return invoke('get_settings')
}

export async function updateSettingsInStorage(settings: Settings, flush: boolean) {
  await trackNativeWrite(invoke('update_settings', { settings, flush }))
}

export async function flushSettingsInStorage() {
  await trackNativeWrite(invoke('flush_settings'))
}

export function loadBookSearchExcerpts(id: string, keyword: string, positions: [number, number][]) {
  return invoke('search_book_text', { id, query: { keyword, positions } })
}
