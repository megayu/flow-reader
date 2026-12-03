import { expect, type Page, test } from '@playwright/test'

import type { BookTypographyOverrides, TypographyDefaults } from '../../src/reader/configuration'
import { createTestBook } from '../support/book-fixtures'
import { epubFixturePackageUrl, installEpubFixtureRoutes } from '../support/epub-fixture'
import { msg } from '../support/i18n'
import { installTauriMock } from '../support/tauri-mock'

async function openTypography(page: Page, defaults: TypographyDefaults, overrides?: BookTypographyOverrides) {
  const book = createTestBook({
    cfi: 'chapter_001.xhtml',
    configuration: overrides ? { typography: overrides } : undefined,
  })
  await installEpubFixtureRoutes(page)
  await installTauriMock(page, {
    books: [book],
    readerSources: { [book.id]: epubFixturePackageUrl },
    settings: { locale: 'en-US', typography: defaults },
  })
  await page.goto('/')
  await page.locator('[data-flow-library-book-card]').first().click()

  await page
    .locator('.ActivityBar')
    .getByRole('button', { name: msg('typography.title'), exact: true })
    .click()
  return page.locator('.SideBar')
}

test('opens the chapter after the first settings read fails', async ({ page }) => {
  const book = createTestBook({ cfi: 'chapter_001.xhtml' })
  await installEpubFixtureRoutes(page)
  await installTauriMock(page, {
    books: [book],
    readerSources: { [book.id]: epubFixturePackageUrl },
    failFirstSettingsRead: true,
  })
  await page.goto('/')
  await page.locator('[data-flow-library-book-card]').click()
  const frame = page.locator('[data-flow-reader-pane][aria-hidden="false"] iframe:visible').first().contentFrame()
  await expect(frame.getByRole('heading', { name: 'Down The Rabbit-Hole' })).toBeVisible()
})

test('opens matching book options without emphasis and lets a book clear its inherited appearance', async ({
  page,
}) => {
  const sidebar = await openTypography(
    page,
    { pageAppearance: 'cards' },
    {
      spread: 'always',
      textAlign: 'default',
      backgroundImages: 'show',
      pageAppearance: 'cards',
    },
  )
  const cards = sidebar.getByRole('button', { name: msg('typography.page_appearance.cards'), exact: true })
  for (const label of [
    'typography.page_view.double_page',
    'typography.text_align.default',
    'typography.background_images.show',
    'typography.page_appearance.cards',
  ] as const) {
    const button = sidebar.getByRole('button', { name: msg(label), exact: true })
    await expect(button).toHaveAttribute('aria-pressed', 'false')
    await expect(button).toHaveClass(/\bbg-muted\b/)
  }
  const decoration = page.locator('[data-flow-page-appearance]')
  await expect(decoration).toHaveAttribute('data-flow-page-appearance', 'cards')
  await cards.click()
  await expect(decoration).toHaveCount(0)
  await expect(cards).not.toHaveClass(/\bbg-muted\b/)
  await cards.click()
  await expect(decoration).toHaveAttribute('data-flow-page-appearance', 'cards')
  await expect(cards).toHaveClass(/\bbg-muted\b/)
})

test('clears inherited typography values for just the current book', async ({ page }) => {
  const sidebar = await openTypography(
    page,
    {
      fontFamily: 'Example Global Font',
      secondaryFontFamily: 'Example Secondary Font',
      fontSize: '22px',
      textIndent: 0,
    },
    { fontFamily: 'Example Local Font', fontSize: '18px' },
  )
  const useGlobal = sidebar.getByRole('button', { name: msg('typography.global'), exact: true })
  await useGlobal.click()

  const fields = [
    [msg('typography.primary_font'), 'Example Global Font'],
    [msg('typography.secondary_font'), 'Example Secondary Font'],
    [msg('typography.font_size'), '22'],
    [msg('typography.text_indent'), '0'],
  ] as const

  for (const [name, value] of fields) {
    const field = sidebar.locator('input').and(sidebar.getByLabel(name, { exact: true }))
    await expect(field).toHaveValue(value)
    await field
      .locator('..')
      .getByRole('button', { name: msg('action.clear'), exact: true })
      .click()
    await expect(field).toHaveValue('')
    await expect(
      sidebar.getByRole('button', { name: msg('typography.original_field').replace('{1}', name), exact: true }),
    ).toHaveAttribute('aria-pressed', 'true')
  }

  await useGlobal.click()
  for (const [name, value] of fields) {
    await expect(sidebar.locator('input').and(sidebar.getByLabel(name, { exact: true }))).toHaveValue(value)
  }
})

