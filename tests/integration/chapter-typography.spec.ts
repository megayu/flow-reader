import { expect, type Page, test } from '@playwright/test'

import type { TypographyDefaults } from '../../src/reader/configuration'
import { createTestBook } from '../support/book-fixtures'
import { epubFixturePackageUrl, installEpubFixtureRoutes } from '../support/epub-fixture'
import { installTauriMock } from '../support/tauri-mock'

async function openChapter(page: Page, title: string, body: string, css = '', overrides: TypographyDefaults = {}) {
  const book = createTestBook({ cfi: 'chapter_001.xhtml', configuration: { typography: { textAlign: 'justify' } } })
  await installEpubFixtureRoutes(page)
  await page.route('**/test-assets/epub/OPS/chapter_001.xhtml*', (route) =>
    route.fulfill({
      contentType: 'application/xhtml+xml',
      body: `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${title}</title><style>
      body { font: 400 16px/19px serif } p { margin:0 }
      .alt { font-family:monospace }
      ${css}
    </style></head><body>${body}</body></html>`,
    }),
  )
  await installTauriMock(page, {
    books: [book],
    readerSources: { [book.id]: epubFixturePackageUrl },
    settings: {
      locale: 'en-US',
      typography: {
        fontFamily: 'Primary Test',
        secondaryFontFamily: 'Secondary Test',
        fontSize: '24px',
        fontWeight: 500,
        lineHeight: 2,
        textIndent: 1,
        ...overrides,
      },
    },
  })
  await page.goto('/')
  await page.locator('[data-flow-library-book-card]').click()
  return page.locator('[data-flow-reader-pane][aria-hidden="false"] iframe:visible').first().contentFrame()
}

const prose =
  '<p id="prose">An ordinary paragraph long enough to serve as the chapter baseline.</p><p>More ordinary text.</p>'

test('only text owners participate and excluded subtrees retain authored typography', async ({ page }) => {
  const chapter = await openChapter(
    page,
    'Title',
    `<h1>Title</h1><section id="wrapper" style="font-size:40px">
    <p style="font:16px serif">Paragraph text</p></section>${prose}
    <section id="direct" class="alt" style="font-size:20px;font-weight:700">Direct section text</section>
    <figure><figcaption id="caption">Caption</figcaption></figure><aside id="aside">Aside</aside>
    <table><tr><td><span id="cell">Cell</span></td></tr></table><pre><code id="code">Code</code></pre>`,
  )
  await expect(chapter.locator('#wrapper')).toHaveCSS('font-size', '40px')
  await expect(chapter.locator('#wrapper p')).toHaveCSS('font-size', '24px')
  const direct = chapter.locator('#direct')
  await expect(direct).toHaveCSS('font-family', /Secondary Test/)
  await expect(direct).toHaveCSS('font-size', '30px')
  await expect(direct).toHaveCSS('font-weight', '800')
  for (const id of ['cell', 'code', 'caption', 'aside']) {
    await expect(chapter.locator(`#${id}`)).toHaveCSS('font-weight', '400')
    await expect(chapter.locator(`#${id}`)).not.toHaveCSS('font-family', /Test/)
  }
})

for (const display of ['inline', 'inline-block', 'block']) {
  test(`span display ${display} determines eligibility for first place`, async ({ page }) => {
    const chapter = await openChapter(
      page,
      'Title',
      `<h1>Title</h1><p id="outer">A<span id="long" class="alt"
      style="display:${display};font-size:20px">${'Long annotation. '.repeat(15)}</span></p>`,
    )
    const block = display === 'block'
    await expect(chapter.locator('#long')).toHaveCSS('font-family', block ? /Primary Test/ : /Secondary Test/)
    await expect(chapter.locator('#outer')).toHaveCSS('font-family', block ? /Secondary Test/ : /Primary Test/)
    await expect(chapter.locator('#long')).toHaveCSS('font-size', block ? '24px' : '30px')
  })
}

