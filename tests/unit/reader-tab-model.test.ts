import assert from 'node:assert/strict'

import { proxy } from 'valtio/vanilla'
import { test, vi } from 'vitest'

import { annotationEdits } from '../../src/models/reader/annotationEdit.ts'
import * as readerModelModule from '../../src/models/reader/model.ts'
import { normalizeTextReplacement } from '../../src/models/reader/textEdit.ts'
import { type BookModeSwitchResult, db } from '../../src/storage'
import { createTestBook } from '../support/book-fixtures.ts'

const readerModel = readerModelModule as Record<string, any>

async function testClosingBackgroundTabsPreservesTheSelectedTab() {
  const books = ['A', 'B', 'C', 'D'].map((id) => createTestBook({ id, name: `${id}.epub` }))
  const reader = new readerModel.Reader()
  books.forEach((book) => reader.addTab(book))
  reader.selectTab(2)
  reader.tabs.forEach((tab: any) => {
    tab.destroy = async () => undefined
  })
  const selectedTab = reader.focusedBookTab

  await reader.removeTab(0)
  assert.strictEqual(reader.focusedBookTab, selectedTab)

  await reader.removeTab(reader.tabs.length - 1)
  assert.strictEqual(reader.focusedBookTab, selectedTab)
}

test(testClosingBackgroundTabsPreservesTheSelectedTab.name, testClosingBackgroundTabsPreservesTheSelectedTab)

test('importing matching content promotes only the external book with the same identity', async () => {
  const reader = new readerModel.Reader()
  const original = reader.addTab(createTestBook({ id: 'library', sourceHash: 'old' }))
  const external = reader.addTab(createTestBook({ id: 'external', scope: 'external', editable: false }))
  const replacement = createTestBook({ id: 'library', sourceRevision: 2 })
  const persist = vi.spyOn(db.books, 'persistState').mockResolvedValue(undefined)
  const unpack = vi.spyOn(db.books, 'switchContentMode')
  try {
    const promoted = await reader.promoteExternalBooks([replacement])
    reader.refreshImportedBooks([replacement])
    assert.deepEqual([original.book.id, external.book.id], ['library', 'external'])
    assert.equal(external.book.scope, 'external')
    assert.equal(promoted.size, 0)

    const cfi = 'epubcfi(/6/4!/4/2)'
    const spine = { index: 1, href: 'part.xhtml' }
    const note = { cfi, spine, createdAt: 1, updatedAt: 1, color: 'red' as const, text: 'note' }
    const book = createTestBook({ id: 'external', revision: 2, cfi, annotations: [note] })
    unpack.mockResolvedValue({ book })
    const imported = [createTestBook({ id: 'external' })]
    await reader.promoteExternalBooks(imported)
    reader.refreshImportedBooks(imported)
    assert.deepEqual(external.book, book)
    assert.equal(external.contentReloadTarget, cfi)
  } finally {
    unpack.mockRestore()
    persist.mockRestore()
  }
})

test('saving library metadata updates the open tab without losing its position or unsaved highlight', async () => {
  const reader = proxy(new readerModel.Reader())
  const book = createTestBook({ cfi: 'current-position' })
  reader.addTab(book)
  const tab = reader.focusedBookTab
  const metadata = { ...book.metadata, title: 'Revised title', creator: 'New author' }
  const cfi = 'epubcfi(/6/2!/4/2,/1:0,/1:4)'
  const update = vi.spyOn(db.books, 'update').mockResolvedValue(undefined)
  try {
    await tab.putAnnotation(cfi, 'yellow', 'text', undefined, { href: 'one.xhtml', index: 0 })
    await reader.updateBookMetadata(book.id, metadata)
    assert.deepEqual(tab.book.metadata, metadata)
    assert.equal(tab.book.cfi, 'current-position')
    assert.equal(tab.book.annotations[0]?.cfi, cfi)
  } finally {
    update.mockRestore()
  }
})

