import assert from 'node:assert/strict'

import { test } from 'vitest'

import * as bodyTextModule from '../../src/bodyText.ts'
import * as noteIndexModule from '../../src/noteIndex.ts'
import * as stylesModule from '../../src/styles.ts'

const {
  bodyTextAttribute,
  bodyTextIndentSelector,
  bodyTextInlineFollowFontAttribute,
  bodyTextInlineSecondaryFontAttribute,
  bodyTextFontWeightOffsetAttribute,
  bodyTextFontSizeRatioAttribute,
  bodyTextPreserveFontAttribute,
  detectBodyTextIndexes,
  ensureBodyTextMarkers,
  getBodyTextCandidates,
  getBodyTypographyBaseline,
  noteContentAttribute,
} = bodyTextModule as Record<string, any>
const { findNoteItem: findReciprocalNoteItem, getNoteIndex } = noteIndexModule as Record<string, any>
const { createBodyTextTypographyCss } = stylesModule as Record<string, any>

class FakeTextNode {
  readonly nodeType = 3
  textContent: string

  constructor(text: string) {
    this.textContent = text
  }
}

class FakeClassList {
  values: string[]

  constructor(value: string) {
    this.values = value ? value.split(/\s+/).filter(Boolean) : []
  }

  [Symbol.iterator]() {
    return this.values[Symbol.iterator]()
  }
}

class FakeElement {
  readonly nodeType = 1
  tagName: string
  className: string
  classList: FakeClassList
  attributes: Record<string, string>
  style: Record<string, string>
  childNodes: Array<FakeElement | FakeTextNode>
  parentElement: FakeElement | undefined
  ownerDocument?: any

  constructor(
    tagName: string,
    options: {
      attributes?: Record<string, string>
      className?: string
      style?: Record<string, string>
    } = {},
  ) {
    this.tagName = tagName.toUpperCase()
    this.className = options.className || ''
    this.classList = new FakeClassList(this.className)
    this.attributes = options.attributes || {}
    this.style = {
      backgroundColor: 'rgba(0, 0, 0, 0)',
      color: 'rgb(0, 0, 0)',
      display: ['span', 'em', 'strong', 'a'].includes(tagName) ? 'inline' : 'block',
      fontFamily: 'serif',
      fontSize: '16px',
      fontStyle: 'normal',
      fontWeight: '400',
      lineHeight: '24px',
      marginBottom: '0px',
      marginTop: '0px',
      textAlign: 'start',
      textIndent: '0px',
      visibility: 'visible',
      ...(options.style || {}),
    }
    this.childNodes = []
    this.parentElement = undefined
  }

  append(...nodes: Array<string | FakeElement | FakeTextNode>) {
    nodes.forEach((node) => {
      const child = typeof node === 'string' ? new FakeTextNode(node) : node
      if (child.nodeType === 1) child.parentElement = this
      this.childNodes.push(child)
    })
    return this
  }

  get localName() {
    return this.tagName.toLowerCase()
  }

  matches(selector: string) {
    return matchesAnySelector(this, selector)
  }

  get textContent(): string {
    return this.childNodes.map((node) => node.textContent || '').join('')
  }

  get id() {
    return this.getAttribute('id') || ''
  }

  getAttribute(name: string) {
    return this.attributes[name] || null
  }

  removeAttribute(name: string) {
    delete this.attributes[name]
  }

  setAttribute(name: string, value: unknown) {
    this.attributes[name] = String(value)
  }

  closest(selector: string): FakeElement | undefined {
    if (matchesAnySelector(this, selector)) return this

    for (let node = this.parentElement; node; node = node.parentElement) {
      if (matchesAnySelector(node, selector)) return node
    }
  }

  contains(target: FakeElement | FakeTextNode): boolean {
    if (target === this) return true

    return this.childNodes.some((node) => node === target || (node.nodeType === 1 && node.contains(target)))
  }

  get previousElementSibling() {
    const siblings = this.parentElement?.childNodes.filter((node) => node.nodeType === 1)
    const index = siblings?.indexOf(this) ?? -1
    return index > 0 ? (siblings?.[index - 1] ?? null) : null
  }

  get nextElementSibling() {
    const siblings = this.parentElement?.childNodes.filter((node) => node.nodeType === 1)
    const index = siblings?.indexOf(this) ?? -1
    return index >= 0 ? (siblings?.[index + 1] ?? null) : null
  }

  compareDocumentPosition(target: FakeElement) {
    const root = getRootElement(this)
    const elements: FakeElement[] = []
    walkElements(root, (el) => elements.push(el))
    const sourceIndex = elements.indexOf(this)
    const targetIndex = elements.indexOf(target)

    if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) {
      return 0
    }

    return targetIndex > sourceIndex ? 4 : 2
  }

  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0]
  }

  querySelectorAll(selector: string) {
    const result: FakeElement[] = []
    walkElements(this, (el) => {
      if (el !== this && matchesAnySelector(el, selector)) result.push(el)
    })
    return result
  }
}

function getRootElement(el: FakeElement) {
  let root = el
  while (root.parentElement) root = root.parentElement
  return root
}

function walkElements(root: FakeElement, visit: (element: FakeElement) => void) {
  root.childNodes.forEach((node) => {
    if (node.nodeType !== 1) return
    visit(node)
    walkElements(node, visit)
  })
}

function matchesAnySelector(el: FakeElement, selector: string) {
  return selector
    .split(',')
    .map((part) => part.trim())
    .some((part) => matchesSelector(el, part))
}

function matchesSelector(el: FakeElement, selector: string): boolean {
  if (!selector) return false
  const tagName = el.tagName.toLowerCase()

  if (selector === 'blockquote > p') {
    return tagName === 'p' && el.parentElement?.tagName.toLowerCase() === 'blockquote'
  }

  if (selector.startsWith('.')) {
    return el.classList.values.includes(selector.slice(1))
  }

  const attrContains = selector.match(/^\[(.+)\*="(.+)"\]$/)
  if (attrContains) {
    const [, attrName = '', expected = ''] = attrContains
    return (el.getAttribute(attrName.replace('\\:', ':')) || '').includes(expected)
  }

  const attrEquals = selector.match(/^\[(.+)="(.+)"\]$/)
  if (attrEquals) {
    const [, attrName = '', expected = ''] = attrEquals
    return el.getAttribute(attrName.replace('\\:', ':')) === expected
  }

  const attrExists = selector.match(/^\[(.+)\]$/)
  if (attrExists) {
    const [, attrName = ''] = attrExists
    return el.getAttribute(attrName.replace('\\:', ':')) !== null
  }

  const tagAttrExists = selector.match(/^([a-z]+)(\[.+\])$/)
  if (tagAttrExists) {
    const [, expectedTag = '', attributeSelector = ''] = tagAttrExists
    return tagName === expectedTag && matchesSelector(el, attributeSelector)
  }

  return selector === tagName
}