for (const [name, title, first, second, isTitle] of [
  ['separate owners', '新建记录页', '甲 乙，丙丁戊', '横线与圆点', true],
  ['one over limit', '样式记录', '排版页', '横线与圆点', false],
  ['empty title boundary', '', '字'.repeat(20), '节', true],
  ['empty title overflow', '', '字'.repeat(21), '节', false],
  ['word boundary', 'Three word title', 'One, two three!', 'New part', true],
  ['word overflow', 'Three word title', 'One two three four', 'New part', false],
] as const) {
  test(`chapter opening length: ${name}`, async ({ page }) => {
    const chapter = await openChapter(
      page,
      title,
      `<div><span class="alt" id="one">${first}</span>
      <p class="alt" id="two">${second}</p></div>${prose}`,
    )
    for (const id of ['one', 'two']) {
      const el = chapter.locator(`#${id}`)
      await expect(el).toHaveCSS('font-family', isTitle ? 'monospace' : /Secondary Test/)
      await expect(el).toHaveCSS('line-height', isTitle ? '19px' : '48px')
    }
    await expect(chapter.locator('#prose')).toHaveCSS('line-height', '48px')
  })
}

test('hidden heading followed by ordinary prose, semantic headings and authored alignment', async ({ page }) => {
  const chapter = await openChapter(
    page,
    'Title',
    `<h1 hidden="hidden">Title</h1>${prose}
    ${[1, 2, 3, 4, 5, 6].map((i) => `<h${i} class="${i <= 3 ? 'alt' : 'same'}">Heading ${i}</h${i}>`).join('')}
    <p id="center" style="text-align:center">Centered prose</p>`,
    'h1,h2,h3,h4,h5,h6 {font-size:20px;line-height:23px}',
  )
  await expect(chapter.locator('h1[hidden]')).toBeHidden()
  await expect(chapter.locator('#prose')).toHaveCSS('font-family', /Primary Test/)
  await expect(chapter.locator('#prose')).toHaveCSS('text-align', 'justify')
  await expect(chapter.locator('#center')).toHaveCSS('text-align', 'center')
  for (const i of [1, 2, 3, 4, 5, 6]) {
    const h = chapter.locator(`h${i}:not([hidden])`)
    await expect(h).toHaveCSS('font-family', i <= 3 ? 'monospace' : /Primary Test/)
    await expect(h).toHaveCSS('font-size', '30px')
    await expect(h).toHaveCSS('line-height', '23px')
  }
})

test('list text at the chapter opening follows body settings', async ({ page }) => {
  const chapter = await openChapter(
    page,
    'Five word chapter title',
    `<ol><li class="alt">Part one</li></ol>
    ${prose}<ul><li class="alt">Part two</li></ul>`,
  )
  for (const list of ['ol', 'ul']) {
    await expect(chapter.locator(`${list} li`)).toHaveCSS('font-family', /Secondary Test/)
    await expect(chapter.locator(`${list} li`)).toHaveCSS('line-height', '48px')
  }
})

for (const [name, style, opening] of [
  ['smaller vertical title', 'font-size:12px', true],
  ['weight-only title', 'font-weight:700', true],
  ['centered prose', 'text-align:center', false],
] as const) {
  test(`hidden opening followed by ${name}`, async ({ page }) => {
    const chapter = await openChapter(
      page,
      '排版页',
      `<h1 hidden="hidden">隐藏</h1><p id="first" style="${style}">蓝点</p>
      ${prose}<p id="later" style="${style}">绿点</p>`,
      name === 'smaller vertical title' ? 'html,body{writing-mode:vertical-rl}' : '',
    )
    await expect(chapter.locator('#first')).toHaveCSS('line-height', opening ? '19px' : '48px')
    await expect(chapter.locator('#later')).toHaveCSS(
      'line-height',
      name === 'smaller vertical title' ? '36px' : '48px',
    )
    if (name === 'smaller vertical title')
      await expect(chapter.locator('#first')).toHaveCSS('writing-mode', 'vertical-rl')
  })
}

