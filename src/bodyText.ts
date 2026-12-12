import type { Contents } from '@flow/epub-engine'

import { getNoteIndex } from './noteIndex'
import { isNoteMarkerText } from './noteSemantics'
import { withBookAlignment } from './reader/defaultAlignment'

export const notePopoverClass = 'flow-note-popover'

export const bodyTextAttribute = 'data-flow-body-text'
export const bodyTextSelector = `[${bodyTextAttribute}="true"]`
const wrappedParagraphAttribute = 'data-flow-wrapped-paragraph'
export const bodyTextLayoutSelector = `${bodyTextSelector}, [${wrappedParagraphAttribute}="true"]`
const bodyTextIndentAttribute = 'data-flow-body-text-indent'
export const bodyTextIndentSelector = `[${bodyTextIndentAttribute}="true"]`
export const bodyTextPreserveFontAttribute = 'data-flow-body-text-preserve-font'
export const bodyTextFontSizeRatioAttribute = 'data-flow-body-text-font-size-ratio'
export const bodyTextFontFallbackAttribute = 'data-flow-body-text-font-fallback'
export const bodyTextInlineFollowFontAttribute = 'data-flow-body-text-inline-follow-font'
export const bodyTextInlineSecondaryFontAttribute = 'data-flow-body-text-inline-secondary-font'
export const bodyTextFontWeightOffsetAttribute = 'data-flow-body-text-font-weight-offset'
export const bodyTextFontSelector = `${bodyTextSelector}:not([${bodyTextPreserveFontAttribute}="true"])`
const listTextCandidateSelector = 'ol, ul, li'
export const bodyTextCandidateSelector = `p, div, section, span, ${listTextCandidateSelector}`
const explicitHeadingSelector = 'h1,h2,h3,h4,h5,h6'
const bodyTextDetectedAttribute = 'data-flow-body-text-detected'
export const noteContentAttribute = 'data-flow-note-content'
export const noteContentSelector = `[${noteContentAttribute}="true"]`
const noteContentDetectedAttribute = 'data-flow-note-content-detected'
const originalTextIndents = new WeakMap<Document, number>()

export function createHiddenNoteContentSelector(excludedClass: string) {
  return [`body > ${noteContentSelector}`, `body > :not(.${excludedClass}) ${noteContentSelector}`].join(',\n')
}

interface BodyTextDetection {
  bodyMarkers: BodyTextMarker[]
  baseline: { fontFamily: string; fontSize?: number; fontWeight?: number }
  textIndent?: number
}

export interface BodyTextDetectionCacheEntry extends BodyTextDetection {
  candidateCount: number
}

export type BodyTextDetectionCache = Map<string, BodyTextDetectionCacheEntry>

export interface BodyTextMarker {
  index: number
  paragraphFontSizeRatio?: number
  textInChildren?: boolean
  indent: boolean
  preserveFont: boolean
  fontFallback: BodyTextFontFallback
  fontSizeRatio?: number
  fontWeightOffset?: number
}

export type BodyTextFontFallback = 'serif' | 'sans-serif' | 'monospace'

export interface BodyTypographyBaseline {
  fontSize?: number
  fontWeight?: number
  lineHeight?: number
}

export function getBodyTypographyBaseline(contents: Contents | undefined): BodyTypographyBaseline {
  if (!contents) return {}

  const candidates = getBodyTextCandidates(contents.document)
  const { winner } = withBookAlignment(contents.document, () => rankBodyText(contents, candidates))
  const body = contents.document.body
  if (!winner && !body) return {}
  const style = winner?.rootStyle ?? contents.window.getComputedStyle(body)
  const fontSize = parseCssPixel(style.fontSize)
  return {
    fontSize,
    fontWeight: parseCssFontWeight(style.fontWeight),
    lineHeight: parseCssLineHeight(style.lineHeight, fontSize),
  }
}

export function getBodyTextIndentBaseline(contents: Contents | undefined, bodyTextCache?: BodyTextDetectionCache) {
  if (!contents) return undefined
  ensureBodyTextMarkers(contents, bodyTextCache)
  return originalTextIndents.get(contents.document)
}

export function ensureBodyTextMarkers(contents: Contents, bodyTextCache?: BodyTextDetectionCache) {
  const document = contents.document
  const body = document?.body
  if (!document || !body) return

  ensureNoteContentMarkers(document)
  if (body.getAttribute(bodyTextDetectedAttribute) === 'true') return
  const candidates = getBodyTextCandidates(document)
  const cacheKey = getBodyTextCacheKey(contents)
  const cached = cacheKey ? bodyTextCache?.get(cacheKey) : undefined

  clearBodyTextMarkers(candidates)

  const detection =
    cached?.candidateCount === candidates.length
      ? cached
      : withBookAlignment(document, () => classifyBodyText(contents, candidates))
  const opening = chapterOpening(contents, detection.baseline)
  applyBodyTextMarkers(contents, candidates, detection, opening)
  body.setAttribute(bodyTextDetectedAttribute, 'true')
  if (detection.textIndent !== undefined) originalTextIndents.set(document, detection.textIndent)
  if (detection !== cached && cacheKey && detection.bodyMarkers.length) {
    bodyTextCache?.set(cacheKey, { candidateCount: candidates.length, ...detection })
  }
}