function paragraph(className: string, text: string, child?: FakeElement) {
  const p = new FakeElement('p', { className })
  p.append(text)
  if (child) p.append(child)
  return p
}

function styledParagraph(className: string, text: string, style: Record<string, string>, child?: FakeElement) {
  const p = new FakeElement('p', { className, style })
  p.append(text)
  if (child) p.append(child)
  return p
}

function span(className: string, text: string) {
  return new FakeElement('span', { className }).append(text)
}

function anchor(href: string, text: string, attributes: Record<string, string> = {}) {
  return new FakeElement('a', { attributes: { href, ...attributes } }).append(text)
}

function createContents(body: FakeElement) {
  const document = {
    body,
    createRange: () => {
      let start: FakeElement
      let end: FakeElement
      return {
        setStart(el: FakeElement) {
          start = el
        },
        setEnd(el: FakeElement) {
          end = el
        },
        get commonAncestorContainer() {
          let ancestor = start
          while (!ancestor.contains(end) && ancestor.parentElement) ancestor = ancestor.parentElement
          return ancestor
        },
      }
    },
    getElementById: (id: string) => {
      let result: FakeElement | undefined
      walkElements(body, (el) => {
        if (!result && el.getAttribute('id') === id) result = el
      })
      return result
    },
    querySelector: (selector: string) => body.querySelector(selector),
    querySelectorAll: (selector: string) => body.querySelectorAll(selector),
  }
  walkElements(body, (el) => {
    el.ownerDocument = document
  })
  body.ownerDocument = document

  return {
    document,
    window: {
      getComputedStyle: (el: FakeElement) => el.style,
    },
  }
}

function testBodyParagraphOwnsReadableInlineTypography() {
  const body = new FakeElement('body')
  const bodyParagraphs = [
    paragraph('main', '这是第一段正文内容，包含足够多的连续叙述文字，用来代表普通正文段落。'),
    paragraph('main', '这是第二段正文内容，仍然是普通正文，应当被识别为主体文字。'),
    paragraph('main', '这是第三段正文内容，和前面段落保持相同的标签、class 与样式。'),
  ]
  const annotation = new FakeElement('span', {
    className: 'commentary-body',
    style: {
      fontFamily: 'serif',
      fontSize: '12px',
      fontWeight: '400',
    },
  }).append('这是由行内元素承载的连续阅读内容，用于验证段落统计包含可见的后代文字。')
  const emphasized = new FakeElement('span', {
    className: 'emphasis',
    style: {
      fontFamily: 'cursive',
      fontSize: '20px',
      fontWeight: '700',
    },
  }).append('保留不同的字体和字重。')
  const mixedParagraph = new FakeElement('p', { className: 'main' }).append('正文引导文字：', annotation, emphasized)

  const variants = ['serif', 'cursive'].map((fontFamily) =>
    styledParagraph('variant', 'Synthetic alternate reading paragraph. '.repeat(3), {
      fontFamily,
      fontSize: '14.4px',
      fontWeight: '350',
    }),
  )
  body.append(...variants, ...bodyParagraphs, mixedParagraph)

  const contents = createContents(body)
  const candidates = getBodyTextCandidates(contents.document)
  const bodyIndexes = detectBodyTextIndexes(contents, candidates)

  const selectedClasses = bodyIndexes.map((index: number) => candidates[index]!.className)

  assert.deepStrictEqual(selectedClasses, [
    'variant',
    'variant',
    'main',
    'main',
    'main',
    'main',
    'commentary-body',
    'emphasis',
  ])

  ensureBodyTextMarkers(contents)
  assert.strictEqual(annotation.getAttribute(bodyTextFontSizeRatioAttribute), '0.75')
  assert.strictEqual(annotation.getAttribute(bodyTextAttribute), 'true')
  assert.strictEqual(annotation.getAttribute(bodyTextFontWeightOffsetAttribute), '0')
  assert.strictEqual(emphasized.getAttribute(bodyTextFontSizeRatioAttribute), '1.25')
  assert.strictEqual(emphasized.getAttribute(bodyTextPreserveFontAttribute), 'true')
  assert.strictEqual(emphasized.getAttribute(bodyTextFontWeightOffsetAttribute), '300')
  for (const variant of variants) {
    assert.strictEqual(variant.getAttribute(bodyTextFontSizeRatioAttribute), '0.9')
    assert.strictEqual(variant.getAttribute(bodyTextFontWeightOffsetAttribute), '-50')
  }

  const css = createBodyTextTypographyCss(contents.document, {
    fontFamily: 'Reader Serif',
    fontSize: '24px',
    fontWeight: 600,
  })
  assert.match(css, /font-size:\s*18px\s*!important/)
  assert.match(css, /font-size:\s*30px\s*!important/)
  assert.match(css, /font-size:\s*21.6px\s*!important/)
  assert.match(css, /font-weight:\s*550\s*!important/)
  assert.match(css, /font-weight:\s*900\s*!important/)
  assert.match(css, /data-flow-body-text-inline-follow-font="true"/)
  variants.forEach((variant) => {
    variant.style.fontSize = '21.6px'
    variant.style.fontWeight = '550'
  })
  ensureBodyTextMarkers(contents)
  const changedCss = createBodyTextTypographyCss(contents.document, { fontSize: '20px', fontWeight: 800 })
  assert.match(changedCss, /font-size:\s*18px\s*!important/)
  const lightCss = createBodyTextTypographyCss(contents.document, { fontWeight: 1 })
  assert.match(lightCss, /data-flow-body-text-font-weight-offset="-50"\]\s*\{\s*font-weight:\s*1\s*!important/)
  assert.match(changedCss, /font-weight:\s*750\s*!important/)
  assert.match(changedCss, /font-weight:\s*1000\s*!important/)
}