test('a failed tab save keeps the new highlight available for a close retry', async () => {
  const reader = proxy(new readerModel.Reader())
  const book = createTestBook()
  reader.addTab(book)
  const cfi = 'epubcfi(/6/2!/4/2)'
  await reader.focusedBookTab.putAnnotation(cfi, 'yellow', 'highlight', undefined, { href: 'one.xhtml', index: 0 })
  const failure = new Error('Storage full')
  let savedCfi: string | undefined
  const persist = vi
    .spyOn(db.books, 'persistState')
    .mockRejectedValueOnce(failure)
    .mockImplementation(async (checkpoint) => {
      savedCfi = checkpoint.state.annotations[0]?.cfi
    })
  try {
    await assert.rejects(reader.closeBookTab(book.id), failure)
    assert.equal(reader.focusedBookTab?.book.annotations[0]?.cfi, cfi)
    await reader.closeBookTab(book.id)
    assert.equal(savedCfi, cfi)
    assert.equal(reader.tabs.length, 0)
  } finally {
    persist.mockRestore()
  }
})

test('fixed pages count retained sections while preserving the original CFI after a skipped resource', async () => {
  const tab = new readerModel.Reader().addTab(createTestBook())
  tab.sections = [0, 2, 3].map((index) => ({ index, href: `page-${index}.xhtml` }))
  tab.epub = { spine: { spineByIndex: { 0: 0, 2: 1, 3: 2 } } }
  const point = { index: 2, href: 'page-2.xhtml', cfi: 'epubcfi(/6/6!/4)', displayed: { page: 1, total: 1 } }
  const snapshot = {
    requestId: 1,
    location: { start: point, end: point },
    layout: { name: 'pre-paginated', divisor: 1 },
    visibleSectionIndexes: [2],
  }
  await tab.commitReaderOperation({ requestId: 1, finished: Promise.resolve(snapshot) }, {})
  assert.equal(tab.book.percentage, 2 / 3)
  assert.equal(tab.book.cfi, point.cfi)
})

test('closing a tab preserves the last valid position when the display has no matching section', async () => {
  const reader = new readerModel.Reader()
  const tab = reader.addTab(createTestBook({ cfi: 'last-valid', percentage: 0.72 }))
  tab.sections = [{ href: 'chapter.xhtml', index: 0 }]
  const point = { href: 'missing.xhtml', index: 3, cfi: 'fallback', displayed: { page: 1, total: 1 } }
  tab.currentLocation = { start: point, end: point }
  const persist = vi.spyOn(db.books, 'persistState').mockResolvedValue(undefined)
  try {
    await tab.flushForClose()
    const saved = persist.mock.calls[0]?.[0].state
    assert.equal(saved?.cfi, 'last-valid')
    assert.equal(saved?.percentage, 0.72)
  } finally {
    persist.mockRestore()
  }
})

test('managed TXT paragraph edits strip only outer line breaks and preserve word spacing', () => {
  const book = createTestBook({ managed: true, sourceFormat: 'txt' })
  const paragraph = { paragraphIndex: 0 }
  assert.equal(normalizeTextReplacement(book, paragraph, ' world '), ' world ')
  assert.equal(normalizeTextReplacement(book, paragraph, ' '), ' ')
  assert.equal(normalizeTextReplacement(book, paragraph, '\r\n\n first\nsecond\t \r\n'), ' first\nsecond\t ')
  assert.equal(normalizeTextReplacement(book, paragraph, '\n\n'), '')
})

test('text edits omit invalid XML characters before saving and rendering', () => {
  const text = 'A\fB\u0001\t字\u000b\n😀\ufffe\uffff'
  for (const sourceFormat of ['txt', 'epub'] as const) {
    const book = { managed: true, sourceFormat } as const
    assert.equal(normalizeTextReplacement(book, { paragraphIndex: 0 }, text), 'AB\t字\n😀')
  }
})

test('a committed edit reloads the saved revision when the selected view is gone', async () => {
  const reader = new readerModel.Reader()
  const book = createTestBook({ sourceRevision: 1, revision: 1 })
  const tab = reader.addTab(book)
  const updated = { ...book, revision: 2 }
  await reader.applyBookContentEdit(updated, 'chapter.xhtml', tab, {
    target: { sectionHref: 'chapter.xhtml' },
    oldText: 'old',
    newText: 'new',
  })
  assert.equal(tab.book.revision, 2)
  assert.equal(tab.contentReloadTarget, 'chapter.xhtml')
})