export function getBodyTextCandidates(document: Document) {
  return [...document.querySelectorAll<HTMLElement>(bodyTextCandidateSelector)]
}

export function detectBodyTextIndexes(contents: Contents, candidates: HTMLElement[]) {
  return withBookAlignment(contents.document, () => rankBodyText(contents, candidates)).bodyTextCandidates.map(
    (candidate) => candidate.index,
  )
}

function rankBodyText(contents: Contents, candidates: HTMLElement[]) {
  const window = contents.window
  const bodyTextCandidates: BodyTextCandidate[] = []
  let wrapped: Map<HTMLElement, WrappedParagraph> | undefined
  for (const [index, el] of candidates.entries()) {
    if (!el.childNodes.length) continue
    if (isFactuallyExcludedElement(el, true, window)) continue
    if (el.closest(protectedInlineSelector)) continue
    const rootStyle = window.getComputedStyle(el)
    if (isInvisible(rootStyle)) continue
    const paragraph = el.localName === 'span' && el.parentElement ? wrapped?.get(el.parentElement) : undefined
    const groups = getReadableStyleGroups(contents, el, rootStyle, paragraph)
    if (!groups.length) {
      // Parents precede their spans. Only paragraphs without readable text
      // of their own can take their typography from those spans.
      if (el.localName === 'p' && el.childElementCount !== 0) {
        wrapped ??= new Map()
        wrapped.set(el, { element: el, style: rootStyle, spans: [] })
      }
      continue
    }
    const candidate: BodyTextCandidate = { index, rootStyle, groups }
    bodyTextCandidates.push(candidate)
    if (paragraph) {
      paragraph.spans.push(candidate)
      if (groups.every((group) => group.inline)) candidate.textInChildren = true
    } else if (groups.some((group) => !group.inline)) {
      candidate.indentLayout = getIndentLayout(el, rootStyle)
    }
  }
  wrapped?.forEach(groupWrappedParagraph)

  let winner: BodyTextCluster | undefined
  let indentBaseline: IndentLayout | undefined
  for (const cluster of rankParagraphStyles(bodyTextCandidates)) {
    winner ??= cluster
    if (cluster.firstIndentLayout) {
      indentBaseline = cluster.firstIndentLayout
      break
    }
  }
  return { bodyTextCandidates, winner, indentBaseline }
}

function classifyBodyText(contents: Contents, candidates: HTMLElement[]): BodyTextDetection {
  const { bodyTextCandidates, winner, indentBaseline } = rankBodyText(contents, candidates)
  const style = winner?.rootStyle ?? contents.window.getComputedStyle(contents.document.body)
  const baselineFontSize = parseCssPixel(style.fontSize)
  const baselineFontWeight = parseCssFontWeight(style.fontWeight)
  const baselineFamily = createBodyTextFontSignature(style)
  const bodyMarkers = bodyTextCandidates.map(({ index, rootStyle, paragraphStyle, indentLayout, textInChildren }) => {
    const families = normalizedFontFamilies(rootStyle.fontFamily)
    const marker: BodyTextMarker = {
      index,
      fontFallback: getBodyTextFontFallback(families),
      indent: matchesBodyIndent(indentLayout, indentBaseline),
      preserveFont: families.join(fontFamilySeparator) !== baselineFamily,
      ...getRelativeTypography(rootStyle, baselineFontSize, baselineFontWeight),
    }
    if (textInChildren) marker.textInChildren = true
    if (paragraphStyle) {
      const ratio =
        paragraphStyle === rootStyle ? marker.fontSizeRatio : getFontSizeRatio(paragraphStyle, baselineFontSize)
      marker.paragraphFontSizeRatio = ratio ?? 1
    }
    return marker
  })
  return {
    bodyMarkers,
    baseline: {
      fontFamily: baselineFamily,
      fontSize: baselineFontSize,
      fontWeight: baselineFontWeight,
    },
    textIndent: indentBaseline?.indent?.inEm,
  }
}

function getBodyTextCacheKey(contents: Contents) {
  const sectionIndex = (contents as any).sectionIndex
  return sectionIndex === undefined || sectionIndex === null ? undefined : String(sectionIndex)
}

