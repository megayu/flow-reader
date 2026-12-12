import { expect, test } from '@playwright/test'

import { createTestBook } from '../support/book-fixtures'
import { epubFixturePackageUrl, installEpubFixtureRoutes } from '../support/epub-fixture'
import { msg } from '../support/i18n'
import { installTauriMock } from '../support/tauri-mock'

const bookCount = 240

function createBook(index: number, titlePrefix = 'Virtual Book') {
  const number = String(index).padStart(3, '0')
  const title = `${titlePrefix} ${number}`

  return createTestBook({
    id: `virtual-book-${number}`,
    name: `${title}.epub`,
    size: 128000,
    metadata: {
      title,
      creator: 'Virtual Author',
      language: 'en',
    },
    createdAt: index,
    updatedAt: index,
    definitions: [],
    annotations: [],
  })
}

test('library find shortcut focuses the title search and selects its query', async ({ page }) => {
  await installTauriMock(page, { books: [createBook(1)] })
  await page.goto('/')

  const titleSearch = page.getByRole('textbox', { name: msg('home.library_search.title') })
  const query = 'Virtual Book'
  await titleSearch.fill(query)
  await titleSearch.evaluate((input) => input.blur())
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+F' : 'Control+F')

  await expect(titleSearch).toBeFocused()
  await expect
    .poll(() => titleSearch.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd]))
    .toEqual([0, query.length])
})

test('title search loads pinyin on demand and keeps both literal and initial matches', async ({ page }) => {
  await installTauriMock(page, { books: [createBook(1, '三体'), createBook(2, 'Star Atlas'), createBook(3, 'Other')] })
  let requests = 0
  const loading = Promise.withResolvers<void>()
  await page.route('**/pinyinTextSearch-*.js', async (route) => {
    requests++
    await loading.promise
    await route.continue()
  })
  try {
    await page.goto('/')
    const search = page.getByRole('textbox', { name: msg('home.library_search.title') })
    const cards = page.locator('ul.grid [data-flow-library-book-card]')
    await expect(cards).toHaveCount(3)
    await search.fill('三体')
    await expect(cards).toHaveCount(1)
    await expect(cards).toContainText(['三体'])
    expect(requests).toBe(0)

    await search.fill('st')
    await expect.poll(() => requests).toBe(1)
    await expect(cards).toHaveCount(1)
    await expect(cards).toContainText(['Star Atlas'])
    loading.resolve()
    await expect(cards).toHaveCount(2)
    await expect(cards.filter({ hasText: 'Star Atlas' })).toBeVisible()
    await expect(cards.filter({ hasText: '三体' })).toBeVisible()
  } finally {
    loading.resolve()
  }
})

test('large libraries mount a bounded window while preserving far books and full-result selection', async ({
  page,
}) => {
  await installTauriMock(page, {
    books: Array.from({ length: bookCount }, (_, index) => createBook(index + 1)),
    settings: {
      libraryDisplay: { bookCardWidth: 160 },
      librarySort: { field: 'title', direction: 'asc' },
      showRecentBooks: false,
    },
  })
  await page.goto('/')
  await expect(page.locator('#layout')).toBeVisible()

  const cards = page.locator('ul.grid [data-flow-library-book-card]')
  await expect(cards.first()).toContainText('Virtual Book 001')
  expect(await cards.count()).toBeLessThan(100)

  const libraryScroll = cards.first().locator('xpath=ancestor::*[@data-pane-scroll]')
  await libraryScroll.evaluate((scroll) => {
    scroll.scrollTop = scroll.scrollHeight
  })
  await expect(cards.filter({ hasText: 'Virtual Book 240' })).toBeVisible()
  expect(await cards.count()).toBeLessThan(100)

  await page.getByRole('button', { name: msg('home.select'), exact: true }).click()
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A')
  await expect(page.getByText(`${bookCount} / ${bookCount}`, { exact: true })).toBeVisible()
})