function testEmptyParagraphWrappersLeaveFontSelectionToTheirSpans() {
  const body = new FakeElement('body')
  const main = { fontFamily: 'sans-serif', fontSize: '20px' }
  const other = { fontFamily: 'cursive' }
  const emphasis = new FakeElement('em', { style: other }).append('Aside')
  const first = new FakeElement('span', { style: main }).append('a '.repeat(40), emphasis)
  const start = new FakeElement('span', { style: main }).append('b'.repeat(30))
  const end = new FakeElement('span', { style: { ...main, fontWeight: '700' } }).append('c'.repeat(30))
  const quote = new FakeElement('span', { style: other }).append('d'.repeat(50))
  const credit = new FakeElement('span', { style: { ...other, display: 'block' } }).append('e'.repeat(70))
  const paragraphs = [
    new FakeElement('p').append(first),
    new FakeElement('p').append(start, quote, end, new FakeElement('sup').append('1')),
  ]
  body.append(...paragraphs, new FakeElement('p').append(credit))

  const contents = createContents(body)
  assert.strictEqual(getBodyTypographyBaseline(contents).fontSize, 20)
  ensureBodyTextMarkers(contents)

  paragraphs.forEach((paragraph) => assert.strictEqual(paragraph.getAttribute(bodyTextAttribute), null))
  for (const wrapper of [first, start, end]) {
    assert.strictEqual(wrapper.getAttribute(bodyTextAttribute), 'true')
    assert.strictEqual(wrapper.getAttribute(bodyTextPreserveFontAttribute), null)
  }
  assert.strictEqual(end.getAttribute(bodyTextFontWeightOffsetAttribute), '300')
  assert.strictEqual(quote.getAttribute(bodyTextPreserveFontAttribute), 'true')
  assert.strictEqual(credit.getAttribute(bodyTextPreserveFontAttribute), 'true')
  assert.strictEqual(emphasis.getAttribute(bodyTextInlineSecondaryFontAttribute), 'true')
  assert.ok(paragraphs.every((paragraph) => paragraph.matches(bodyTextIndentSelector)))
}

test('the text inside a fully wrapped bold paragraph supplies and follows the primary font', () => {
  const run = new FakeElement('b', {
    style: { fontFamily: 'cursive', fontSize: '18px', fontWeight: '700' },
  }).append('Continuous prose in a bold typeface.')
  const body = new FakeElement('body').append(new FakeElement('p').append(new FakeElement('span').append(run)))
  const contents = createContents(body)
  ensureBodyTextMarkers(contents)
  assert.strictEqual(run.getAttribute(bodyTextInlineFollowFontAttribute), 'true')
  assert.strictEqual(run.getAttribute(bodyTextFontSizeRatioAttribute), '1')
  assert.strictEqual(run.getAttribute(bodyTextFontWeightOffsetAttribute), '0')
})

function testLongInlineTextKeepsParagraphBaseline() {
  const body = new FakeElement('body')
  const visible = new FakeElement('span', {
    style: { fontFamily: 'cursive', fontSize: '20px', fontWeight: '500' },
  }).append('Visible text defines the chapter baseline. '.repeat(4))
  const emphasis = new FakeElement('strong', {
    style: { fontFamily: 'fantasy', fontSize: '28px', fontWeight: '700' },
  }).append('Hi')
  const nested = new FakeElement('p', { style: { fontSize: '32px' } }).append(
    emphasis,
    new FakeElement('span').append(visible),
  )
  body.append(nested, paragraph('', 'x'), paragraph('', 'y'))
  const contents = createContents(body)
  ensureBodyTextMarkers(contents)
  assert.strictEqual(visible.getAttribute(bodyTextFontSizeRatioAttribute), '1.25')
  assert.strictEqual(visible.getAttribute(bodyTextFontWeightOffsetAttribute), '100')
  assert.strictEqual(visible.getAttribute(bodyTextPreserveFontAttribute), 'true')
  assert.strictEqual(emphasis.getAttribute(bodyTextFontSizeRatioAttribute), '1.75')
}

function testBookNotesShareRelativeTypographyWithoutParagraphLayout() {
  const body = new FakeElement('body')
  const ref = anchor('#note-relative', '[1]', { id: 'note-source' })
  const main = styledParagraph('', 'Main reading text. '.repeat(30), { fontSize: '20px' }).append(ref)
  const text = new FakeElement('p', { style: { fontSize: '14px', fontWeight: '300', fontFamily: 'cursive' } }).append(
    'Note reading text.',
  )
  const inline = new FakeElement('span', { style: { fontSize: '10px', fontWeight: '700' } }).append('Note emphasis.')
  text.append(inline)
  const tableText = paragraph('', 'Protected table text.')
  const code = new FakeElement('code').append('Protected code.')
  const listText = paragraph('', 'Protected nested list.')
  const note = new FakeElement('aside', { attributes: { id: 'note-relative', 'epub:type': 'footnote' } }).append(
    'Mixed container text remains unchanged to protect its table.',
    text,
    new FakeElement('table').append(new FakeElement('td').append(tableText)),
    code,
    new FakeElement('ul').append(new FakeElement('li').append(listText)),
  )
  body.append(main, note)
  const contents = createContents(body)
  ensureBodyTextMarkers(contents)
  assert.strictEqual(text.getAttribute(bodyTextFontSizeRatioAttribute), '0.7')
  assert.strictEqual(text.getAttribute(bodyTextFontWeightOffsetAttribute), '-100')
  assert.strictEqual(text.getAttribute(bodyTextInlineSecondaryFontAttribute), 'true')
  assert.strictEqual(text.getAttribute(bodyTextAttribute), null)
  assert.strictEqual(inline.getAttribute(bodyTextFontSizeRatioAttribute), '0.5')
  assert.strictEqual(inline.getAttribute(bodyTextFontWeightOffsetAttribute), '300')
  for (const excluded of [note, tableText, code, listText]) {
    assert.strictEqual(excluded.getAttribute(bodyTextFontSizeRatioAttribute), null)
    assert.strictEqual(excluded.getAttribute(bodyTextInlineFollowFontAttribute), null)
  }
}