test('a saved text edit keeps highlight endpoints and notes when the view has gone away', async () => {
  const range = (start: number, end: number) => `epubcfi(/6/2!/4/2,/1:${start},/1:${end})`
  const spine = { href: 'chapter.xhtml', index: 0 }
  const persist = vi.spyOn(db.books, 'persistState').mockResolvedValue(undefined)
  try {
    for (const [before, after, text, expected, newText] of [
      [range(0, 2), range(0, 2), 'ab', 'ab', 'X'],
      [range(4, 6), range(3, 5), 'ef', 'ef', 'X'],
      [range(1, 6), range(1, 5), 'bcdef', 'bXef', 'X'],
      [range(2, 4), range(2, 3), 'cd', 'X', 'X'],
      [range(2, 3), range(2, 3), 'c', 'X', 'XYZ'],
      [range(3, 4), range(4, 5), 'd', 'Z', 'XYZ'],
      [range(3, 6), range(2, 5), 'def', 'Xef', 'X'],
      [range(3, 6), range(3, 6), 'def', 'Yef', 'XY'],
      [range(3, 6), range(4, 7), 'def', 'Zef', 'XYZ'],
      [range(3, 6), range(3, 7), 'def', '𠮷ef', 'X𠮷'],
      [range(3, 6), range(4, 7), 'def', 'def', 'cXd'],
      [range(3, 6), range(3, 5), 'def', 'ef', 'c'],
      [range(1, 3), range(1, 3), 'bc', 'bX', 'XYZ'],
      [range(1, 3), range(1, 3), 'bc', 'bc', 'cXd'],
      [range(1, 3), range(1, 2), 'bc', 'b', 'd'],
      [range(1, 3), range(1, 2), 'bc', 'b', ''],
      [range(1, 5), range(1, 5), 'bcde', 'bXYe', 'XY'],
      ['epubcfi(/6/2!/4,/2/1:4,/4/1:6)', 'epubcfi(/6/2!/4,/2/1:3,/4/1:6)', 'excerpt', 'excerpt', 'X'],
    ] as const) {
      const reader = proxy(new readerModel.Reader())
      const book = createTestBook()
      reader.addTab(book)
      const tab = reader.focusedBookTab
      await tab.putAnnotation(before, 'yellow', text, 'note', spine)
      await reader.applyBookContentEdit({ ...book, revision: 2 }, spine.href, tab, {
        target: { sectionHref: spine.href, textNodeText: 'abcdef', textNodeIndex: 0, startOffset: 2, endOffset: 4 },
        sectionIndex: spine.index,
        selectionCfi: range(2, 4),
        oldText: 'cd',
        newText,
      })
      const saved = persist.mock.calls.at(-1)?.[0].state.annotations
      assert.equal(saved?.[0]?.cfi, after)
      assert.equal(saved?.[0]?.notes, 'note')
      assert.equal(saved?.[0]?.text, expected)
      assert.equal(tab.overlayState.annotations[0].cfi, after)
    }
  } finally {
    persist.mockRestore()
  }
})

test('deleting text after an XML comment keeps the highlight before it', () => {
  // In <p>one<!-- split -->two</p> both fragments share the same CFI text step.
  const first = 'epubcfi(/6/2!/4/2,/1:0,/1:3)'
  const second = 'epubcfi(/6/2!/4/2,/1:3,/1:6)'
  const edits = annotationEdits(new Set([first, second]), {
    sectionIndex: 0,
    selectionCfi: second,
    target: { sectionHref: 'chapter.xhtml', textNodeText: 'two', textNodeIndex: 1, startOffset: 0, endOffset: 3 },
    oldText: 'two',
    newText: '',
  })
  assert.deepEqual(edits?.removed, new Set([second]))
  assert.equal(edits?.shifts.size, 0)
})