test('reader returns retain library search and restore short-return scroll position', async ({ page }) => {
  const books = Array.from({ length: bookCount }, (_, index) =>
    createBook(index + 1, index < bookCount / 2 ? 'Other Book' : 'Return Book'),
  )
  await installEpubFixtureRoutes(page)
  await installTauriMock(page, {
    books,
    readerSources: Object.fromEntries(books.map((book) => [book.id, epubFixturePackageUrl])),
    settings: {
      libraryDisplay: { bookCardWidth: 160 },
      librarySort: { field: 'title', direction: 'asc' },
      showRecentBooks: false,
    },
  })
  await page.goto('/')
  await expect(page.locator('#layout')).toBeVisible()

  const cards = page.locator('ul.grid [data-flow-library-book-card]')
  const titleSearch = page.getByRole('textbox', { name: msg('home.library_search.title') })
  await titleSearch.fill('Return Book')
  await expect(cards.first()).toContainText('Return Book 121')
  await cards.first().click()
  await expect(page.locator('[data-flow-reader-content]')).toBeVisible()
  await page.clock.setSystemTime(Date.now() + 16_000)
  await page.keyboard.press('v')
  await expect(cards.first()).toBeVisible()
  await expect(titleSearch).toHaveValue('Return Book')

  const libraryScroll = cards.first().locator('xpath=ancestor::*[@data-pane-scroll]')
  const expectedScrollTop = await libraryScroll.evaluate((scroll) => {
    scroll.scrollTop = scroll.scrollHeight
    return scroll.scrollTop
  })
  expect(expectedScrollTop).toBeGreaterThan(0)
  await expect(cards.filter({ hasText: 'Return Book 240' })).toBeVisible()

  await page.keyboard.press('v')
  await expect(page.locator('[data-flow-reader-content]')).toBeVisible()
  await page.keyboard.press('v')
  await expect(titleSearch).toHaveValue('Return Book')
  await expect.poll(() => libraryScroll.evaluate((scroll) => scroll.scrollTop)).toBe(expectedScrollTop)
})

test('recent books retain prior entries while tracking is disabled', async ({ page }) => {
  const firstBook = createBook(1, 'Recent Reading A')
  const secondBook = createBook(2, 'Recent Reading B')
  await installEpubFixtureRoutes(page)
  await installTauriMock(page, {
    books: [firstBook, secondBook],
    readerSources: {
      [firstBook.id]: epubFixturePackageUrl,
      [secondBook.id]: epubFixturePackageUrl,
    },
    settings: {
      libraryDisplay: { bookCardWidth: 200 },
      librarySort: { field: 'title', direction: 'asc' },
      showRecentBooks: false,
    },
  })
  await page.goto('/')
  await expect(page.locator('#layout')).toBeVisible()

  await page.getByRole('button', { name: msg('home.bookshelf_view.title') }).click()
  await page.getByRole('checkbox', { name: msg('settings.show_recent_books') }).click()
  await page.keyboard.press('Escape')

  const libraryGrid = page.locator('ul[data-flow-library-grid]')
  await libraryGrid.locator('[data-flow-library-book-card]').filter({ hasText: 'Recent Reading A 001' }).click()
  await expect(page.locator('[data-flow-reader-content]:visible')).toBeVisible()
  await page.keyboard.press('v')
  const recentBooks = page.locator('[data-flow-library-recent-books]')
  await expect(recentBooks).toContainText('Recent Reading A 001')

  await page.getByRole('button', { name: msg('home.bookshelf_view.title') }).click()
  await page.getByRole('checkbox', { name: msg('settings.show_recent_books') }).click()
  await page.keyboard.press('Escape')
  await libraryGrid.locator('[data-flow-library-book-card]').filter({ hasText: 'Recent Reading B 002' }).click()
  await expect(page.locator('[data-flow-reader-content]:visible')).toBeVisible()
  await page.keyboard.press('v')

  await page.getByRole('button', { name: msg('home.bookshelf_view.title') }).click()
  await page.getByRole('checkbox', { name: msg('settings.show_recent_books') }).click()
  await page.keyboard.press('Escape')

  await expect(recentBooks).toContainText('Recent Reading A 001')
  await expect(recentBooks).not.toContainText('Recent Reading B 002')
})