function testSameBaseStyleParagraphsAreCountedAsBodyText() {
  const body = new FakeElement('body')
  const firstParagraph = styledParagraph('first', '这是第一段正文内容。', { textIndent: '0px' }, span('first', '一'))
  const bodyParagraphs = [
    styledParagraph('', '这是第二段正文内容，仍然是普通正文，应当被识别为主体文字。', { textIndent: '32px' }),
    styledParagraph('', '这是第三段正文内容，和前面段落保持相同的基础字体样式。', { textIndent: '32px' }),
  ]

  body.append(firstParagraph, ...bodyParagraphs)

  const contents = createContents(body)
  const candidates = getBodyTextCandidates(contents.document)
  const bodyIndexes = detectBodyTextIndexes(contents, candidates)

  const selectedClasses = bodyIndexes.map((index: number) => candidates[index]!.className)

  assert.deepStrictEqual(selectedClasses, ['first', 'first', '', ''])
}

function testBodyTextIgnoresClassNameWhenComputedStyleMatches() {
  const body = new FakeElement('body')
  for (const name of ['a', 'b', 'c', 'd']) {
    for (let i = 0; i < 2; i++) body.append(styledParagraph(name, 'Repeated prose. '.repeat(5), { fontSize: '20px' }))
  }
  for (let i = 0; i < 3; i++) body.append(styledParagraph('note', 'Repeated notes. '.repeat(5), { fontSize: '14px' }))
  // Splitting the eight paragraphs by class would let the three notes win.
  assert.strictEqual(getBodyTypographyBaseline(createContents(body)).fontSize, 20)
}

function testBodyTextIgnoresBlockMarginsWhenComputedStyleMatches() {
  const body = new FakeElement('body')
  const dominantText = '这是正文主段落，内容较长，用来形成当前聚类算法中的明显赢家。'.repeat(4)
  const paragraphs = [
    styledParagraph('main', dominantText, {
      marginTop: '24px',
      marginBottom: '0px',
    }),
    styledParagraph('main', dominantText, {
      marginTop: '24px',
      marginBottom: '0px',
    }),
    styledParagraph('main', '这是第三段正文，段间距可能来自出版样式，不应该拆分正文聚类。', {
      marginTop: '0px',
      marginBottom: '12px',
    }),
    styledParagraph('main', '这是第四段正文，继续使用第二组上下 margin，但仍然是同一类正文。', {
      marginTop: '0px',
      marginBottom: '12px',
    }),
    styledParagraph('main', '这是第五段正文，保持相同字体和排版，只改变块方向 margin。', {
      marginTop: '8px',
      marginBottom: '8px',
    }),
    styledParagraph('main', '这是第六段正文，继续使用第三组上下 margin，视觉文本特征不变。', {
      marginTop: '8px',
      marginBottom: '8px',
    }),
    styledParagraph('main', '这是第七段正文，末段也可能有额外下边距，但仍然是正文。', {
      marginTop: '0px',
      marginBottom: '24px',
    }),
    styledParagraph('main', '这是第八段正文，继续使用末段式下边距，应该仍然被标为正文。', {
      marginTop: '0px',
      marginBottom: '24px',
    }),
  ]

  body.append(...paragraphs)

  const contents = createContents(body)
  const candidates = getBodyTextCandidates(contents.document)
  const bodyIndexes = detectBodyTextIndexes(contents, candidates)

  assert.deepStrictEqual(bodyIndexes, [0, 1, 2, 3, 4, 5, 6, 7])
}

function testIndentUsesFirstRankedProseInsteadOfMostCommonIndent() {
  const body = new FakeElement('body')
  const prose = 'A normal body paragraph with enough continuous prose to define the section. '.repeat(6)
  body.append(
    new FakeElement('h2').append('Section title'),
    paragraph('opening', 'An unindented opening.'),
    styledParagraph('inset', 'A separated text block.', { marginInlineStart: '48px', textIndent: '32px' }),
    styledParagraph('main-1', prose, { textIndent: '32px' }),
    styledParagraph('main-2', prose, { textIndent: '32px' }),
    styledParagraph('centered', '', { textIndent: '32px' }).append(
      new FakeElement('span', { style: { display: 'block', textAlign: 'center' } }).append('Centered caption'),
    ),
    styledParagraph('font-variant', 'A differently styled body paragraph.', {
      fontSize: '24px',
      fontWeight: '700',
      textIndent: '48px',
    }),
    paragraph('unindented-1', 'An intentional unindented paragraph.'),
    paragraph('unindented-2', 'Another intentional unindented paragraph.'),
    paragraph('unindented-3', 'A final unindented paragraph.'),
  )

  const contents = createContents(body)
  ensureBodyTextMarkers(contents)
  assert.deepStrictEqual(
    body.querySelectorAll(bodyTextIndentSelector).map((element) => element.className),
    ['main-1', 'main-2', 'font-variant'],
  )
}

function testBodyTextIncludesSameFontStyleVariants() {
  const body = new FakeElement('body')
  const normalParagraphs = [
    styledParagraph(
      'main',
      '这是普通正文第一段，包含足够长的叙述内容，用来形成稳定的正文主聚类，避免短文本造成误判。',
      { fontStyle: 'normal' },
    ),
    styledParagraph('main', '这是普通正文第二段，继续提供较长的主体文本，让普通正文在总字数和数量上明显占优。', {
      fontStyle: 'normal',
    }),
    styledParagraph('main', '这是普通正文第三段，仍然保持普通字体样式，应该被识别为主体正文。', {
      fontStyle: 'normal',
    }),
  ]
  const italicParagraphs = [
    styledParagraph('main', '短斜体题词。', { fontStyle: 'italic' }),
    styledParagraph('main', '短斜体引语。', { fontStyle: 'italic' }),
    styledParagraph('main', '短斜体注记。', { fontStyle: 'italic' }),
  ]

  body.append(...normalParagraphs, ...italicParagraphs)

  const contents = createContents(body)
  const candidates = getBodyTextCandidates(contents.document)
  const bodyIndexes = detectBodyTextIndexes(contents, candidates)

  assert.deepStrictEqual(bodyIndexes, [0, 1, 2, 3, 4, 5])
}