function clearBodyTextMarkers(candidates: HTMLElement[]) {
  candidates.forEach((el) => {
    el.removeAttribute(bodyTextAttribute)
    el.removeAttribute(wrappedParagraphAttribute)
    el.removeAttribute(bodyTextIndentAttribute)
    el.removeAttribute(bodyTextPreserveFontAttribute)
    el.removeAttribute(bodyTextFontSizeRatioAttribute)
    el.removeAttribute(bodyTextFontFallbackAttribute)
    el.removeAttribute(bodyTextFontWeightOffsetAttribute)
    if (el.childElementCount === 0) return
    walkBodyTextInlineElements(el, undefined, (inline) => {
      inline.removeAttribute(bodyTextFontSizeRatioAttribute)
      inline.removeAttribute(bodyTextFontFallbackAttribute)
      inline.removeAttribute(bodyTextInlineFollowFontAttribute)
      inline.removeAttribute(bodyTextInlineSecondaryFontAttribute)
      inline.removeAttribute(bodyTextFontWeightOffsetAttribute)
      return undefined
    })
  })
}

function applyBodyTextMarkers(
  contents: Contents,
  candidates: HTMLElement[],
  detection: BodyTextDetection,
  opening: HTMLElement[],
) {
  const { baseline, bodyMarkers } = detection
  bodyMarkers.forEach((marker) => {
    const candidate = candidates[marker.index]
    if (!candidate || opening.some((block) => block.contains(candidate))) return
    candidate.setAttribute(bodyTextAttribute, 'true')
    const { paragraphFontSizeRatio } = marker
    const paragraph = paragraphFontSizeRatio !== undefined ? candidate.parentElement : null
    if (paragraph) {
      paragraph.setAttribute(wrappedParagraphAttribute, 'true')
      applyRelativeTypographyMarkers(paragraph, { fontSizeRatio: paragraphFontSizeRatio })
    }
    if (marker.indent) (paragraph ?? candidate).setAttribute(bodyTextIndentAttribute, 'true')
    candidate.setAttribute(bodyTextFontFallbackAttribute, marker.fontFallback)
    if (marker.preserveFont) {
      candidate.setAttribute(bodyTextPreserveFontAttribute, 'true')
    }
    applyRelativeTypographyMarkers(candidate, marker)
    applyBodyTextInlineTypographyMarkers(contents, candidate, marker, opening, baseline.fontFamily)
  })
  for (const block of opening) {
    if (!block.matches(explicitHeadingSelector)) applyHeadingTypography(contents, block, baseline)
  }
  for (const heading of contents.document.querySelectorAll<HTMLElement>(explicitHeadingSelector)) {
    if (!heading.parentElement || isFactuallyExcludedElement(heading.parentElement)) continue
    applyHeadingTypography(contents, heading, baseline)
  }
  applyNoteTypographyMarkers(contents, baseline.fontFamily, baseline.fontSize, baseline.fontWeight)
}

function applyHeadingTypography(contents: Contents, root: HTMLElement, baseline: BodyTextDetection['baseline']) {
  const primary = baseline.fontFamily.split(fontFamilySeparator, 1)[0]
  function visit(el: HTMLElement) {
    const style = contents.window.getComputedStyle(el)
    if (isInvisible(style)) return
    applyRelativeTypographyMarkers(el, getRelativeTypography(style, baseline.fontSize, baseline.fontWeight))
    const families = normalizedFontFamilies(style.fontFamily)
    if (families[0] === primary) {
      el.setAttribute(bodyTextInlineFollowFontAttribute, 'true')
      el.setAttribute(bodyTextFontFallbackAttribute, getBodyTextFontFallback(families))
    }
    for (const child of el.childNodes) {
      if (!isHTMLElement(child)) continue
      const tag = child.tagName.toLowerCase()
      if (!inlineTypographyExcludedTags.has(tag) && !noteTypographyExcludedTags.has(tag)) visit(child)
    }
  }
  visit(root)
}

function getFontSizeRatio(style: { fontSize: string }, baselineFontSize: number | undefined) {
  const fontSize = parseCssPixel(style.fontSize)
  return baselineFontSize && fontSize !== undefined ? fontSize / baselineFontSize : undefined
}

function getRelativeTypography(
  style: { fontSize: string; fontWeight: string },
  baselineFontSize: number | undefined,
  baselineFontWeight: number | undefined,
) {
  const fontWeight = parseCssFontWeight(style.fontWeight)
  return {
    fontSizeRatio: getFontSizeRatio(style, baselineFontSize),
    fontWeightOffset:
      baselineFontWeight !== undefined && fontWeight !== undefined ? fontWeight - baselineFontWeight : undefined,
  }
}

function applyRelativeTypographyMarkers(
  el: HTMLElement,
  typography: Pick<BodyTextMarker, 'fontSizeRatio' | 'fontWeightOffset'>,
) {
  if (typography.fontSizeRatio !== undefined) {
    el.setAttribute(bodyTextFontSizeRatioAttribute, formatTypographyRatio(typography.fontSizeRatio))
  }
  if (typography.fontWeightOffset !== undefined) {
    el.setAttribute(bodyTextFontWeightOffsetAttribute, String(typography.fontWeightOffset))
  }
}

