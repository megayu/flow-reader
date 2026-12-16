import { expect, test } from '@playwright/test'

import type { BookRecord } from '../../src/storage'
import { createTestBook } from '../support/book-fixtures'
import { epubFixturePackageUrl, installEpubFixtureRoutes } from '../support/epub-fixture'
import { msg } from '../support/i18n'
import { installTauriMock, setBookSourceStatus } from '../support/tauri-mock'

const missingArchiveBook: BookRecord = createTestBook({
  id: 'missing-archive',
  name: 'missing.epub',
  size: 1024,
  metadata: { title: 'Missing Archive' },
  createdAt: 1,
  definitions: [],
  annotations: [],
  archive: true,
  editable: false,
  sourcePath: '/fixtures/missing.epub',
})

const referencedBook: BookRecord = createTestBook({
  ...missingArchiveBook,
  id: 'referenced-book',
  name: 'referenced.epub',
  metadata: { title: 'Referenced Book' },
  archive: undefined,
  editable: true,
  sourcePath: '/fixtures/referenced.epub',
})

const editableManagedBook = createTestBook({
  id: 'editable-managed-epub',
  name: 'editable.epub',
  size: 1024,
  metadata: { title: 'Editable EPUB' },
  createdAt: 1,
  definitions: [],
  annotations: [],
  managed: true,
  editable: true,
  sourcePath: 'editable.epub',
})

const managedBook: BookRecord = createTestBook({
  ...referencedBook,
  id: 'managed-book',
  name: 'managed.epub',
  metadata: { title: 'Managed Book' },
  managed: true,
  sourcePath: 'managed.epub',
})

test('cover modifiers reveal sources, open storage directories, and open tabs in the background', async ({ page }) => {
  await installTauriMock(page, {
    books: [referencedBook, missingArchiveBook, managedBook],
    revealableBookSourceIds: [referencedBook.id],
    sourceStatuses: { [missingArchiveBook.id]: 'missing' },
  })
  await page.goto('/')

  const cover = (title: string) =>
    page.locator('[data-flow-library-book-card]').filter({ hasText: title }).locator('img[alt="Cover"]')

  await cover('Referenced Book').click({ modifiers: ['ControlOrMeta', 'Shift'] })
  await cover('Missing Archive').click({ modifiers: ['ControlOrMeta', 'Shift'] })
  await cover('Managed Book').click({ modifiers: ['ControlOrMeta', 'Shift'] })
  await cover('Managed Book').click({ modifiers: ['Shift'] })

  const nativeOperations = await page.evaluate(() => (window as any).__FLOW_TEST_TAURI__)
  expect(nativeOperations.revealedBookSourceIds).toEqual([referencedBook.id])
  expect(nativeOperations.openedBookDirectoryIds).toEqual([managedBook.id])

  const primaryModifier = process.platform === 'darwin' ? 'Meta' : 'Control'
  await cover('Referenced Book').click({ modifiers: [primaryModifier] })
  await expect(page.locator('[data-flow-reader-tab-index]')).toHaveCount(1)
  await expect(cover('Referenced Book')).toBeVisible()

  await cover('Managed Book').click({ button: 'middle' })
  await expect(page.locator('[data-flow-reader-tab-index]')).toHaveCount(2)
  const readerPanes = page.locator('[data-flow-reader-pane]')
  await expect(readerPanes.nth(0)).toHaveAttribute('aria-hidden', 'false')
  await expect(readerPanes.nth(1)).toHaveAttribute('aria-hidden', 'true')
})

test('replaces the archive badge and warns when its referenced source is missing', async ({ page }) => {
  await installTauriMock(page, {
    books: [missingArchiveBook],
    sourceStatuses: { [missingArchiveBook.id]: 'missing' },
  })
  await page.goto('/')

  const card = page.locator('[data-flow-library-book-card]')
  await expect(card.locator('svg.lucide-book-x')).toBeVisible()
  await expect(card.locator('svg.lucide-archive')).toHaveCount(0)

  await card.click()
  const alert = page
    .getByRole('alert')
    .filter({
      hasText: msg('home.source_unavailable'),
    })
    .last()
  await expect(alert).toContainText(msg('home.source_unavailable'))
  await expect(alert).toContainText('moved or deleted')
  await expect(page.locator('[data-flow-reader]')).toHaveCount(0)
})