test('panel and keyboard font size edits share inheritance and reset to the latest default', async ({ page }) => {
  const sidebar = await openTypography(page, { fontSize: '22px' })
  const name = msg('typography.font_size')
  const fontSize = sidebar.getByRole('spinbutton', { name, exact: true })
  const useGlobal = sidebar.getByRole('button', {
    name: msg('typography.global_field').replace('{1}', name),
    exact: true,
  })

  await fontSize.fill('24')
  await fontSize.press('Tab')
  await expect(useGlobal).toHaveAttribute('aria-pressed', 'false')

  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Comma' : 'Control+Comma')
  const dialog = page.getByRole('dialog', { name: msg('settings.title') })
  await dialog.getByRole('button', { name: msg('typography.title'), exact: true }).click()
  const defaultFontSize = dialog.getByRole('spinbutton', { name, exact: true })
  await defaultFontSize.fill('20')
  await defaultFontSize.press('Tab')
  await dialog.getByRole('button', { name: msg('action.close'), exact: true }).click()

  await fontSize.fill('22')
  await fontSize.press('Tab')
  await expect(useGlobal).toHaveAttribute('aria-pressed', 'true')
  await expect(fontSize).toHaveValue('22')

  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control'
  await fontSize
    .locator('..')
    .getByRole('button', { name: msg('action.step_up'), exact: true })
    .click()
  await expect(fontSize).toHaveValue('23')
  await page.keyboard.press(`${modifier}+Minus`)
  await expect(fontSize).toHaveValue('22')
  await expect(useGlobal).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press(`${modifier}+0`)
  await expect(fontSize).toHaveValue('20')
  const chapter = page.locator('[data-flow-reader-pane][aria-hidden="false"] iframe:visible').first().contentFrame()
  await expect(chapter.getByText(/^Alice was beginning/)).toHaveCSS('font-size', '20px')
})

test('only notifies when applying typography changes the effective values', async ({ page }) => {
  const sidebar = await openTypography(
    page,
    { fontSize: '22px' },
    {
      fontSize: '22px',
      textAlign: 'default',
      zoom: 1,
    },
  )
  const name = msg('typography.font_size')
  const useGlobal = sidebar.getByRole('button', { name: msg('typography.global'), exact: true })
  const useOriginal = sidebar.getByRole('button', { name: msg('typography.original'), exact: true })
  const fontSize = sidebar.getByRole('spinbutton', { name, exact: true })
  const notifications = page.getByRole('status')
  const title = (text: string) => page.getByRole('heading', { name: text, exact: true })

  await useGlobal.click()
  await expect(
    sidebar.getByRole('button', { name: msg('typography.global_field').replace('{1}', name), exact: true }),
  ).toHaveAttribute('aria-pressed', 'true')
  await expect(fontSize).toHaveValue('22')
  await expect(notifications.filter({ has: title(msg('typography.global_tooltip')) })).toHaveCount(0)

  await useOriginal.click()
  const originalNotification = notifications.filter({ has: title(msg('typography.original_tooltip')) })
  await expect(originalNotification).toHaveCount(1)
  await expect(fontSize).toHaveValue('')
  await useOriginal.click()
  await expect(originalNotification).toHaveCount(1)
  await originalNotification.getByRole('button', { name: msg('typography.undo'), exact: true }).click()
  await expect(fontSize).toHaveValue('22')
})

test('keeps the latest typography notification and undo for the book', async ({ page }) => {
  const sidebar = await openTypography(page, { fontSize: '22px' })
  const fontSize = sidebar.getByRole('spinbutton', { name: msg('typography.font_size'), exact: true })
  const originalNotice = page.getByRole('status').filter({
    has: page.getByRole('heading', { name: msg('typography.original_tooltip'), exact: true }),
  })
  const globalNotice = page.getByRole('status').filter({
    has: page.getByRole('heading', { name: msg('typography.global_tooltip'), exact: true }),
  })

  await sidebar.getByRole('button', { name: msg('typography.original'), exact: true }).click()
  await expect(originalNotice).toBeVisible()
  await sidebar.getByRole('button', { name: msg('typography.global'), exact: true }).click()
  await expect(globalNotice).toBeVisible()
  expect(await originalNotice.count()).toBe(0)

  await globalNotice.getByRole('button', { name: msg('typography.undo'), exact: true }).click()
  await expect(fontSize).toHaveValue('')
})

test('removes an obsolete typography undo after an equivalent source change', async ({ page }) => {
  const sidebar = await openTypography(page, {}, { fontSize: '22px' })
  const notifications = page.getByRole('status')

  await sidebar.getByRole('button', { name: msg('typography.original'), exact: true }).click()
  await expect(notifications.getByRole('button', { name: msg('typography.undo'), exact: true })).toBeVisible()

  await sidebar.getByRole('button', { name: msg('typography.global'), exact: true }).click()
  await expect(notifications.getByRole('button', { name: msg('typography.undo'), exact: true })).toHaveCount(0, {
    timeout: 1000,
  })
})
