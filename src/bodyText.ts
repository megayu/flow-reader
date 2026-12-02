import type { Contents } from '@flow/epub-engine'

import { getNoteIndex } from './noteIndex'
import { isNoteMarkerText } from './noteSemantics'
import { withBookAlignment } from './reader/defaultAlignment'

export const notePopoverClass = 'flow-note-popover'

export const bodyTextAttribute = 'data-flow-body-text'
export const bodyTextSelector = `[${bodyTextAttribute}="true"]`
const bodyTextIndentAttribute = 'data-flow-body-text-indent'
export const bodyTextIndentSelector = `[${bodyTextIndentAttribute}="true"]`
export const bodyTextPreserveFontAttribute = 'data-flow-body-text-preserve-font'
export const bodyTextFontSizeRatioAttribute = 'data-flow-body-text-font-size-ratio'
export const bodyTextFontFallbackAttribute = 'data-flow-body-text-font-fallback'
export const bodyTextInlineFollowFontAttribute = 'data-flow-body-text-inline-follow-font'
export const bodyTextInlineSecondaryFontAttribute = 'data-flow-body-text-inline-secondary-font'
export const bodyTextFontWeightOffsetAttribute = 'data-flow-body-text-font-weight-offset'
export const bodyTextFontSelector = `${bodyTextSelector}:not([${bodyTextPreserveFontAttribute}="true"])`
export const bodyTextCandidateSelector = 'p, blockquote > p, div'
const bodyTextStructuralDescendantSelector = 'p, div, blockquote, table, figure, img, h1, h2, h3, h4, h5, h6, ol, ul'
const bodyTextDetectedAttribute = 'data-flow-body-text-detected'
export const noteTextAttribute = 'data-flow-note-text'
export const noteTextSelector = `[${noteTextAttribute}="true"]`
export const noteContentAttribute = 'data-flow-note-content'
export const noteContentSelector = `[${noteContentAttribute}="true"]`
const noteTextDetectedAttribute = 'data-flow-note-text-detected'
const originalTextIndents = new WeakMap<Document, number>()

export function createHiddenNoteContentSelector(excludedClass: string) {
  return [`body > ${noteContentSelector}`, `body > :not(.${excludedClass}) ${noteContentSelector}`].join(',\n')
}

interface BodyTextDetection {
  bodyMarkers: BodyTextMarker[]
  baseline?: { fontFamily: string; fontSize?: number; fontWeight?: number }
  textIndent?: number
}

export interface BodyTextDetectionCacheEntry extends BodyTextDetection {
  candidateCount: number
}

export type BodyTextDetectionCache = Map<string, BodyTextDetectionCacheEntry>

export interface BodyTextMarker {
  index: number
  indent: boolean
  heading: boolean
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
  const { bodyMarkers } = detectBodyText(contents, candidates)
  const marker = bodyMarkers.find((marker) => !marker.heading && !marker.preserveFont) ?? bodyMarkers[0]
  const el = (marker ? candidates[marker.index] : undefined) ?? contents.document.body
  if (!el) return {}

  const style = contents.window.getComputedStyle(el)
  const originalSize = parseCssPixel(style.fontSize)
  const originalWeight = parseCssFontWeight(style.fontWeight)
  const fontSize =
    originalSize !== undefined && marker?.fontSizeRatio ? originalSize / marker.fontSizeRatio : originalSize
  const fontWeight = originalWeight !== undefined ? originalWeight - (marker?.fontWeightOffset ?? 0) : undefined
  const lineHeight = parseCssLineHeight(style.lineHeight, originalSize)