test('heading-only page uses the document baseline', async ({ page }) => {
  const chapter = await openChapter(page, 'Title', '<h1 style="font-size:32px;line-height:38px">Title</h1>')
  await expect(chapter.locator('h1')).toHaveCSS('font-size', '48px')
  await expect(chapter.locator('h1')).toHaveCSS('line-height', '38px')
})

test('body style combinations preserve relative typography and specialized indents', async ({ page }) => {
  const rows = Array.from({ length: 32 }, (_, i) => {
    const secondary = !!(i & 1),
      bold = !!(i & 2),
      small = !!(i & 4),
      flush = !!(i & 8),
      centered = !!(i & 16)
    const size = small ? 12 : 16
    const css = `font:${bold ? 700 : 400} ${size}px ${secondary ? 'monospace' : 'serif'};text-indent:${flush ? '0' : '2em'};text-align:${centered ? 'center' : 'start'}`
    return { css, secondary, bold, size, flush, centered }
  })
  const chapter = await openChapter(
    page,
    'Title',
    `<h2>Title</h2>
    ${'<p style="text-indent:2em">A long baseline paragraph for scoring.</p>'.repeat(6)}
    ${rows.map(({ css }, i) => `<p id="r${i}" style="${css}">row ${i}</p>`).join('')}
    <p id="hanging" style="text-indent:-1em">Hanging indent</p>
    <p id="inset" style="margin-inline:48px;text-indent:2em">Inset prose</p>`,
  )
  for (const [i, row] of rows.entries()) {
    const el = chapter.locator(`#r${i}`),
      size = row.size * 1.5
    await expect(el).toHaveCSS('font-family', row.secondary ? /Secondary Test/ : /Primary Test/)
    await expect(el).toHaveCSS('font-weight', row.bold ? '800' : '500')
    await expect(el).toHaveCSS('font-size', `${size}px`)
    await expect(el).toHaveCSS('line-height', `${size * 2}px`)
    await expect(el).toHaveCSS('text-indent', `${row.flush ? 0 : row.centered ? size * 2 : size}px`)
    await expect(el).toHaveCSS('text-align', row.centered ? 'center' : 'start')
  }
  await expect(chapter.locator('#hanging')).toHaveCSS('text-indent', '-24px')
  await expect(chapter.locator('#inset')).toHaveCSS('text-indent', '48px')
})

for (const primaryOnly of [true, false]) {
  test(`changing only the ${primaryOnly ? 'primary' : 'secondary'} font respects inline ownership`, async ({
    page,
  }) => {
    const chapter = await openChapter(
      page,
      'Grid',
      '<h1>Grid</h1><p id="outer">Outer text <span class="alt">Inner text</span></p>',
      '',
      primaryOnly ? { secondaryFontFamily: undefined } : { fontFamily: undefined },
    )
    await expect(chapter.locator('#outer')).toHaveCSS('font-family', primaryOnly ? /Primary Test/ : 'serif')
    await expect(chapter.locator('#outer span')).toHaveCSS('font-family', primaryOnly ? 'monospace' : /Secondary Test/)
  })
}

test('nested opening units count their own text independently', async ({ page }) => {
  const chapter = await openChapter(page, '几何页', `<p class="alt" id="outer">方格<span>圆点</span></p>${prose}`)
  await expect(chapter.locator('#outer')).toHaveCSS('font-family', 'monospace')
  await expect(chapter.locator('#outer span')).toHaveCSS('line-height', '19px')
})

test('hidden ancestors cannot contribute the winning paragraph style', async ({ page }) => {
  const hidden = `<span style="display:block;font:32px monospace">${'Invisible text. '.repeat(60)}</span>`
  const chapter = await openChapter(
    page,
    'Visible text',
    `<div hidden="hidden">${hidden}</div><div class="removed">${hidden}</div>
    <section style="display:contents">${prose}</section>`,
    '.removed{display:none}',
  )
  await expect(chapter.locator('#prose')).toHaveCSS('font-size', '24px')
  await expect(chapter.locator('#prose')).toHaveCSS('font-family', /Primary Test/)
})