test('opens a restored referenced archive without leaving the library first', async ({ page }) => {
  const book = createTestBook({ ...missingArchiveBook, cfi: 'chapter_001.xhtml' })
  await installEpubFixtureRoutes(page)
  await installTauriMock(page, {
    books: [book],
    readerSources: { [book.id]: epubFixturePackageUrl },
    sourceStatuses: { [book.id]: 'missing' },
  })
  await page.goto('/')
  const card = page.locator('[data-flow-library-book-card]')
  await expect(card.locator('svg.lucide-book-x')).toBeVisible()

  await setBookSourceStatus(page, book.id, 'available')
  await card.click()
  const frame = page.locator('[data-flow-reader-pane] iframe').filter({ visible: true }).first().contentFrame()
  await expect(frame.locator('body')).toContainText('Rabbit-Hole')
  await page.keyboard.press('v')
  await expect(card.locator('svg.lucide-archive')).toBeVisible()
})

test('closes a referenced archive tab and notifies when its source is unreadable during open', async ({ page }) => {
  await installTauriMock(page, {
    books: [missingArchiveBook],
    readerSourceErrors: {
      [missingArchiveBook.id]: 'BOOK_SOURCE_UNREADABLE',
    },
  })
  await page.goto('/')

  const card = page.locator('[data-flow-library-book-card]')
  await card.click()

  const alert = page
    .getByRole('alert')
    .filter({
      hasText: msg('home.source_unavailable'),
    })
    .last()
  await expect(alert).toBeVisible()
  await expect(alert).toContainText('permissions')
  await expect(card).toBeVisible()
  await expect(card.locator('svg.lucide-book-x')).toBeVisible()
  await expect(page.locator('[data-flow-reader-content]')).toHaveCount(0)
})

test('keeps an opened archive tab when another chapter cannot load', async ({ page }) => {
  await installEpubFixtureRoutes(page)
  await page.route(/\/OPS\/chapter_001\.xhtml/, (route) =>
    route.fulfill({
      contentType: 'application/xhtml+xml',
      body: '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Reading</title></head><body><p><a href="chapter_010.xhtml">Unavailable chapter</a></p><p>Readable chapter.</p></body></html>',
    }),
  )
  await page.route(/\/OPS\/chapter_010\.xhtml/, (route) => route.fulfill({ status: 404, body: 'Missing chapter' }))
  const book = createTestBook({ ...missingArchiveBook, cfi: 'chapter_001.xhtml' })
  await installTauriMock(page, { books: [book], readerSources: { [book.id]: epubFixturePackageUrl } })
  await page.goto('/')
  await page.locator('[data-flow-library-book-card]').click()
  const frame = page.locator('[data-flow-reader-pane] iframe').filter({ visible: true }).first().contentFrame()
  await frame.getByRole('link', { name: 'Unavailable chapter', exact: true }).click()
  await expect(page.getByRole('alert').filter({ hasText: msg('error.reader_render_failed') })).toBeVisible()
  await expect(page.locator('[data-flow-reader-tab-index]')).toHaveCount(1)
})

test('keeps a missing source distinct when it disappears during open', async ({ page }) => {
  await installTauriMock(page, {
    books: [missingArchiveBook],
    readerSourceErrors: {
      [missingArchiveBook.id]: 'BOOK_SOURCE_MISSING',
    },
  })
  await page.goto('/')

  await page.locator('[data-flow-library-book-card]').click()
  const alert = page
    .getByRole('alert')
    .filter({
      hasText: msg('home.source_unavailable'),
    })
    .last()
  await expect(alert).toContainText('moved or deleted')
  await expect(alert).not.toContainText('permissions')
})

test('keeps archive mode available without comparing the referenced file contents', async ({ page }) => {
  await installTauriMock(page, {
    books: [missingArchiveBook],
    sourceStatuses: { [missingArchiveBook.id]: 'available' },
  })
  await page.goto('/')

  const card = page.locator('[data-flow-library-book-card]')
  await expect(card.locator('svg.lucide-file-x-corner')).toHaveCount(0)
  await expect(card.locator('svg.lucide-archive')).toBeVisible()
})

test('keeps the reading tab open until a changed-source mode switch is resolved', async ({ page }) => {
  const book = editableManagedBook
  await installEpubFixtureRoutes(page)
  await installTauriMock(page, {
    books: [book],
    contentModeSwitchConflicts: { [book.id]: 'changed' },
    readerSources: { [book.id]: epubFixturePackageUrl },
  })
  await page.goto('/')

  const card = page.locator('[data-flow-library-book-card]')
  await card.click()
  await expect(page.locator('[data-flow-reader-tab-index]').filter({ hasText: 'Editable EPUB' })).toBeVisible()
  await page.keyboard.press('v')
  await expect(card).toBeVisible()

  await card.click({ button: 'right' })
  await page.getByRole('menuitem', { name: msg('home.content_mode.to_archive') }).click()
  let dialog = page.getByRole('dialog', { name: msg('home.content_mode.to_archive') })
  const confirmButton = dialog.getByRole('button', { name: msg('home.context.confirm') })
  await expect(confirmButton).toBeFocused()
  await confirmButton.click()

  dialog = page.getByRole('dialog', { name: msg('home.content_mode.source_conflict_title') })
  await expect(dialog).toBeVisible()
  await expect(page.locator('[data-flow-reader-tab-index]')).toHaveCount(1)
  const saveButton = dialog.getByRole('button', { name: msg('action.save') })
  await expect(saveButton).toBeFocused()
  await saveButton.click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('[data-flow-reader-tab-index]')).toHaveCount(0)

  const state = await page.evaluate(() => (window as any).__FLOW_TEST_TAURI__)
  expect(state.books[0].editable).toBe(false)
  expect(state.contentModeSwitchOperations).toEqual([{ editable: false, id: book.id, resolution: 'overwrite' }])
})