  return {
    fontSize,
    fontWeight,
    lineHeight,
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

  const bodyTextDetected = body.getAttribute(bodyTextDetectedAttribute) === 'true'
  const noteTextDetected = body.getAttribute(noteTextDetectedAttribute) === 'true'
  if (bodyTextDetected && noteTextDetected) return

  if (!noteTextDetected) {
    applyNoteTextMarkers(document)
    body.setAttribute(noteTextDetectedAttribute, 'true')
  }

  if (!bodyTextDetected) {
    const candidates = getBodyTextCandidates(document)
    const cacheKey = getBodyTextCacheKey(contents)
    const cached = cacheKey ? bodyTextCache?.get(cacheKey) : undefined

    clearBodyTextMarkers(candidates)

    const detection =
      cached && cached.candidateCount === candidates.length && cached.bodyMarkers.length
        ? cached
        : detectBodyText(contents, candidates)
    applyBodyTextMarkers(contents, candidates, detection)
    body.setAttribute(bodyTextDetectedAttribute, 'true')
    if (detection.textIndent !== undefined) originalTextIndents.set(document, detection.textIndent)
    if (detection !== cached && cacheKey && detection.bodyMarkers.length) {
      bodyTextCache?.set(cacheKey, { candidateCount: candidates.length, ...detection })
    }
  }
}

export function getBodyTextCandidates(document: Document) {
  return [...document.querySelectorAll<HTMLElement>(bodyTextCandidateSelector)]
}

export function detectBodyTextIndexes(contents: Contents, candidates: HTMLElement[]) {
  return detectBodyText(contents, candidates).bodyMarkers.map((marker) => marker.index)
}

function detectBodyText(contents: Contents, candidates: HTMLElement[]): BodyTextDetection {
  return withBookAlignment(contents.document, () => classifyBodyText(contents, candidates))
}

function classifyBodyText(contents: Contents, candidates: HTMLElement[]): BodyTextDetection {
  const window = contents.window
  const bodyTextCandidates = candidates.flatMap((el, index) => {
    if (isFactuallyExcludedElement(el)) return []
    if (isStructuralDiv(el)) return []
    const rootStyle = window.getComputedStyle(el)
    if (isInvisible(rootStyle)) return []
    const readable = getReadableParagraphStyle(contents, el, rootStyle)
    if (!readable) return []
    const { style, textLength } = readable

    return [
      {
        fontFallback: getBodyTextFontFallback(style.fontFamily),
        fontSignature: createBodyTextFontSignature(style),
        index,
        fontSize: style.fontSize,
        fontWeight: style.fontWeight,
        rootStyle,
        indentLayout: getIndentLayout(el, rootStyle),
        textLength,
        signature: createBodyTextSignature(el, style),
      },
    ]
  })

  if (!bodyTextCandidates.length) return { bodyMarkers: [] }

  let winner: BodyTextCluster | undefined
  let indentBaseline: IndentLayout | undefined
  for (const cluster of rankBodyTextClusters(createBodyTextClusters(bodyTextCandidates))) {
    winner ??= cluster
    if (cluster.firstIndentLayout) {
      indentBaseline = cluster.firstIndentLayout
      break
    }
  }
  const baselineFontSize = parseCssPixel(winner?.fontSize ?? '')
  const baselineFontWeight = parseCssFontWeight(winner?.fontWeight ?? '')

  const bodyMarkers = bodyTextCandidates.map((candidate) => ({
    heading: !!winner && hasHeadingLayout(candidate, winner),
    fontFallback: candidate.fontFallback,
    index: candidate.index,
    indent: matchesBodyIndent(candidate.indentLayout, indentBaseline),
    preserveFont: !!winner && createBodyTextFontSignature(candidate.rootStyle) !== winner.fontSignature,
    ...getRelativeTypography(candidate.rootStyle, baselineFontSize, baselineFontWeight),
  }))
  return {
    bodyMarkers,
    baseline: winner && {
      fontFamily: winner.fontSignature,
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
    el.removeAttribute(bodyTextIndentAttribute)
    el.removeAttribute(bodyTextPreserveFontAttribute)
    el.removeAttribute(bodyTextFontSizeRatioAttribute)
    el.removeAttribute(bodyTextFontFallbackAttribute)
    el.removeAttribute(bodyTextFontWeightOffsetAttribute)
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

function applyBodyTextMarkers(contents: Contents, candidates: HTMLElement[], detection: BodyTextDetection) {
  const { baseline, bodyMarkers } = detection
  bodyMarkers.forEach((marker) => {
    const candidate = candidates[marker.index]
    if (!candidate) return

    if (marker.heading && baseline) {
      applyHeadingTypography(contents, candidate, baseline)
      return
    }
    candidate.setAttribute(bodyTextAttribute, 'true')
    if (marker.indent) candidate.setAttribute(bodyTextIndentAttribute, 'true')
    candidate.setAttribute(bodyTextFontFallbackAttribute, marker.fontFallback)
    if (marker.preserveFont) {
      candidate.setAttribute(bodyTextPreserveFontAttribute, 'true')
    }
    applyRelativeTypographyMarkers(candidate, marker)
    applyBodyTextInlineTypographyMarkers(contents, candidate, marker)
  })
  if (baseline) {
    for (const heading of contents.document.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')) {
      if (!heading.parentElement || isFactuallyExcludedElement(heading.parentElement)) continue
      applyHeadingTypography(contents, heading, baseline)
    }
    applyNoteTypographyMarkers(contents, baseline.fontFamily, baseline.fontSize, baseline.fontWeight)
  } else if (contents.document.body) {
    const style = contents.window.getComputedStyle(contents.document.body)
    applyNoteTypographyMarkers(
      contents,
      normalizeFontFamily(style.fontFamily),
      parseCssPixel(style.fontSize),
      parseCssFontWeight(style.fontWeight),
    )
  }
}

function applyHeadingTypography(
  contents: Contents,
  root: HTMLElement,
  baseline: NonNullable<BodyTextDetection['baseline']>,
) {
  const primary = baseline.fontFamily.split(fontFamilySeparator, 1)[0]
  function visit(el: HTMLElement) {
    const style = contents.window.getComputedStyle(el)
    if (isInvisible(style)) return
    applyRelativeTypographyMarkers(el, getRelativeTypography(style, baseline.fontSize, baseline.fontWeight))
    if (normalizedFontFamilies(style.fontFamily)[0] === primary) {
      el.setAttribute(bodyTextInlineFollowFontAttribute, 'true')
      el.setAttribute(bodyTextFontFallbackAttribute, getBodyTextFontFallback(style.fontFamily))
    }
    for (const child of el.childNodes) {
      if (!isHTMLElement(child)) continue
      const tag = child.tagName.toLowerCase()
      if (!inlineTypographyExcludedTags.has(tag) && !noteTypographyExcludedTags.has(tag)) visit(child)
    }
  }
  visit(root)
}

function getRelativeTypography(
  style: { fontSize: string; fontWeight: string },
  baselineFontSize: number | undefined,
  baselineFontWeight: number | undefined,
) {
  const fontSize = parseCssPixel(style.fontSize)
  const fontWeight = parseCssFontWeight(style.fontWeight)
  return {
    fontSizeRatio: baselineFontSize && fontSize !== undefined ? fontSize / baselineFontSize : undefined,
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

function applyBodyTextInlineTypographyMarkers(contents: Contents, candidate: HTMLElement, marker: BodyTextMarker) {
  const parentStyle = contents.window.getComputedStyle(candidate)
  const fontContext = {
    family: normalizeFontFamily(parentStyle.fontFamily),
    attribute: marker.preserveFont ? bodyTextInlineSecondaryFontAttribute : bodyTextInlineFollowFontAttribute,
  }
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

  walkBodyTextInlineElements(candidate, fontContext, (inline, parentContext) => {
    const style = contents.window.getComputedStyle(inline)
    applyRelativeTypographyMarkers(inline, getRelativeTypography(style, baselineFontSize, baselineFontWeight))
    const family = normalizeFontFamily(style.fontFamily)
    // A different authored font starts a secondary subtree. Descendants keep
    // that role even if they return to the paragraph's original font.
    const attribute = family === parentContext.family ? parentContext.attribute : bodyTextInlineSecondaryFontAttribute
    inline.setAttribute(bodyTextFontFallbackAttribute, getBodyTextFontFallback(style.fontFamily))
    inline.setAttribute(attribute, 'true')
    return { family, attribute }
  })
}

function walkBodyTextInlineElements<T>(root: HTMLElement, context: T, visit: (el: HTMLElement, context: T) => T) {
  const walk = (node: Node, parentContext: T) => {
    if (!isHTMLElement(node)) return
    if (isInlineTypographyExcludedElement(node)) return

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

function normalizeFontFamily(value: string) {
  return normalizedFontFamilies(value).join(fontFamilySeparator)
}

function getBodyTextFontFallback(value: string): BodyTextFontFallback {
  const families = normalizedFontFamilies(value)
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

const protectedTypographySelector =
  'h1,h2,h3,h4,h5,h6,pre,code,table,thead,tbody,tfoot,tr,td,th,caption,figure,figcaption,nav,script,style'
const noteTypographyExcludedTags = new Set(`${protectedTypographySelector},aside,ol,ul`.split(','))
const inlineTypographyExcludedTags = new Set(['br', 'img', 'svg', 'math', 'ruby', 'rt', 'rp', 'sup', 'sub'])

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
        el.setAttribute(bodyTextFontFallbackAttribute, getBodyTextFontFallback(style.fontFamily))
        const primary = normalizeFontFamily(style.fontFamily) === primaryFontFamily
        el.setAttribute(primary ? bodyTextInlineFollowFontAttribute : bodyTextInlineSecondaryFontAttribute, 'true')
      }
      protectedSubtrees.set(el, hasProtectedContent)
      return hasProtectedContent
    }
    walk(root)
  }
}

function applyNoteTextMarkers(document: Document) {
  document
    .querySelectorAll<HTMLElement>(`[${noteTextAttribute}]`)
    .forEach((el) => el.removeAttribute(noteTextAttribute))
  document
    .querySelectorAll<HTMLElement>(`[${noteContentAttribute}]`)
    .forEach((el) => el.removeAttribute(noteContentAttribute))

  const noteIndex = getNoteIndex(document)

  noteIndex.getHideTargets().forEach((el) => {
    el.setAttribute(noteContentAttribute, 'true')
  })
  noteIndex.getTextTargets().forEach((el) => {
    el.setAttribute(noteTextAttribute, 'true')
  })
}

interface BodyTextCandidate {
  rootStyle: CSSStyleDeclaration
  fontFallback: BodyTextFontFallback
  fontSignature: string
  index: number
  indentLayout?: IndentLayout
  fontSize: string
  fontWeight: string
  textLength: number
  signature: string
}

interface BodyTextCluster {
  rootStyle: CSSStyleDeclaration
  firstIndentLayout?: IndentLayout
  fontSignature: string
  count: number
  totalText: number
  fontSize: string
  fontWeight: string
  score: number
}

function logicalTextAlign(style: CSSStyleDeclaration) {
  const align = style.textAlign.replace(/^-(webkit|moz)-/, '')
  if (align === 'left') return style.direction === 'rtl' ? 'end' : 'start'
  if (align === 'right') return style.direction === 'rtl' ? 'start' : 'end'
  return align
}

function relativeTextIndent(style: CSSStyleDeclaration) {
  if (style.textIndent === '0%' || style.textIndent === '0px') return 0
  const size = parseCssPixel(style.fontSize)
  if (size && style.textIndent.endsWith('px')) return (Number.parseFloat(style.textIndent) / size).toFixed(3)
  return style.textIndent
}

function hasHeadingLayout(candidate: BodyTextCandidate, baseline: BodyTextCluster) {
  const style = candidate.rootStyle
  if (
    logicalTextAlign(style) === logicalTextAlign(baseline.rootStyle) &&
    relativeTextIndent(style) === relativeTextIndent(baseline.rootStyle)
  )
    return false
  const sizeChanged = candidate.fontSize !== baseline.fontSize
  const weightChanged = candidate.fontWeight !== baseline.fontWeight
  const fontChanged =
    candidate.fontSignature.split(fontFamilySeparator, 1)[0] !== baseline.fontSignature.split(fontFamilySeparator, 1)[0]
  return Number(sizeChanged) + Number(weightChanged) + Number(fontChanged) >= 2
}

interface IndentLayout {
  margins: readonly number[]
  indent?: { absolute: string; relative: string; inEm?: number }
}

function isFactuallyExcludedElement(el: HTMLElement) {
  if (
    el.closest(
      [
        `.${notePopoverClass}`,
        noteContentSelector,
        'h1',
        'h2',
        'h3',
        'h4',
        'h5',
        'h6',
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
        'ol',
        'ul',
      ].join(','),
    )
  ) {
    return true
  }

  return hasNoteBacklinkContentAncestor(el)
}

function hasNoteBacklinkContentAncestor(el: HTMLElement) {
  let cur: HTMLElement | null = el

  while (cur && cur !== cur.ownerDocument.body) {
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
  return [...el.childNodes].find((node) => {
    if (isHTMLElement(node)) return true
    return hasNonWhitespaceText(node.textContent)
  })
}

function isHTMLElement(node: Node): node is HTMLElement {
  return node.nodeType === 1 && typeof (node as HTMLElement).tagName === 'string'
}

function isStructuralDiv(el: HTMLElement) {
  if (el.tagName.toLowerCase() !== 'div') return false

  return !!el.querySelector(bodyTextStructuralDescendantSelector)
}

function createBodyTextSignature(el: HTMLElement, style: CSSStyleDeclaration) {
  return [
    el.tagName.toLowerCase(),
    style.fontFamily,
    style.fontSize,
    style.fontWeight,
    style.fontStyle,
    style.lineHeight,
    style.color,
    style.backgroundColor,
    style.textAlign,
    style.textIndent,
    style.marginLeft,
    style.marginRight,
  ].join('|')
}

function createBodyTextFontSignature(style: CSSStyleDeclaration) {
  return normalizeFontFamily(style.fontFamily)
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

function getReadableParagraphStyle(contents: Contents, root: HTMLElement, rootStyle: CSSStyleDeclaration) {
  const groups = new Map<string, { style: CSSStyleDeclaration; textLength: number }>()
  let textLength = 0
  const walk = (el: HTMLElement) => {
    if (el !== root && isInlineTypographyExcludedElement(el)) return
    const style = el === root ? rootStyle : contents.window.getComputedStyle(el)
    if (isInvisible(style)) return
    let ownLength = 0
    for (const child of el.childNodes) {
      if (child.nodeType === 3) ownLength += (child.textContent ?? '').replace(/\s+/g, '').length
      else if (isHTMLElement(child)) walk(child)
    }
    if (!ownLength) return
    const key = [normalizeFontFamily(style.fontFamily), style.fontSize, style.fontWeight].join('|')
    const group = groups.get(key) ?? { style, textLength: 0 }
    group.textLength += ownLength
    groups.set(key, group)
    textLength += ownLength
  }
  walk(root)
  let winner: { style: CSSStyleDeclaration; textLength: number } | undefined
  for (const group of groups.values()) {
    if (!winner || group.textLength > winner.textLength) winner = group
  }
  return winner ? { style: winner.style, textLength } : undefined
}

function createBodyTextClusters(candidates: BodyTextCandidate[]) {
  const clusters = new Map<string, BodyTextCluster>()

  candidates.forEach((candidate) => {
    const { signature } = candidate
    const cluster = clusters.get(signature) ?? {
      rootStyle: candidate.rootStyle,
      firstIndentLayout: undefined,
      fontSignature: candidate.fontSignature,
      count: 0,
      totalText: 0,
      fontSize: candidate.fontSize,
      fontWeight: candidate.fontWeight,
      score: 0,
    }

    if (
      candidate.indentLayout &&
      (!cluster.firstIndentLayout || hasDistinctInlineMargins(cluster.firstIndentLayout, candidate.indentLayout))
    ) {
      cluster.firstIndentLayout = candidate.indentLayout
    }
    cluster.count += 1
    cluster.totalText += candidate.textLength
    cluster.score = cluster.totalText + cluster.count * 80
    clusters.set(signature, cluster)
  })

  return [...clusters.values()]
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
  if (totalTextWinner.totalText >= totalTextRunnerUp.totalText * 2 && totalTextWinner.count >= 2) {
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