test('deleting a highlighted word frees its range for the next note even with trailing whitespace', async () => {
  const reader = proxy(new readerModel.Reader())
  const book = createTestBook()
  reader.addTab(book)
  const tab = reader.focusedBookTab
  const spine = { href: 'chapter.xhtml', index: 0 }
  const first = 'epubcfi(/6/2!/4/2,/1:2,/1:5)'
  const persist = vi.spyOn(db.books, 'persistState').mockResolvedValue(undefined)
  try {
    await tab.putAnnotation(first, 'yellow', 'ab', 'removed', spine)
    await tab.putAnnotation('epubcfi(/6/2!/4/2,/1:5,/1:8)', 'blue', 'cde', 'kept', spine)
    await reader.applyBookContentEdit({ ...book, revision: 2 }, spine.href, tab, {
      target: { sectionHref: spine.href, textNodeText: 'x ab cde', textNodeIndex: 0, startOffset: 1, endOffset: 4 },
      sectionIndex: 0,
      selectionCfi: 'epubcfi(/6/2!/4/2,/1:1,/1:4)',
      oldText: ' ab',
      newText: '',
    })
    const saved = persist.mock.calls.at(-1)![0].state.annotations
    assert.deepEqual(
      saved.map(({ cfi, notes, text }) => [cfi, notes, text]),
      [[first, 'kept', 'cde']],
    )
    assert.deepEqual(tab.overlayState.annotations, saved)
  } finally {
    persist.mockRestore()
  }
})

test('adjacent notes follow their text through consecutive edits regardless of creation order', async () => {
  const range = (start: number) => `epubcfi(/6/2!/4/2,/1:${start},/1:${start + 1})`
  const original = 'abcdef'
  const spine = { href: 'chapter.xhtml', index: 0 }
  const persist = vi.spyOn(db.books, 'persistState').mockResolvedValue(undefined)
  try {
    for (const order of ['cde', 'edc']) {
      const reader = proxy(new readerModel.Reader())
      const book = createTestBook()
      reader.addTab(book)
      const tab = reader.focusedBookTab
      for (const letter of order) {
        await tab.putAnnotation(range(original.indexOf(letter)), 'yellow', letter, `note on ${letter}`, spine)
      }
      for (const [step, text] of [original, original.slice(1)].entries()) {
        await reader.applyBookContentEdit({ ...book, revision: step + 2 }, spine.href, tab, {
          target: { sectionHref: spine.href, textNodeText: text, textNodeIndex: 0, startOffset: 0, endOffset: 1 },
          sectionIndex: spine.index,
          selectionCfi: range(0),
          oldText: text[0]!,
          newText: '',
        })
        const saved = persist.mock.calls.at(-1)![0].state.annotations
        const remaining = text.slice(1)
        assert.deepEqual(
          saved.map(({ cfi, notes }) => [cfi, notes]),
          Array.from(order, (letter) => [range(remaining.indexOf(letter)), `note on ${letter}`]),
        )
        assert.deepEqual(tab.overlayState.annotations, saved)
      }
    }
  } finally {
    persist.mockRestore()
  }
})

test('annotations that land on the same range keep the first color and both notes in reading order', async () => {
  const reader = proxy(new readerModel.Reader())
  const spine = { href: 'chapter.xhtml', index: 0 }
  const book = createTestBook()
  reader.addTab(book)
  const tab = reader.focusedBookTab
  const persist = vi.spyOn(db.books, 'persistState').mockResolvedValue(undefined)
  try {
    await tab.putAnnotation('epubcfi(/6/2!/4/2,/1:4,/1:6)', 'yellow', 'ef', 'second', spine)
    await tab.putAnnotation('epubcfi(/6/2!/4/2,/1:2,/1:6)', 'blue', 'cdef', 'first', spine)
    await reader.applyBookContentEdit({ ...book, revision: 2 }, spine.href, tab, {
      target: { sectionHref: spine.href, textNodeText: 'abcdef', textNodeIndex: 0, startOffset: 2, endOffset: 4 },
      sectionIndex: spine.index,
      selectionCfi: 'epubcfi(/6/2!/4/2,/1:2,/1:4)',
      oldText: 'cd',
      newText: '',
    })
    const annotations = persist.mock.calls.at(-1)![0].state.annotations
    assert.equal(annotations.length, 1)
    assert.equal(annotations[0]!.cfi, 'epubcfi(/6/2!/4/2,/1:2,/1:4)')
    assert.equal(annotations[0]!.text, 'ef')
    assert.equal(annotations[0]!.color, 'blue')
    assert.equal(annotations[0]!.notes, 'first\nsecond')
    assert.deepEqual(tab.overlayState.annotations, annotations)
  } finally {
    persist.mockRestore()
  }
})