test('the save dialog warns before discarding EPUB edits with or without annotations', async ({ page }) => {
  const annotated = createTestBook({
    ...editableManagedBook,
    annotations: [
      {
        cfi: 'epubcfi(/6/2!/4/2,/1:0,/1:4)',
        spine: { index: 0, href: 'main.xhtml' },
        text: 'Text',
        color: 'yellow',
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  })
  await installTauriMock(page, {
    books: [annotated, referencedBook],
    contentModeSwitchConflicts: { [annotated.id]: 'changed', [referencedBook.id]: 'changed' },
  })
  await page.goto('/')
  const discard = async (title: string) => {
    await page.locator('[data-flow-library-book-card]').filter({ hasText: title }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: msg('home.content_mode.to_archive') }).click()
    const confirm = page.getByRole('dialog').getByRole('button', { name: msg('home.context.confirm') })
    await expect(confirm).toBeFocused()
    await expect(confirm).toHaveCSS('box-shadow', /inset/)
    await confirm.click()
    const conflict = page.getByRole('dialog', { name: msg('home.content_mode.source_conflict_title') })
    await expect(conflict).toContainText(msg('home.content_mode.source_changed'))
    const save = conflict.getByRole('button', { name: msg('action.save') })
    await expect(save).toBeFocused()
    await expect(save).toHaveCSS('box-shadow', /inset/)
    await conflict.getByRole('button', { name: msg('home.content_mode.adopt_source') }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
  }
  const operations = () => page.evaluate(() => (window as any).__FLOW_TEST_TAURI__.contentModeSwitchOperations)
  await discard('Editable EPUB')
  await discard('Referenced Book')
  expect(await operations()).toEqual(
    [annotated, referencedBook].map(({ id }) => ({ id, editable: false, resolution: 'adopt' })),
  )
})

test('recreates an unavailable EPUB before switching it to read-only', async ({ page }) => {
  const book = editableManagedBook
  await installTauriMock(page, {
    books: [book],
    contentModeSwitchConflicts: { [book.id]: 'missing' },
  })
  await page.goto('/')

  const card = page.locator('[data-flow-library-book-card]')
  await card.click({ button: 'right' })
  await page.getByRole('menuitem', { name: msg('home.content_mode.to_archive') }).click()
  let dialog = page.getByRole('dialog', { name: msg('home.content_mode.to_archive') })
  await dialog.getByRole('button', { name: msg('home.context.confirm') }).click()

  dialog = page.getByRole('dialog', { name: msg('home.content_mode.source_missing_title') })
  await expect(dialog).toContainText(msg('home.content_mode.source_missing'))
  await dialog.getByRole('button', { name: msg('home.content_mode.recreate_source') }).click()
  await expect(dialog).toHaveCount(0)

  const state = await page.evaluate(() => (window as any).__FLOW_TEST_TAURI__)
  expect(state.books[0].editable).toBe(false)
  expect(state.contentModeSwitchOperations).toEqual([{ editable: false, id: book.id, resolution: 'overwrite' }])
})

test('reports a native content-mode switch failure without changing the book mode', async ({ page }) => {
  const book = editableManagedBook
  await installTauriMock(page, {
    books: [book],
    contentModeSwitchErrors: { [book.id]: 'Unable to write EPUB' },
  })
  await page.goto('/')

  const card = page.locator('[data-flow-library-book-card]')
  await card.click({ button: 'right' })
  await page.getByRole('menuitem', { name: msg('home.content_mode.to_archive') }).click()
  const dialog = page.getByRole('dialog', { name: msg('home.content_mode.to_archive') })
  await dialog.getByRole('button', { name: msg('home.context.confirm') }).click()

  const alert = page
    .getByRole('alert')
    .filter({ hasText: msg('error.content_mode_switch_failed') })
    .last()
  await expect(alert).toContainText('Unable to write EPUB')
  const state = await page.evaluate(() => (window as any).__FLOW_TEST_TAURI__)
  expect(state.books[0].editable).toBe(true)
})