function testBodyTextIncludesLeadingDifferentFontCandidates() {
  const body = new FakeElement('body')
  const mainText = '这是主正文段落，包含连续叙述内容，用来形成稳定的正文赢家。'.repeat(4)
  const variantText = '这是另一组正文段落，出版样式略有不同，但仍然应当获得正文排版。'.repeat(3)
  const paragraphs = [
    styledParagraph('main', mainText, { fontFamily: 'serif' }),
    styledParagraph('main', mainText, { fontFamily: 'serif' }),
    styledParagraph('main', mainText, { fontFamily: 'serif' }),
    styledParagraph('quote', '短引。', {
      fontFamily: 'fantasy',
      marginLeft: '64px',
      marginRight: '64px',
    }),
    styledParagraph('quote', '短注。', {
      fontFamily: 'fantasy',
      marginLeft: '64px',
      marginRight: '64px',
    }),
    styledParagraph('quote', '落款。', {
      fontFamily: 'fantasy',
      marginLeft: '64px',
      marginRight: '64px',
    }),
    styledParagraph('quote', '题记。', {
      fontFamily: 'fantasy',
      marginLeft: '64px',
      marginRight: '64px',
    }),
    styledParagraph('variant', variantText, { fontFamily: 'monospace' }),
    styledParagraph('variant', variantText, { fontFamily: 'monospace' }),
    styledParagraph('short-main', 'Short.', { fontFamily: 'serif', fontSize: '12px' }),
    styledParagraph('short-alternate', 'Brief.', { fontFamily: 'cursive', fontSize: '14px' }),
    styledParagraph('later-alternate', 'End.', { fontFamily: 'sans-serif', fontSize: '15px' }),
  ]

  body.append(...paragraphs)
  for (const tag of ['table', 'pre', 'code', 'h2']) {
    body.append(new FakeElement(tag).append(new FakeElement('div').append('Structured text.')))
  }

  const contents = createContents(body)
  const candidates = getBodyTextCandidates(contents.document)
  const bodyIndexes = detectBodyTextIndexes(contents, candidates)

  assert.deepStrictEqual(bodyIndexes, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
}

function testBodyTextFontVariantsUseSecondaryFont() {
  const body = new FakeElement('body')
  const mainText = '这是主正文段落，承载大部分连续叙述内容，用来确定完整字体排版的字体来源。'.repeat(4)
  const variantText = '这是另一组正文段落，使用不同字体承载正文内容，字号行高等阅读排版仍应生效。'.repeat(3)
  const sameFontVariantText = '这是同字体但缩进不同的正文段落，应当和主正文一样允许应用用户选择的字体。'.repeat(3)
  const paragraphs = [
    styledParagraph('main', mainText, { fontFamily: 'serif' }),
    styledParagraph('main', mainText, { fontFamily: 'serif' }),
    styledParagraph('main', mainText, { fontFamily: 'serif' }),
    styledParagraph('variant', variantText, { fontFamily: 'monospace' }),
    styledParagraph('variant', variantText, { fontFamily: 'cursive' }),
    styledParagraph('same-font', sameFontVariantText, {
      fontFamily: 'serif',
      textIndent: '32px',
    }),
    styledParagraph('same-font', sameFontVariantText, {
      fontFamily: 'serif',
      textIndent: '32px',
    }),
  ]

  const alternateInline = new FakeElement('span', { style: { fontFamily: 'sans-serif' } }).append('Alternate text.')
  const mainInline = new FakeElement('span', { style: { fontFamily: 'serif' } }).append('Main text.')
  const matchingInline = new FakeElement('span', { style: { fontFamily: 'monospace' } }).append('Matching text.')
  const otherMatchingInline = new FakeElement('span', { style: { fontFamily: 'cursive' } }).append('Other text.')
  const matchingChild = new FakeElement('span', { style: { fontFamily: 'serif' } }).append('Matching child.')
  const returningChild = new FakeElement('span', { style: { fontFamily: 'monospace' } }).append('Returning child.')
  mainInline.append(matchingChild, returningChild)
  paragraphs[0]!.append(alternateInline)
  paragraphs[3]!.append(mainInline, matchingInline)
  paragraphs[4]!.append(otherMatchingInline)
  body.append(...paragraphs)

  const contents = createContents(body)
  ensureBodyTextMarkers(contents)

  paragraphs.slice(0, 3).forEach((el) => {
    assert.strictEqual(el.getAttribute(bodyTextAttribute), 'true')
    assert.strictEqual(el.getAttribute(bodyTextPreserveFontAttribute), null)
  })
  paragraphs.slice(3, 5).forEach((el) => {
    assert.strictEqual(el.getAttribute(bodyTextAttribute), 'true')
    assert.strictEqual(el.getAttribute(bodyTextPreserveFontAttribute), 'true')
  })
  paragraphs.slice(5).forEach((el) => {
    assert.strictEqual(el.getAttribute(bodyTextAttribute), 'true')
    assert.strictEqual(el.getAttribute(bodyTextPreserveFontAttribute), null)
  })
  for (const el of [matchingInline, otherMatchingInline, alternateInline, returningChild]) {
    assert.strictEqual(el.getAttribute(bodyTextPreserveFontAttribute), 'true')
  }
  for (const el of [mainInline, matchingChild]) {
    assert.strictEqual(el.getAttribute(bodyTextAttribute), 'true')
    assert.strictEqual(el.getAttribute(bodyTextPreserveFontAttribute), null)
  }
  const primaryOnly = createBodyTextTypographyCss(contents.document, { fontFamily: 'Primary+ Serif' })
  const secondaryOnly = createBodyTextTypographyCss(contents.document, {}, 'Secondary+ Serif')
  assert.match(primaryOnly, /font-family:\s*"Primary\+ Serif", serif\s*!important/)
  assert.doesNotMatch(primaryOnly, /data-flow-body-text-inline-secondary-font/)
  assert.match(secondaryOnly, /font-family:\s*"Secondary\+ Serif", monospace\s*!important/)
  assert.match(secondaryOnly, /font-family:\s*"Secondary\+ Serif", sans-serif\s*!important/)
  assert.match(secondaryOnly, /data-flow-body-text-preserve-font="true"/)
  assert.match(secondaryOnly, /data-flow-body-text-inline-secondary-font="true"/)
}

function testReciprocalNoteContentIsMarkedStructurally() {
  const body = new FakeElement('body')
  const source = anchor('notes.html#note-1', '1', { id: 'back-note-1' })
  const bodyParagraph = new FakeElement('p').append(
    '这是普通正文内容，正文里的脚注引用不应该让整段被标记成注释内容。',
    new FakeElement('sup').append(source),
  )
  const linkedNote = new FakeElement('p', {
    attributes: { id: 'note-1' },
    className: 'footnote',
  }).append(anchor('chapter.html#back-note-1', '[1]'), ' 这是通过结构识别出来的注释内容。')
  const classOnlyFootnote = paragraph('footnote', '这段只有 footnote class，没有链接关系，不应该被当作可操作注释。')

  body.append(bodyParagraph, linkedNote, classOnlyFootnote)

  const contents = createContents(body)
  ensureBodyTextMarkers(contents)

  assert.strictEqual(linkedNote.getAttribute(noteContentAttribute), 'true')
  assert.strictEqual(classOnlyFootnote.getAttribute(noteContentAttribute), null)
  assert.strictEqual(bodyParagraph.getAttribute(noteContentAttribute), null)
}

function testSemanticNoteFallbackMarksNamedNoteContent() {
  const body = new FakeElement('body')
  const source = new FakeElement('a', {
    attributes: {
      class: 'duokan-footnote',
      href: 'notes.html#semantic-note',
    },
    className: 'duokan-footnote',
  }).append(new FakeElement('img'))
  const bodyParagraph = new FakeElement('p').append('正文图片脚注', source)
  const footnoteList = new FakeElement('ol', {
    className: 'duokan-footnote-content',
  })
  const footnoteItem = new FakeElement('li', {
    attributes: { id: 'semantic-note' },
    className: 'duokan-footnote-item',
  }).append(new FakeElement('p').append('这是没有回链的命名兜底脚注内容。'))

  footnoteList.append(footnoteItem)
  body.append(bodyParagraph, footnoteList)

  const contents = createContents(body)
  ensureBodyTextMarkers(contents)

  assert.strictEqual(findReciprocalNoteItem(source, footnoteItem), footnoteItem)
  assert.strictEqual(footnoteList.getAttribute(noteContentAttribute), 'true')
  assert.strictEqual(bodyParagraph.getAttribute(noteContentAttribute), null)
}

function testLinkedNoteResolutionUsesHashTargetItem() {
  const body = new FakeElement('body')
  const chapter = new FakeElement('div', { className: 'chapter' })
  const heading = new FakeElement('h1').append(
    '第5卷　比例',
    anchor('part0007.xhtml#ft1_142', '[1]', { id: 'fn1_142' }),
  )
  const bodyParagraph = paragraph('', '这是章节正文内容，正文容器不应该被当作尾注隐藏。')
  const footnotes = new FakeElement('div', { className: 'footnotes' })
  const footnote = new FakeElement('p', { className: 'footnote' }).append(
    anchor('part0007.xhtml#fn1_142', '[1]', { id: 'ft1_142' }),
    ' 这是标题脚注正文。',
  )

  footnotes.append(footnote)
  chapter.append(heading, bodyParagraph, footnotes)
  body.append(chapter)

  const contents = createContents(body)
  ensureBodyTextMarkers(contents)

  assert.strictEqual(chapter.getAttribute(noteContentAttribute), null)
  assert.strictEqual(heading.getAttribute(noteContentAttribute), null)
  assert.strictEqual(bodyParagraph.getAttribute(noteContentAttribute), null)
  assert.strictEqual(footnotes.getAttribute(noteContentAttribute), 'true')
}

function testReciprocalNoteItemRequiresBacklinkToSourceAnchor() {
  const body = new FakeElement('body')
  const source = anchor('notes.html#note-1', '[1]', { id: 'back-note-1' })
  const sourceParagraph = new FakeElement('p').append('正文带有注释引用', source)
  const noteLink = anchor('chapter.html#back-note-1', '[1]', { id: 'note-1' })
  const noteItem = new FakeElement('p').append(noteLink, ' 这是双向链接确认后的注释。')
  const wrongBacklink = anchor('chapter.html#other-ref', '[2]', {
    id: 'note-2',
  })
  const wrongNoteItem = new FakeElement('p').append(wrongBacklink, ' 这条没有指回正文引用。')
  const definitionSource = anchor('notes.html#note-3', '3')
  const definitionMarker = new FakeElement('sup', { attributes: { id: 'back-note-3' } }).append(definitionSource)
  const definitionSourceParagraph = new FakeElement('p').append('正文里的定义列表注释引用', definitionMarker)
  const definitionNote = new FakeElement('dl', {
    attributes: { id: 'note-3' },
  }).append(
    new FakeElement('dt').append('[', anchor('chapter.html#back-note-3', '←3'), ']'),
    new FakeElement('dd').append(new FakeElement('p').append('定义列表注释。')),
  )

  body.append(sourceParagraph, noteItem, wrongNoteItem, definitionSourceParagraph, definitionNote)
  createContents(body)

  assert.strictEqual(findReciprocalNoteItem(source, noteLink), noteItem)
  assert.strictEqual(findReciprocalNoteItem(source, wrongBacklink), undefined)
  assert.strictEqual(findReciprocalNoteItem(definitionSource, definitionNote), definitionNote)

  for (const nested of [false, true]) {
    const wrappedSource = anchor('chapter.html#annot5', '[1]')
    const reference = new FakeElement('span', { attributes: { id: 'ref5' } }).append(
      nested ? new FakeElement('sup').append(wrappedSource) : wrappedSource,
    )
    const wrappedNote = new FakeElement('p', { attributes: { id: 'annot5' } }).append(
      anchor('chapter.html#ref5', '[1].'),
      ' Synthetic traditional footnote content.',
    )
    const contents = createContents(
      new FakeElement('body').append(new FakeElement('p').append('Source text. ', reference), wrappedNote),
    )
    assert.strictEqual(findReciprocalNoteItem(wrappedSource, wrappedNote), wrappedNote)
    assert.strictEqual(getNoteIndex(contents.document).getItemForTarget(wrappedNote), wrappedNote)
  }

  for (const sourceTag of ['div', 'section', 'p', 'sibling']) {
    const chapterRef = anchor(
      'ch12.html#ch_future',
      'Chapter 12',
      sourceTag === 'sibling' ? {} : { id: 'chapter-reference' },
    )
    const sourceRoot =
      sourceTag === 'sibling'
        ? new FakeElement('div').append(new FakeElement('span', { attributes: { id: 'ch_introduction' } }), chapterRef)
        : new FakeElement(sourceTag, { attributes: { id: 'ch_introduction' } }).append(
            'Ordinary chapter cross-reference: ',
            new FakeElement('span').append(chapterRef),
          )
    const targetRoot = new FakeElement('div', { attributes: { id: 'ch_future' } }).append(
      new FakeElement('p').append(anchor('ch01.html#ch_introduction', 'Chapter 1'), ' Ordinary chapter content.'),
    )
    createContents(new FakeElement('body').append(sourceRoot))
    createContents(new FakeElement('body').append(targetRoot))
    assert.strictEqual(findReciprocalNoteItem(chapterRef, targetRoot, true), undefined, sourceTag)
  }

  const nestedSource = anchor('#nested#note', '')
  nestedSource.append(new FakeElement('span', { attributes: { id: 'nested#ref' } }).append('[2]'))
  const nestedNote = new FakeElement('p', { attributes: { id: 'nested#note' } }).append(
    anchor('#nested#ref', '[2]'),
    ' Synthetic nested-reference note.',
  )
  const nestedContents = createContents(new FakeElement('body').append(nestedSource, nestedNote))
  assert.strictEqual(findReciprocalNoteItem(nestedSource, nestedNote), nestedNote)
  assert.strictEqual(getNoteIndex(nestedContents.document).getItemForTarget(nestedNote), nestedNote)

  const jenaSource = anchor('notes.html#Jena2013', '42', { id: 'Jena2013-marker' })
  const jenaBacklink = anchor('ch02.html#Jena2013-marker', '42')
  const jenaNote = new FakeElement('p', { attributes: { id: 'Jena2013' } }).append(jenaBacklink, ' Apache Jena.')
  createContents(
    new FakeElement('body').append(
      new FakeElement('link', { attributes: { rel: 'canonical', href: 'ch02.html' } }),
      jenaSource,
    ),
  )
  createContents(
    new FakeElement('body').append(
      new FakeElement('link', { attributes: { rel: 'canonical', href: 'notes.html' } }),
      jenaNote,
    ),
  )
  assert.strictEqual(findReciprocalNoteItem(jenaSource, jenaNote, true), jenaNote)
  assert.strictEqual(findReciprocalNoteItem(jenaSource, jenaNote, false), undefined)
  assert.strictEqual(findReciprocalNoteItem(jenaSource, jenaNote), undefined)
  jenaBacklink.setAttribute('href', 'wrong-chapter.html#Jena2013-marker')
  assert.strictEqual(findReciprocalNoteItem(jenaSource, jenaNote, true), undefined)
}

function testRepeatedReferencesShareReciprocalNoteItem() {
  const body = new FakeElement('body')
  const firstSource = anchor('chapter.html#note-1', '[1]', { id: 'back-note-1' })
  const repeatedSource = anchor('chapter.html#note-1', '[1]')
  const noteLink = anchor('chapter.html#back-note-1', '[1]', { id: 'note-1' })
  const noteItem = new FakeElement('p').append(noteLink, ' 这是被正文多次引用的注释。')

  body.append(
    new FakeElement('p').append('第一次引用', firstSource),
    new FakeElement('p').append('再次引用', repeatedSource),
    noteItem,
  )
  createContents(body)

  assert.strictEqual(findReciprocalNoteItem(firstSource, noteLink), noteItem)
  assert.strictEqual(findReciprocalNoteItem(repeatedSource, noteLink), noteItem)
}

function testReciprocalNoteItemUsesBoundedTargetStructures() {
  const body = new FakeElement('body')
  const tableSource = anchor('chapter.html#note-table', '[2]', { id: 'back-table' })
  const tableSourceParagraph = new FakeElement('p').append('正文里的表格注释引用', tableSource)
  const tableTarget = new FakeElement('a', {
    attributes: { id: 'note-table' },
  })
  const chapterWrapper = new FakeElement('div', { className: 'chapter-like' })
  const tableNote = new FakeElement('table').append(
    new FakeElement('tr').append(
      new FakeElement('td').append(anchor('chapter.html#back-table', '[2]')),
      new FakeElement('td').append('这是表格尾注正文。'),
    ),
  )
  chapterWrapper.append(paragraph('', '章节包装里还有普通正文，不能被当作尾注。'), tableTarget, tableNote)

  const formulaSource = anchor('chapter.html#formula-1', '(1)')
  const formulaSourceParagraph = new FakeElement('p').append('正文里的公式编号引用', formulaSource)
  const formula = paragraph('', '(1) 这是公式内容，不是尾注。')
  formula.setAttribute('id', 'formula-1')

  body.append(tableSourceParagraph, chapterWrapper, formulaSourceParagraph, formula)
  createContents(body)

  assert.strictEqual(findReciprocalNoteItem(tableSource, tableTarget), tableNote)
  assert.notStrictEqual(findReciprocalNoteItem(tableSource, tableTarget), chapterWrapper)
  assert.strictEqual(findReciprocalNoteItem(formulaSource, formula), undefined)
}

function testSiblingReferenceIdDoesNotBelongToNestedLink() {
  const source = anchor('chapter.html#note-span', '[1]')
  const sourceMarker = new FakeElement('sup').append(
    new FakeElement('span', { attributes: { id: 'back-span' } }),
    new FakeElement('small').append(source),
  )
  const noteTarget = new FakeElement('span', { attributes: { id: 'note-span' } })
  const note = new FakeElement('p').append(anchor('chapter.html#back-span', '[1]'), ' 注释正文。')
  const body = new FakeElement('body').append(new FakeElement('p').append('正文', sourceMarker), noteTarget, note)
  createContents(body)

  // `back-span` belongs to the sibling span, not to the nested href link.
  // Supporting this shape would require guessing ownership beyond the link's DOM subtree.
  assert.strictEqual(findReciprocalNoteItem(source, noteTarget), undefined)
}

function testNoteIndexMapsBacklinksOnlyInsideRecognizedNoteItems() {
  const body = new FakeElement('body')
  const source = anchor('chapter.html#note-table', '[1]', { id: 'back-table' })
  const sourceParagraph = new FakeElement('p').append('正文', source)
  const tableTarget = new FakeElement('a', {
    attributes: { id: 'note-table' },
  })
  const wrapper = new FakeElement('div', { className: 'chapter-like' })
  const backlink = anchor('chapter.html#back-table', '[1]')
  const tableNote = new FakeElement('table').append(
    new FakeElement('tr').append(
      new FakeElement('td').append(backlink),
      new FakeElement('td').append('表格注释正文。'),
    ),
  )

  wrapper.append(paragraph('', '普通正文。'), tableTarget, tableNote)
  body.append(sourceParagraph, wrapper)
  const contents = createContents(body)

  const index = getNoteIndex(contents.document)

  assert.strictEqual(index.getItemForAnchor(backlink), tableNote)
  assert.strictEqual(index.getHideTargets().includes(wrapper), false)
  assert.strictEqual(index.getHideTargets().includes(tableNote), true)
}

function testReciprocalLinksDoNotDependOnNoteMarkerText() {
  const body = new FakeElement('body')
  const source = new FakeElement('a', {
    attributes: {
      class: 'duokan-footnote',
      href: 'chapter.html#note-duokan',
      id: 'noteref-duokan',
    },
    className: 'duokan-footnote',
  }).append(new FakeElement('img'))
  const sourceParagraph = new FakeElement('p').append('正文图片脚注', source)
  const footnoteList = new FakeElement('ol', {
    className: 'duokan-footnote-content',
  })
  const footnoteItem = new FakeElement('li', {
    attributes: { id: 'note-duokan' },
    className: 'duokan-footnote-item',
  }).append(
    new FakeElement('p', { className: 'footnote' }).append(
      anchor('chapter.html#noteref-duokan', '※'),
      ' 这是多看图片脚注正文。',
    ),
  )
  footnoteList.append(footnoteItem)
  body.append(sourceParagraph, footnoteList)
  const contents = createContents(body)

  const index = getNoteIndex(contents.document)
  const backlink = footnoteItem.querySelector('a[href]')

  assert.strictEqual(findReciprocalNoteItem(source, footnoteItem), footnoteItem)
  assert.strictEqual(index.getItemForAnchor(backlink), footnoteItem)
  assert.strictEqual(index.getHideTargets().includes(footnoteList), true)
}

function testReciprocalLinkContentMayLiveInsideBacklinkAnchor() {
  const body = new FakeElement('body')
  const source = anchor('chapter.html#piano-note', '入口', {
    id: 'piano-ref',
  })
  const sourceParagraph = new FakeElement('p').append('正文注释入口', source)
  const noteLink = anchor('chapter.html#piano-ref', '回到正文。整条尾注正文都在这个链接里。', { id: 'piano-note' })
  const noteItem = new FakeElement('p').append(noteLink)
  body.append(sourceParagraph, noteItem)
  const contents = createContents(body)

  const index = getNoteIndex(contents.document)

  assert.strictEqual(findReciprocalNoteItem(source, noteLink), noteItem)
  assert.strictEqual(index.getItemForAnchor(noteLink), noteItem)
  assert.strictEqual(index.getHideTargets().includes(noteItem), true)
}

function testExplicitFootnoteReferenceAndOrdinaryLinkClassification() {
  const body = new FakeElement('body')
  const ordinaryRef = anchor('#ordinary-section', 'Section')
  const ordinarySection = new FakeElement('p', { attributes: { id: 'ordinary-section' } }).append('Ordinary text.')
  const explicitFootnoteRef = anchor('#authored-note', 'Note', { 'data-type': 'footnote' })
  const authoredNote = new FakeElement('p', { attributes: { id: 'authored-note' } }).append('Authored note content.')
  body.append(new FakeElement('p').append(explicitFootnoteRef, ordinaryRef), authoredNote, ordinarySection)
  const contents = createContents(body)

  assert.strictEqual(findReciprocalNoteItem(ordinaryRef, ordinarySection), undefined)
  assert.strictEqual(findReciprocalNoteItem(explicitFootnoteRef, authoredNote), authoredNote)
  assert.strictEqual(getNoteIndex(contents.document).getHideTargets().includes(ordinarySection), false)
  assert.strictEqual(getNoteIndex(contents.document).getHideTargets().includes(authoredNote), true)
}

// Each pair is chosen so the competing style would win under a different rule.
for (const [rule, primaryLengths, secondaryLengths] of [
  ['total length', [125, 125], [20, 20, 20, 20, 20]],
  ['paragraph count', [100, 100], [360]],
  ['weighted score', [10, 10], [60]],
] as const) {
  test(`paragraph ranking by ${rule}`, () => {
    const body = new FakeElement('body')
    for (const length of secondaryLengths) body.append(styledParagraph('', 'b'.repeat(length), { fontSize: '14px' }))
    for (const length of primaryLengths) body.append(styledParagraph('', 'a'.repeat(length), { fontSize: '20px' }))
    assert.strictEqual(getBodyTypographyBaseline(createContents(body)).fontSize, 20)
  })
}

for (const run of [
  testBodyParagraphOwnsReadableInlineTypography,
  testEmptyParagraphWrappersLeaveFontSelectionToTheirSpans,
  testLongInlineTextKeepsParagraphBaseline,
  testBookNotesShareRelativeTypographyWithoutParagraphLayout,
  testSameBaseStyleParagraphsAreCountedAsBodyText,
  testBodyTextIgnoresClassNameWhenComputedStyleMatches,
  testBodyTextIgnoresBlockMarginsWhenComputedStyleMatches,
  testBodyTextIncludesSameFontStyleVariants,
  testBodyTextIncludesLeadingDifferentFontCandidates,
  testBodyTextFontVariantsUseSecondaryFont,
  testIndentUsesFirstRankedProseInsteadOfMostCommonIndent,
  testReciprocalNoteContentIsMarkedStructurally,
  testSemanticNoteFallbackMarksNamedNoteContent,
  testLinkedNoteResolutionUsesHashTargetItem,
  testReciprocalNoteItemRequiresBacklinkToSourceAnchor,
  testRepeatedReferencesShareReciprocalNoteItem,
  testReciprocalNoteItemUsesBoundedTargetStructures,
  testSiblingReferenceIdDoesNotBelongToNestedLink,
  testNoteIndexMapsBacklinksOnlyInsideRecognizedNoteItems,
  testReciprocalLinksDoNotDependOnNoteMarkerText,
  testReciprocalLinkContentMayLiveInsideBacklinkAnchor,
  testExplicitFootnoteReferenceAndOrdinaryLinkClassification,
]) {
  test(run.name, run)
}