test('app close captures changes completed by pending writes', async () => {
  const reader = proxy(new readerModel.Reader())
  reader.addTab(createTestBook())
  const tab = reader.focusedBookTab
  const cfi = 'epubcfi(/6/2!/4/2)'
  const pending = vi.spyOn(db, 'waitForPendingWrites').mockImplementationOnce(async () => {
    await tab.putAnnotation(cfi, 'yellow', 'highlight', undefined, { href: 'one.xhtml', index: 0 })
  })
  try {
    const checkpoints = await reader.collectAppCloseBookCheckpoints()
    assert.equal(checkpoints[0]?.state.annotations[0]?.cfi, cfi)
  } finally {
    pending.mockRestore()
  }
})

test('reader close reports resource release failures after disposing the rendering', async () => {
  const reader = new readerModel.Reader()
  const tab = reader.addTab(createTestBook({ id: 'close-failure' }))
  tab.readerResourceOpen = true
  tab.flushForClose = async () => undefined
  let disposed = false
  tab.epub = {
    destroy: () => {
      disposed = true
    },
  }
  const failure = new Error('Resource release failed')
  const close = vi.spyOn(db.files, 'closeReader').mockRejectedValue(failure)
  try {
    await assert.rejects(reader.closeBookTab(tab.book.id), failure)
    assert.equal(disposed, true)
    assert.equal(reader.tabs.length, 0)
  } finally {
    close.mockRestore()
  }
})

test('mode switching blocks reopening until completion and releases the barrier after failures', async () => {
  for (const outcome of ['success', 'close-failure', 'switch-failure']) {
    const reader = new readerModel.Reader()
    const book = createTestBook({ id: 'switching', editable: true })
    const tab = reader.addTab(book)
    const closing = Promise.withResolvers<void>()
    const switching = Promise.withResolvers<BookModeSwitchResult>()
    const started = Promise.withResolvers<void>()
    const failure = new Error(outcome)
    let currentBook = book
    tab.destroy = () => closing.promise
    const get = vi.spyOn(db.books, 'get').mockImplementation(async () => currentBook)
    const close = vi.spyOn(db.files, 'closeReader').mockResolvedValue(undefined)
    const change = vi.spyOn(db.books, 'switchContentMode').mockImplementation(() => {
      started.resolve()
      return switching.promise
    })
    try {
      const operation = reader.switchBookContentMode(book.id, false, 'adopt')
      const result = outcome === 'success' ? operation : assert.rejects(operation, failure)
      const reopening = reader.addTab(book)
      await Promise.resolve()
      assert.equal(reader.tabs.length, 0)
      if (outcome === 'close-failure') {
        closing.reject(failure)
      } else {
        closing.resolve()
        await started.promise
        assert.equal(reader.tabs.length, 0)
        if (outcome === 'success') {
          currentBook = { ...book, editable: false }
          switching.resolve({ book: currentBook })
        } else {
          switching.reject(failure)
        }
      }
      await result
      const reopened = await reopening
      assert.equal(reopened.book.editable, currentBook.editable)
      assert.equal(reader.tabs.length, 1)
      if (outcome === 'close-failure') assert.equal(change.mock.calls.length, 0)
    } finally {
      get.mockRestore()
      close.mockRestore()
      change.mockRestore()
    }
  }
})

test('a late library open preserves the focus of the newer book request', async () => {
  const reader = new readerModel.Reader()
  const first = createTestBook({ id: 'first' })
  const second = createTestBook({ id: 'second' })
  const delayed = Promise.withResolvers<typeof first>()
  const get = vi.spyOn(db.books, 'get').mockImplementation(async (id) => (id === first.id ? delayed.promise : second))
  try {
    const opening = reader.openBookFromLibrary(first.id)
    await reader.openBookFromLibrary(second.id)
    delayed.resolve(first)
    await opening
    assert.equal(reader.focusedBookTab.book.id, second.id)
    assert.deepEqual(new Set(reader.getOpenBookIds()), new Set([first.id, second.id]))
  } finally {
    get.mockRestore()
  }
})
