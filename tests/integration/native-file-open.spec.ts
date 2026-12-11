import path from 'node:path'

import { expect, test } from '@playwright/test'

import type { BookRecord } from '../../src/storage'
import { createTestBook } from '../support/book-fixtures'
import { readAllBookTabStates } from '../support/reader-state'
import { getBookImportOperations, installTauriMock } from '../support/tauri-mock'

const pendingEpubPath = path.join('temporary', 'requested.epub')

function createBook(id: string, title: string): BookRecord {
  return createTestBook({
    id,
    name: `${title}.epub`,
    size: 1,
    metadata: { title },
    createdAt: 1,
    updatedAt: 1,
    definitions: [],
    annotations: [],
  })
}

test('cold native EPUB request suppresses startup restore even when opening fails', async ({ page }) => {
  const restored = createBook('restored-book', 'Restored Book')
  await installTauriMock(page, {
    books: [restored],
    pendingOpenPaths: [pendingEpubPath],
    settings: {
      restoreLastReadingOnStartup: true,
      startupSession: { viewMode: 'reader', bookId: restored.id },
    },
  })

  await page.goto('/')
  await page.waitForTimeout(1000)

  expect((await readAllBookTabStates(page)).map((tab) => tab.bookId)).toEqual([])
})

test('native file setup failure does not block startup completion', async ({ page }) => {
  await installTauriMock(page, {
    pendingOpenPathsError: 'native setup unavailable',
  })

  await page.goto('/')

  await expect(page.getByTestId('native-startup-surface')).toHaveCount(0)
})

test('cold native EPUB open opens only the requested book', async ({ page }) => {
  const restored = createBook('restored-book', 'Restored Book')
  const requested = createBook('requested-book', 'Requested Book')
  await installTauriMock(page, {
    books: [restored, requested],
    deferReaderSource: true,
    externallyOpenedBooks: [requested],
    pendingOpenPaths: [pendingEpubPath],
    settings: {
      restoreLastReadingOnStartup: true,
      startupSession: { viewMode: 'reader', bookId: restored.id },
    },
  })

  await page.goto('/')

  await expect.poll(async () => (await readAllBookTabStates(page)).map((tab) => tab.bookId)).toEqual([requested.id])
  await expect(page.getByTestId('native-startup-surface')).toBeVisible()
  await expect(page.locator('[data-flow-reader-tab-index]')).toHaveCount(1)
  await page.evaluate(() => {
    ;(window as any).reader.focusedBookTab.rendered = true
  })
  await expect(page.getByTestId('native-startup-surface')).toHaveCount(0)
  await expect(page.locator('[data-flow-reader-tab-index]')).toHaveCount(1)
  expect(await page.evaluate(() => (window as any).__FLOW_TEST_TAURI__?.takePendingOpenPathsCalls)).toBe(1)
})

test('native mixed open opens EPUB before committing direct TXT without previewing it', async ({ page }) => {
  const textPath = path.join('temporary', 'requested.txt')
  const epub = createBook('requested-epub', 'Requested EPUB')
  const text = createTestBook({
    id: 'requested-text',
    name: 'requested.txt',
    sourceFormat: 'txt',
    metadata: { title: 'Requested TXT' },
  })
  const phases = { epub: Promise.withResolvers<void>(), text: Promise.withResolvers<void>() }
  await page.exposeFunction('waitForImportPhase', (phase: keyof typeof phases) => phases[phase].promise)
  await installTauriMock(page, {
    externallyOpenedBooks: [epub],
    importedBooks: [text],
    pendingOpenPaths: [pendingEpubPath, textPath],
    settings: { directTextImport: true },
  })

  await page.goto('/')

  await expect(page.getByRole('status')).toContainText('0 / 2')
  phases.epub.resolve()
  await expect.poll(() => getBookImportOperations(page)).toContain('txt-import:start')
  await expect(page.getByRole('status')).toContainText('1 / 2')
  phases.text.resolve()
  await expect
    .poll(() => getBookImportOperations(page))
    .toEqual(['epub:start', 'epub:finish', 'txt-import:start', 'txt-import:finish'])
})