function applyBodyTextInlineTypographyMarkers(
  contents: Contents,
  candidate: HTMLElement,
  marker: BodyTextMarker,
  opening: HTMLElement[],
  primaryFont: string,
) {
  if (candidate.childElementCount === 0) return
  const parentStyle = contents.window.getComputedStyle(candidate)
  const parentFontSize = parseCssPixel(parentStyle.fontSize)
  const parentFontWeight = parseCssFontWeight(parentStyle.fontWeight)
  // Cached paragraph ratios reconstruct the same section baseline in a fresh
  // iframe. Read authored styles before custom CSS; never compound adjustments.
  const baselineFontSize =
    parentFontSize !== undefined && marker.fontSizeRatio ? parentFontSize / marker.fontSizeRatio : undefined
  const baselineFontWeight =
    parentFontWeight !== undefined && marker.fontWeightOffset !== undefined
      ? parentFontWeight - marker.fontWeightOffset
      : undefined

  walkBodyTextInlineElements(
    candidate,
    marker.preserveFont && !marker.textInChildren ? undefined : primaryFont,
    (inline, primary) => {
      const style = contents.window.getComputedStyle(inline)
      applyRelativeTypographyMarkers(inline, getRelativeTypography(style, baselineFontSize, baselineFontWeight))
      return applyInlineFont(inline, style, primary)
    },
    opening,
  )
}

function applyInlineFont(el: HTMLElement, style: CSSStyleDeclaration, primary: string | undefined) {
  const families = normalizedFontFamilies(style.fontFamily)
  const matches = primary !== undefined && families.join(fontFamilySeparator) === primary
  el.setAttribute(bodyTextFontFallbackAttribute, getBodyTextFontFallback(families))
  el.setAttribute(matches ? bodyTextInlineFollowFontAttribute : bodyTextInlineSecondaryFontAttribute, 'true')
  // Once an inline switches to a secondary font, its whole subtree stays secondary.
  return matches ? primary : undefined
}

function walkBodyTextInlineElements<T>(
  root: HTMLElement,
  context: T,
  visit: (el: HTMLElement, context: T) => T,
  skip?: HTMLElement[],
) {
  const walk = (node: Node, parentContext: T) => {
    if (!isHTMLElement(node)) return
    if (skip?.includes(node) || node.matches(bodyTextCandidateSelector) || isInlineTypographyExcludedElement(node))
      return

    const childContext = hasNonWhitespaceText(node.textContent) ? visit(node, parentContext) : parentContext
    node.childNodes.forEach((child) => walk(child, childContext))
  }

  root.childNodes.forEach((child) => walk(child, context))
}

function isInlineTypographyExcludedElement(el: HTMLElement) {
  return isFactuallyExcludedElement(el) || inlineTypographyExcludedTags.has(el.tagName.toLowerCase())
}

// A computed family name can contain commas. Use a separator that cannot occur in a CSS string.
const fontFamilySeparator = '\0'

function normalizedFontFamilies(value: string) {
  const families = value.match(/(?:[^,'"\\]|\\.|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')+/g) ?? ['']
  return families.map((family) =>
    family
      .trim()
      .replace(/^['"]|['"]$/g, '')
      .toLowerCase(),
  )
}

function getBodyTextFontFallback(families: string[]): BodyTextFontFallback {
  for (let index = families.length - 1; index >= 0; index--) {
    const family = families[index]
    if (family === 'sans-serif' || family === 'ui-sans-serif' || family === 'system-ui') return 'sans-serif'
    if (family === 'serif' || family === 'ui-serif' || family === 'fangsong') return 'serif'
    if (family === 'monospace' || family === 'ui-monospace') return 'monospace'
  }
  return 'sans-serif'
}

function formatTypographyRatio(value: number) {
  return String(Math.round(value * 10000) / 10000)
}

const protectedTextSelector = 'pre,code,table,thead,tbody,tfoot,tr,td,th,caption,figure,figcaption,nav,script,style'
const protectedTypographySelector = `${explicitHeadingSelector},${protectedTextSelector}`
const noteTypographyExcludedTags = new Set(`${protectedTypographySelector},aside,ol,ul`.split(','))
const protectedInlineSelector = 'br,img,svg,math,ruby,rt,rp,sup,sub'
const inlineTypographyExcludedTags = new Set(protectedInlineSelector.split(','))

function applyNoteTypographyMarkers(
  contents: Contents,
  primaryFontFamily: string,
  baselineFontSize: number | undefined,
  baselineFontWeight: number | undefined,
) {
  const protectedSubtrees = new Map<HTMLElement, boolean>()
  for (const root of getNoteIndex(contents.document).getTextTargets()) {
    if (root.closest(protectedTypographySelector)) continue
    const walk = (el: HTMLElement): boolean => {
      const cached = protectedSubtrees.get(el)
      if (cached !== undefined) return cached
      if (el !== root && noteTypographyExcludedTags.has(el.tagName.toLowerCase())) {
        protectedSubtrees.set(el, true)
        return true
      }
      if (inlineTypographyExcludedTags.has(el.tagName.toLowerCase())) return false
      const style = contents.window.getComputedStyle(el)
      if (isInvisible(style)) return false
      let hasProtectedContent = false
      let hasOwnText = false
      for (const child of el.childNodes) {
        if (isHTMLElement(child)) hasProtectedContent = walk(child) || hasProtectedContent
        else if (child.nodeType === 3 && hasNonWhitespaceText(child.textContent)) hasOwnText = true
      }
      // A mixed container must not pass forced typography into protected structures.
      // Its ordinary child paragraphs remain eligible; paragraph layout stays authored.
      if (hasOwnText && !hasProtectedContent) {
        applyRelativeTypographyMarkers(el, getRelativeTypography(style, baselineFontSize, baselineFontWeight))
        applyInlineFont(el, style, primaryFontFamily)
      }
      protectedSubtrees.set(el, hasProtectedContent)
      return hasProtectedContent
    }
    walk(root)
  }
}

export function ensureNoteContentMarkers(document: Document) {
  if (document.body.getAttribute(noteContentDetectedAttribute) === 'true') return
  document
    .querySelectorAll<HTMLElement>(`[${noteContentAttribute}]`)
    .forEach((el) => el.removeAttribute(noteContentAttribute))

  for (const el of getNoteIndex(document).getHideTargets()) {
    el.setAttribute(noteContentAttribute, 'true')
  }
  document.body.setAttribute(noteContentDetectedAttribute, 'true')
}

interface BodyTextCandidate {
  rootStyle: CSSStyleDeclaration
  paragraphStyle?: CSSStyleDeclaration
  textInChildren?: boolean
  index: number
  indentLayout?: IndentLayout
  groups: ReadableStyleGroup[]
}

interface WrappedParagraph {
  element: HTMLElement
  style: CSSStyleDeclaration
  spans: BodyTextCandidate[]
}

interface BodyTextCluster {
  rootStyle: CSSStyleDeclaration
  firstIndentLayout?: IndentLayout
  count: number
  totalText: number
  score: number
}

// Visit each element that owns visible text once, in reading order. Returning
// false stops the scan, including when the opening already exceeded its limit.
function visitOpeningText(el: HTMLElement, window: Window, visit: (el: HTMLElement) => boolean): boolean {
  if (
    el.hidden ||
    el.matches('img,picture,svg,script,style,noscript,template') ||
    isInvisible(window.getComputedStyle(el))
  )
    return true
  let visited = false
  for (const node of el.childNodes) {
    if (isHTMLElement(node)) {
      if (!visitOpeningText(node, window, visit)) return false
    } else if (!visited && isReadableTextNode(node)) {
      if (!visit(el)) return false
      visited = true
    }
  }
  return true
}

// The third visible unit tells whether the first two share an opening wrapper.
function openingBlocks(contents: Contents) {
  const { document, window } = contents
  const blocks: HTMLElement[] = []
  visitOpeningText(document.body, window, (el) => blocks.push(el) < 3)
  const [first, second, third] = blocks
  if (!first || first === document.body) return []
  if (second) {
    if (first.contains(second)) return [first]
    if (second.contains(first)) return second === document.body ? [] : [second]
    const range = document.createRange()
    range.setStart(first, 0)
    range.setEnd(second, second.childNodes.length)
    const group = range.commonAncestorContainer
    if (group !== document.body && (!third || !group.contains(third))) return [first, second]
  }
  return [first]
}

function titleLength(text: string, candidate = false) {
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u.test(text)) {
    return Array.from(candidate ? text.replace(/[\s\p{P}]/gu, '') : text).length
  }
  if (typeof Intl.Segmenter !== 'function') return text.match(/[\p{L}\p{N}]+/gu)?.length ?? 0
  let count = 0
  for (const word of new Intl.Segmenter('en', { granularity: 'word' }).segment(text)) {
    if (word.isWordLike) count++
  }
  return count
}

function chapterOpening(contents: Contents, baseline: BodyTextDetection['baseline']) {
  const { document, window } = contents
  const blocks = openingBlocks(contents)
  if (!blocks.length) return []
  const title = document.head?.querySelector('title')?.textContent?.trim()
  const limit = title ? titleLength(title) : 20
  const family = baseline.fontFamily.split(fontFamilySeparator, 1)[0]
  let distinctFont = false
  function withinLimit(el: HTMLElement) {
    if (el.closest(listTextCandidateSelector) || isFactuallyExcludedElement(el, false)) return false
    const ownText = Array.from(el.childNodes)
      .filter(isReadableTextNode)
      .map((node) => node.textContent)
      .join('')
    if (titleLength(ownText, true) > limit) return false
    const style = window.getComputedStyle(el)
    distinctFont ||=
      parseCssPixel(style.fontSize) !== baseline.fontSize ||
      parseCssFontWeight(style.fontWeight) !== baseline.fontWeight ||
      normalizedFontFamilies(style.fontFamily)[0] !== family
    return true
  }
  return blocks.every((el) => visitOpeningText(el, window, withinLimit)) && distinctFont ? blocks : []
}

interface IndentLayout {
  margins: readonly number[]
  indent?: { absolute: string; relative: string; inEm?: number }
}

function isFactuallyExcludedElement(el: HTMLElement, excludeHeadings = true, window?: Window) {
  if (excludeHeadings && el.closest(explicitHeadingSelector)) return true
  if (
    el.closest(
      [
        `.${notePopoverClass}`,
        noteContentSelector,
        'pre',
        'code',
        'table',
        'thead',
        'tbody',
        'tfoot',
        'tr',
        'td',
        'th',
        'caption',
        'figure',
        'figcaption',
        'nav',
        'aside',
      ].join(','),
    )
  ) {
    return true
  }

  let cur: HTMLElement | null = el

  while (cur) {
    // A child of display:none can still report its own display as block.
    // Reuse the existing ancestor walk when checking ranking candidates.
    if (window && cur !== el && window.getComputedStyle(cur).display === 'none') return true
    if (cur === cur.ownerDocument.body) break
    if (isNoteBacklinkContentElement(cur)) return true
    cur = cur.parentElement
  }

  return false
}

function isNoteBacklinkContentElement(el: HTMLElement) {
  if (!isElementWithTag(el, 'p') && !isElementWithTag(el, 'li')) return false

  const marker = findLeadingNoteMarkerAnchor(el)
  if (!marker) return false

  const [, hash = ''] = marker.getAttribute('href')?.split('#') ?? []
  return !!hash
}

function findLeadingNoteMarkerAnchor(el: HTMLElement) {
  const first = getFirstMeaningfulChild(el)
  if (!first || !isHTMLElement(first)) return

  return findLeadingNoteMarkerAnchorInElement(first)
}

function findLeadingNoteMarkerAnchorInElement(el: HTMLElement): HTMLAnchorElement | undefined {
  if (isElementWithTag(el, 'a')) {
    return isNoteMarkerAnchor(el) ? (el as HTMLAnchorElement) : undefined
  }

  if (isElementWithTag(el, 'sup') || isElementWithTag(el, 'sub')) return
  if (!isElementWithTag(el, 'span')) return

  const first = getFirstMeaningfulChild(el)
  if (!first || !isHTMLElement(first)) return

  return findLeadingNoteMarkerAnchorInElement(first)
}

function isNoteMarkerAnchor(el: HTMLElement) {
  const href = el.getAttribute('href')?.trim()
  if (!href || href.startsWith('mailto:') || href.includes('://')) return false

  return isNoteMarkerText(el.textContent)
}

function getFirstMeaningfulChild(el: HTMLElement) {
  for (const node of el.childNodes) {
    if (isHTMLElement(node) || hasNonWhitespaceText(node.textContent)) return node
  }
}

function isHTMLElement(node: Node): node is HTMLElement {
  return node.nodeType === 1 && typeof (node as HTMLElement).tagName === 'string'
}

function createBodyTextSignature(el: HTMLElement, style: CSSStyleDeclaration, layout = style) {
  return [
    el.tagName.toLowerCase(),
    style.fontFamily,
    style.fontSize,
    style.fontWeight,
    style.fontStyle,
    style.lineHeight,
    style.color,
    style.backgroundColor,
    layout.textAlign,
    layout.textIndent,
    layout.marginLeft,
    layout.marginRight,
  ].join('|')
}

function createBodyTextFontSignature(style: CSSStyleDeclaration) {
  return normalizedFontFamilies(style.fontFamily).join(fontFamilySeparator)
}

const nonProseIndentSelector = [
  'header',
  'footer',
  'hgroup',
  'center',
  'blockquote',
  'address',
  '[role~="heading"]',
  '[role~="doc-subtitle"]',
  '[role~="doc-epigraph"]',
  '[role~="doc-credit"]',
  '[role~="doc-dedication"]',
  ...['title', 'subtitle', 'bridgehead', 'epigraph', 'credit', 'dedication', 'titlepage'].flatMap((type) => [
    `[epub\\:type~="${type}"]`,
    `[*|type~="${type}"]`,
  ]),
].join(',')

function getIndentLayout(el: HTMLElement, style: CSSStyleDeclaration): IndentLayout | undefined {
  if (
    style.textAlign.endsWith('center') ||
    el.closest(nonProseIndentSelector) ||
    el.querySelector(nonProseIndentSelector)
  ) {
    return
  }

  const margins = [style.marginInlineStart, style.marginInlineEnd].map((value) => parseCssPixel(value) ?? 0)
  // Preserve specialized indents, including hanging indents and each-line values.
  const indent = /^(\d+(?:\.\d+)?)(px|%)$/.exec(style.textIndent)
  if (!indent) return { margins }

  const size = Number(indent[1])
  const unit = indent[2]
  const absolute = size === 0 ? '0' : `${size}${unit}`
  const fontSize = parseCssPixel(style.fontSize)
  const inlineSize = unit === '%' && style.inlineSize?.endsWith('px') ? parseCssPixel(style.inlineSize) : undefined
  const pixels = unit === 'px' ? size : inlineSize === undefined ? undefined : (size * inlineSize) / 100
  const inEm = size === 0 ? 0 : pixels !== undefined && fontSize ? pixels / fontSize : undefined
  const relative = size > 0 && unit === 'px' && inEm !== undefined ? `${inEm.toFixed(3)}em` : absolute
  return { margins, indent: { absolute, relative, inEm } }
}

function matchesBodyIndent(layout: IndentLayout | undefined, baseline: IndentLayout | undefined) {
  if (!layout?.indent || !baseline?.indent) return false
  return (
    !hasDistinctInlineMargins(layout, baseline) &&
    (layout.indent.absolute === baseline.indent.absolute || layout.indent.relative === baseline.indent.relative)
  )
}

function hasDistinctInlineMargins(layout: IndentLayout, baseline: IndentLayout) {
  return layout.margins.some((margin, index) => {
    const bodyMargin = baseline.margins[index] ?? 0
    return margin - bodyMargin >= 16 && margin >= bodyMargin * 2
  })
}

interface ReadableStyleGroup {
  style: CSSStyleDeclaration
  signature: string
  textLength: number
  inline: boolean
}

function getReadableStyleGroups(
  contents: Contents,
  root: HTMLElement,
  rootStyle: CSSStyleDeclaration,
  paragraph?: WrappedParagraph,
) {
  const inlineSpan = !paragraph && root.localName === 'span' && rootStyle.display !== 'block'
  const signatureOf = (style: CSSStyleDeclaration) =>
    createBodyTextSignature(paragraph?.element ?? root, style, paragraph?.style)
  if (root.childElementCount === 0) {
    const textLength = (root.textContent ?? '').replace(/\s+/g, '').length
    return textLength ? [{ style: rootStyle, signature: signatureOf(rootStyle), textLength, inline: inlineSpan }] : []
  }

  let groups: Map<string, ReadableStyleGroup> | undefined
  let rootFont: string | undefined
  function matchesRoot(style: CSSStyleDeclaration) {
    if (style === rootStyle) return true
    if (style.fontSize !== rootStyle.fontSize || style.fontWeight !== rootStyle.fontWeight) return false
    if (style.fontFamily === rootStyle.fontFamily) return true
    rootFont ??= createBodyTextFontSignature(rootStyle)
    return createBodyTextFontSignature(style) === rootFont
  }

  const walk = (el: HTMLElement) => {
    if (el !== root && (el.matches(bodyTextCandidateSelector) || isInlineTypographyExcludedElement(el))) {
      return
    }
    const style = el === root ? rootStyle : contents.window.getComputedStyle(el)
    if (isInvisible(style)) return
    let ownLength = 0
    for (const child of el.childNodes) {
      if (child.nodeType === 3 || child.nodeType === 4)
        ownLength += (child.textContent ?? '').replace(/\s+/g, '').length
      else if (isHTMLElement(child)) walk(child)
    }
    if (!ownLength) return
    const sameTypography = matchesRoot(style)
    const groupStyle = sameTypography ? rootStyle : style
    const signature = signatureOf(groupStyle)
    groups ??= new Map()
    const group = groups.get(signature) ?? { style: groupStyle, signature, textLength: 0, inline: !sameTypography }
    group.textLength += ownLength
    groups.set(signature, group)
  }
  walk(root)
  if (!groups) return []
  const result = [...groups.values()]
  if (paragraph) {
    // Prefer the span's own text over local emphasis. A text-free span
    // wrapping e.g. a single bold run takes its typography from that run.
    const own = result.find((group) => !group.inline)
    return own ? [own] : result
  }
  if (inlineSpan) {
    for (const group of result) group.inline = true
    return result
  }
  const [only] = result
  if (only?.inline && result.length === 1) {
    // A uniform non-candidate inline wrapper represents its paragraph's text.
    return [
      {
        style: rootStyle,
        signature: createBodyTextSignature(root, rootStyle),
        textLength: only.textLength,
        inline: false,
      },
    ]
  }
  return result
}

function groupWrappedParagraph({ element, style, spans }: WrappedParagraph) {
  const first = spans[0]
  if (!first) return
  const span = spans.length === 1 && first.groups.length === 1 ? first : mergeParagraphRuns(spans)
  if (!span) return
  const group = span.groups[0]!
  group.inline = false
  span.paragraphStyle = group.style
  // A centered block inherits text-indent from the paragraph even when its own alignment differs.
  if (spans.some(({ rootStyle }) => rootStyle.display === 'block' && rootStyle.textAlign.endsWith('center'))) return
  span.indentLayout = getIndentLayout(element, style)
}

// Keep a marker on every span. Only the longest run of the dominant family
// represents the paragraph in the chapter ranking.
function mergeParagraphRuns(spans: BodyTextCandidate[]) {
  type Family = { span: BodyTextCandidate; group: ReadableStyleGroup; length: number }
  const families = new Map<string, Family>()
  for (const span of spans) {
    for (const group of span.groups) {
      const family = createBodyTextFontSignature(group.style)
      const entry = families.get(family)
      if (!entry) {
        families.set(family, { span, group, length: group.textLength })
      } else {
        entry.length += group.textLength
        if (group.textLength > entry.group.textLength) {
          entry.span = span
          entry.group = group
        }
      }
    }
    span.groups.length = 0
  }
  let winner: Family | undefined
  for (const entry of families.values()) {
    if (!winner || entry.length > winner.length) winner = entry
  }
  if (!winner) return
  winner.group.textLength = winner.length
  winner.span.groups.push(winner.group)
  return winner.span
}

function* rankParagraphStyles(candidates: BodyTextCandidate[]) {
  const paragraphs = new Map<string, BodyTextCluster>()
  const inline = new Map<string, BodyTextCluster>()
  for (const candidate of candidates) {
    for (const group of candidate.groups) {
      const clusters = group.inline ? inline : paragraphs
      const cluster = clusters.get(group.signature) ?? { rootStyle: group.style, count: 0, totalText: 0, score: 0 }
      const indent = candidate.indentLayout
      if (
        !group.inline &&
        indent &&
        (!cluster.firstIndentLayout || hasDistinctInlineMargins(cluster.firstIndentLayout, indent))
      ) {
        cluster.firstIndentLayout = indent
      }
      cluster.count++
      cluster.totalText += group.textLength
      cluster.score = cluster.totalText + cluster.count * 80
      clusters.set(group.signature, cluster)
    }
  }
  const ranked = rankBodyTextClusters([...paragraphs.values()])
  const first = ranked.next()
  if (first.done) return
  yield first.value
  yield* rankBodyTextClusters([...ranked, ...inline.values()])
}

function* rankBodyTextClusters(clusters: BodyTextCluster[]) {
  if (clusters.length < 2) {
    yield* clusters
    return
  }

  let preferred: BodyTextCluster | undefined
  const byTotalText = [...clusters].sort((a, b) => b.totalText - a.totalText)
  const totalTextWinner = byTotalText[0]!
  const totalTextRunnerUp = byTotalText[1]!
  if (
    totalTextWinner.totalText > 0 &&
    totalTextWinner.totalText >= totalTextRunnerUp.totalText * 2 &&
    totalTextWinner.count >= 2
  ) {
    preferred = totalTextWinner
  } else {
    const byCount = [...clusters].sort((a, b) => b.count - a.count)
    const countWinner = byCount[0]!
    const countRunnerUp = byCount[1]!
    if (countWinner.count >= countRunnerUp.count * 2 && countWinner.totalText >= 200) preferred = countWinner
  }

  if (preferred) yield preferred
  const byScore = [...clusters].sort((a, b) => b.score - a.score)
  for (const cluster of byScore) {
    if (cluster !== preferred) yield cluster
  }
}

function isElementWithTag(node: Node, tagName: string) {
  return node.nodeType === 1 && (node as Element).tagName?.toLowerCase() === tagName
}

function isInvisible(style: CSSStyleDeclaration) {
  return style.display === 'none' || style.visibility === 'hidden'
}

function isReadableTextNode(node: Node) {
  return (node.nodeType === 3 || node.nodeType === 4) && hasNonWhitespaceText(node.textContent)
}

function hasNonWhitespaceText(value: string | null | undefined) {
  return /\S/.test(value ?? '')
}

function parseCssPixel(value: string) {
  const number = parseFloat(value)
  return Number.isFinite(number) ? number : undefined
}

function parseCssFontWeight(value: string) {
  if (value === 'normal') return 400
  if (value === 'bold') return 700

  const number = parseFloat(value)
  if (!Number.isFinite(number)) return undefined

  return Math.min(1000, Math.max(1, number))
}

function parseCssLineHeight(value: string, fontSize?: number) {
  if (value === 'normal') return 1.2

  const lineHeight = parseCssPixel(value)
  if (!lineHeight || !fontSize) return undefined

  return Math.round((lineHeight / fontSize) * 10) / 10
}
