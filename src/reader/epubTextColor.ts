import type { Contents } from '@flow/epub-engine'
import {
  createFlowThemeTokens,
  normalizeThemeConfiguration,
  resolveReaderTextColorOverride,
  rgbToHex,
  shouldSuppressReaderTextShadow,
  type ThemeConfiguration,
} from '@/styles/theme'

import { compressEpubBackground, findUnusedEpubBackground, separateNearEpubBackground } from './epubBackgroundColor'
import {
  hidePageBackgrounds,
  prepareBackgroundImage,
  readPageBackgrounds,
  restoreBackgroundImages,
} from './epubPageBackground'

const htmlNamespace = 'http://www.w3.org/1999/xhtml'
const paintAttributes = {
  color: 'data-flow-epub-paint-color',
  'background-color': 'data-flow-epub-paint-background',
  'text-shadow': 'data-flow-epub-paint-shadow',
} as const
type PaintProperty = keyof typeof paintAttributes
const minimumShadowBlurRatio = 0.1
const transparent: Color = [0, 0, 0, 0]
const layoutBackgroundTags = new Set([
  'article',
  'aside',
  'blockquote',
  'caption',
  'dd',
  'div',
  'dl',
  'dt',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
])

type Color = [red: number, green: number, blue: number, alpha: number]
type Palette = { background: string; foreground: string; dark: boolean; hideBackgroundImages: boolean }
type Background = {
  parent: Background | undefined
  local: Color | null
  rendered: Color | null
  preservesColumnPaint?: boolean
  tableColors?: Map<string, string>
  authoredTableColor?: Color
  override?: {
    element: HTMLElement
    authoredBackdrop?: Color
    rowColors?: Map<string, string>
    authoredHex: string
  }
}
type TextStyle = {
  element: HTMLElement
  parent?: TextStyle
  background: Background | undefined
  hasTextBackdrop: boolean
  color: Color | undefined
  authored: string
  appliedColor?: string
  shadowColor?: Color
}
type PreparedPage = {
  adaptText?: boolean
  palette?: Palette
  styles?: ReturnType<typeof readPageStyles>
  paintStylesheet?: HTMLStyleElement
}

const preparedPages = new WeakMap<Contents, PreparedPage>()
function writePagePaint(document: Document, page: PreparedPage, rules: string) {
  if (!document.head) return
  let stylesheet = page.paintStylesheet
  if (!stylesheet) {
    stylesheet = document.createElementNS(htmlNamespace, 'style') as HTMLStyleElement
    document.head.prepend(stylesheet)
    page.paintStylesheet = stylesheet
  }
  const css = `@layer {${rules}}`
  if (stylesheet.textContent !== css) stylesheet.textContent = css
}

function defaultTextRule(color: string) {
  return `:root { color: ${color}; }`
}

// For an inline !important declaration the marker holds the author's value until restoration.
function clearPaint(element: HTMLElement, property: PaintProperty) {
  const attribute = paintAttributes[property]
  const saved = element.getAttribute(attribute)
  if (saved === null) return
  if (property === 'background-color' && saved.startsWith('background:')) {
    element.style.setProperty('background', saved.slice('background:'.length), 'important')
  } else if (element.style.getPropertyPriority(property) === 'important') {
    element.style.setProperty(property, saved, 'important')
  }
  element.removeAttribute(attribute)
}

function createPagePaint(document: Document) {
  const values = new Map<PaintProperty, Set<string>>()

  function set(element: HTMLElement, property: PaintProperty, value: string | undefined) {
    const attribute = paintAttributes[property]
    if (value === undefined) {
      clearPaint(element, property)
      return
    }
    const { style } = element
    if (style.getPropertyPriority(property) === 'important') {
      const current = style.getPropertyValue(property)
      if (current === value) return
      if (!element.hasAttribute(attribute)) {
        // A shorthand containing var() can leave the longhand value empty in CSSOM.
        const saved = property === 'background-color' && !current ? `background:${style.background}` : current
        element.setAttribute(attribute, saved)
      }
      style.setProperty(property, value, 'important')
      return
    }
    if (element.getAttribute(attribute) !== value) element.setAttribute(attribute, value)
    let propertyValues = values.get(property)
    if (!propertyValues) values.set(property, (propertyValues = new Set()))
    propertyValues.add(value)
  }

  function rules() {
    const rules: string[] = []
    for (const [property, propertyValues] of values) {
      for (const value of propertyValues) {
        const selector = `[${paintAttributes[property]}=${document.defaultView!.CSS.escape(value)}]`
        rules.push(`${selector}{${property}:${value}!important}`)
      }
    }
    return rules.join('')
  }

  return { set, rules }
}

type PagePaint = ReturnType<typeof createPagePaint>

export function createEpubTextPalette(theme: ThemeConfiguration | undefined, hideBackgroundImages = false): Palette {
  const tokens = createFlowThemeTokens(theme)
  return {
    background: tokens['--flow-bg-content'],
    foreground: tokens['--flow-text'],
    dark: normalizeThemeConfiguration(theme).scheme === 'dark',
    hideBackgroundImages,
  }
}

export function prepareEpubPageColors(contents: Contents) {
  const { document } = contents
  if (!document.body || !document.defaultView) return
  const page = preparedPages.get(contents) ?? {}
  if (page.adaptText) return

  // The engine still fits and paints authored images.
  contents.backgrounds.preserveAuthoredColors = true
  page.adaptText = true
  preparedPages.set(contents, page)
}

function parseCssColor(document: Document) {
  const cache = new Map<string, Color | undefined>()
  let canvas: CanvasRenderingContext2D | null | undefined
  return (value: string) => {
    if (cache.has(value)) return cache.get(value)
    const rgb = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/.exec(value)
    const hex = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(value)
    let color: Color | undefined
    if (rgb) {
      color = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), Number(rgb[4] ?? 1)]
    } else if (hex) {
      color = [Number.parseInt(hex[1]!, 16), Number.parseInt(hex[2]!, 16), Number.parseInt(hex[3]!, 16), 1]
    } else if (value === 'transparent') {
      color = transparent
    } else if (document.defaultView?.CSS.supports('color', value)) {
      canvas ??= (document.createElementNS(htmlNamespace, 'canvas') as HTMLCanvasElement).getContext('2d', {
        willReadFrequently: true,
      })
      if (canvas) {
        canvas.clearRect(0, 0, 1, 1)
        canvas.fillStyle = value
        canvas.fillRect(0, 0, 1, 1)
        const [r, g, b, alpha] = canvas.getImageData(0, 0, 1, 1).data
        color = [r!, g!, b!, alpha! / 255]
      }
    }
    cache.set(value, color)
    return color
  }
}

function composite(color: Color, background: Color): Color {
  const alpha = color[3] + background[3] * (1 - color[3])
  if (!alpha) return transparent

  const remaining = (alpha - color[3]) / alpha
  const opacity = color[3] / alpha
  return [
    color[0] * opacity + background[0] * remaining,
    color[1] * opacity + background[1] * remaining,
    color[2] * opacity + background[2] * remaining,
    alpha,
  ]
}

function hasPaintedColumns(
  table: HTMLElement,
  view: Window,
  readColor: ReturnType<typeof parseCssColor>,
  readImage: (style: CSSStyleDeclaration) => string,
) {
  const paints = (style: CSSStyleDeclaration) =>
    !style.backgroundClip.includes('text') && (readImage(style) !== 'none' || !!readColor(style.backgroundColor)?.[3])

  for (const column of table.children) {
    if (column.localName !== 'col' && column.localName !== 'colgroup') continue
    const style = view.getComputedStyle(column)
    if (style.display === 'none') continue
    if (paints(style)) return true
    for (const child of column.children) {
      if (child.localName !== 'col') continue
      const style = view.getComputedStyle(child)
      if (style.display !== 'none' && paints(style)) return true
    }
  }
  return false
}

function readCenteredShadowColor(style: CSSStyleDeclaration, readColor: ReturnType<typeof parseCssColor>) {
  const value = style.textShadow
  if (!value || value === 'none') return
  // Computed styles serialize absolute lengths and can put the color on either side.
  const lengths = /^0px 0px ([\d.]+)px | 0px 0px ([\d.]+)px$/.exec(value)
  if (!lengths) return
  const blur = Number(lengths[1] ?? lengths[2])
  const minimumBlur = Number.parseFloat(style.fontSize) * minimumShadowBlurRatio
  if (!(blur >= minimumBlur)) return
  const paint = lengths[1] ? value.slice(lengths[0].length) : value.slice(0, lengths.index)
  const color = readColor(paint)
  if (color?.[3]) return color
}

function readPageStyles(contents: Contents, hide: boolean, adaptText: boolean) {
  const { document } = contents
  const { body, defaultView: view } = document
  const readColor = parseCssColor(document)
  const textElements = new Set<HTMLElement>()
  const ancestors = new Set<Element>([body])
  const includeAncestors = (element: Element) => {
    for (let current: Element | null = element; current && !ancestors.has(current); current = current.parentElement) {
      ancestors.add(current)
    }
  }
  const text = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  for (let node = adaptText || hide ? text.nextNode() : null; node; node = text.nextNode()) {
    const element = node.parentElement
    if (
      !element ||
      element.namespaceURI !== htmlNamespace ||
      /^(script|style|template|noscript)$/.test(element.localName) ||
      !node.nodeValue?.trim()
    )
      continue

    textElements.add(element)
    includeAncestors(element)
  }

  const rootStyle = view!.getComputedStyle(document.documentElement)
  const bodyStyle = view!.getComputedStyle(body)
  const candidates = readPageBackgrounds(document, rootStyle, bodyStyle)
  const elements = document.createTreeWalker(body, NodeFilter.SHOW_ELEMENT)
  if (textElements.size) {
    for (let node = elements.nextNode(); node; node = elements.nextNode()) {
      const element = node as Element
      if (element.namespaceURI === htmlNamespace && layoutBackgroundTags.has(element.localName))
        includeAncestors(element)
    }
  }
  const hiding =
    hide && !!contents.backgrounds.pageBackgroundPaint && !!view?.CSSStyleSheet && 'adoptedStyleSheets' in document
  const styles = {
    hasBackgroundImages: candidates.length > 0 || rootStyle.backgroundImage !== 'none',
    hiddenImage: hiding && candidates.length > 0,
    text: [] as TextStyle[],
    backgrounds: [] as Background[],
  }
  function readImage(style: CSSStyleDeclaration) {
    if (style.backgroundImage === 'none') return 'none'
    if (!hiding || style.backgroundClip.includes('text')) return style.backgroundImage
    styles.hiddenImage = true
    return 'none'
  }
  const pageHasTextBackdrop = !hiding && candidates.length > 0
  if (hiding && rootStyle.backgroundImage !== 'none') prepareBackgroundImage(document.documentElement, rootStyle)
  const rootColor = readColor(rootStyle.backgroundColor) ?? transparent
  const bodyColor = readColor(bodyStyle.backgroundColor) ?? transparent
  const originalPage = pageHasTextBackdrop ? null : composite(bodyColor, rootColor)

  const inherited = new Map<
    Element,
    { background?: Background; authored?: Color | null; table?: Background; text?: TextStyle; hasTextBackdrop: boolean }
  >()
  elements.currentNode = body
  for (let node: Node | null = body; node; node = elements.nextNode()) {
    const element = node as HTMLElement
    const analyzeText = textElements.size > 0 && ancestors.has(element) && element.namespaceURI === htmlNamespace
    if (!analyzeText && !hiding && styles.hasBackgroundImages) {
      if (!textElements.size) break
      continue
    }
    const computed = element === body ? bodyStyle : view!.getComputedStyle(element)
    if (computed.backgroundImage !== 'none') {
      styles.hasBackgroundImages = true
      if (hiding && element.style) prepareBackgroundImage(element, computed)
    }
    if (!analyzeText) continue
    const parent =
      element === body
        ? { authored: originalPage, hasTextBackdrop: pageHasTextBackdrop }
        : inherited.get(element.parentElement!)
    if (!parent) continue

    // Include hidden endnotes so revealing them needs no rescan or observer.
    let { background, authored, table } = parent
    const backgroundImage = readImage(computed)
    const layoutPaint = element !== body && !computed.backgroundClip.includes('text')
    const hasImageResource = layoutPaint && /^url\("(?:[^"\\]|\\.)*"\)$/.test(backgroundImage)
    let local: Color | null = transparent
    if (layoutPaint) {
      local =
        backgroundImage === 'none' || hasImageResource ? (readColor(computed.backgroundColor) ?? transparent) : null
    }
    const hasTextBackdrop =
      parent.hasTextBackdrop ||
      (hasImageResource &&
        (computed.backgroundSize === 'cover' ||
          computed.backgroundSize === '100% 100%' ||
          computed.backgroundRepeat === 'repeat' ||
          computed.backgroundRepeat === 'repeat repeat' ||
          (computed.backgroundSize === 'contain' && textElements.has(element))))
    const isTable = element.localName === 'table'
    const preservesColumnPaint = isTable && hasPaintedColumns(element, view!, readColor, readImage)
    const rowTable = layoutPaint && element.localName === 'tr' ? table : undefined
    let authoredPaper: Color | undefined
    if (preservesColumnPaint && local && local[3] < 1 && authored) {
      // Keep the original paper behind translucent areas. An unpainted book starts on white paper.
      authoredPaper = composite(local, composite(authored, [255, 255, 255, 1]))
    }
    const rowSource = rowTable && local?.[3] === 0 ? authored : local
    const source = preservesColumnPaint ? authoredPaper : rowSource
    const hasOwnBackground = !local || local[3] > 0
    const canRecolor = !hasTextBackdrop && source?.[3] === 1 && layoutBackgroundTags.has(element.localName)
    if (hasOwnBackground || canRecolor || isTable) {
      // Column paint lies outside the cell's ancestor chain. Preserve it as authored artwork.
      const next: Background = { parent: background, local: preservesColumnPaint ? null : local, rendered: null }
      if (canRecolor) {
        const authoredHex = colorHex(source)
        const rowColors = rowTable ? (rowTable.tableColors ??= new Map()) : undefined
        rowColors?.set(authoredHex, authoredHex)
        next.override = {
          element,
          authoredHex,
          rowColors,
          authoredBackdrop: authored?.[3] === 1 ? authored : undefined,
        }
      }
      if (preservesColumnPaint) authored = null
      else if (hasOwnBackground)
        authored = local?.[3] === 1 ? local : local && authored ? composite(local, authored) : null
      if (isTable) {
        next.authoredTableColor = authored?.[3] === 1 ? authored : undefined
        if (preservesColumnPaint) next.preservesColumnPaint = true
        table = next
      }
      styles.backgrounds.push(next)
      if (hasOwnBackground || canRecolor || preservesColumnPaint) background = next
    }

    let nearestText = parent.text
    if (textElements.has(element)) {
      nearestText = {
        element,
        parent: parent.text,
        background,
        hasTextBackdrop,
        color: readColor(computed.color),
        authored: computed.color,
      }
      if (!hasTextBackdrop && (!background || background.local) && nearestText.color?.[3]) {
        nearestText.shadowColor = readCenteredShadowColor(computed, readColor)
      }
      styles.text.push(nearestText)
    }
    inherited.set(element, { background, authored, table, text: nearestText, hasTextBackdrop })
  }
  if (hiding && styles.hasBackgroundImages) hidePageBackgrounds(contents, candidates)
  return styles
}

function colorHex([red, green, blue]: Color) {
  return rgbToHex([red, green, blue])
}

function applyBackgrounds(
  backgrounds: Background[],
  pageColor: Color,
  dark: boolean,
  readColor: ReturnType<typeof parseCssColor>,
  paint: PagePaint,
) {
  const resolvedColors = new Map<string, string>()

  function resolveColor(source: string, backdrop: Color | null, authoredBackdrop?: Color) {
    const backdropHex = backdrop ? colorHex(backdrop) : ''
    const authoredBackdropHex = authoredBackdrop ? colorHex(authoredBackdrop) : ''
    if (source === authoredBackdropHex) return backdropHex || source
    const key = `${source}|${backdropHex}|${authoredBackdropHex}`
    const cached = resolvedColors.get(key)
    if (cached) return cached

    const authored = readColor(source)!
    let hex = dark ? compressEpubBackground(authored, source) : source
    if (backdrop) hex = separateNearEpubBackground(readColor(hex)!, backdrop, authored, dark, authoredBackdrop) ?? hex
    resolvedColors.set(key, hex)
    return hex
  }

  function resolveTableColors(palette: Map<string, string>, backdrop: Color | null, authoredBackdrop?: Color) {
    if (palette.size === 1) {
      const source = palette.keys().next().value!
      palette.set(source, resolveColor(source, backdrop, authoredBackdrop))
      return
    }
    const sourceByOutput = new Map<string, string>()
    const authoredBackdropHex = authoredBackdrop && colorHex(authoredBackdrop)
    // Reserve the initial colors in source order before moving any collisions.
    const sources = [...palette.keys()].sort()
    for (const source of sources) {
      const candidate = resolveColor(source, backdrop, authoredBackdrop)
      palette.set(source, candidate)
      if (!sourceByOutput.has(candidate) || source === authoredBackdropHex) sourceByOutput.set(candidate, source)
    }
    if (sourceByOutput.size === palette.size) return
    for (const source of sources) {
      const candidate = palette.get(source)!
      if (sourceByOutput.get(candidate) === source) continue
      const adjusted = findUnusedEpubBackground(
        readColor(candidate)!,
        dark,
        sourceByOutput,
        readColor(source)!,
        backdrop ?? undefined,
        authoredBackdrop,
      )
      if (adjusted) {
        palette.set(source, adjusted)
        sourceByOutput.set(adjusted, source)
      }
    }
  }

  for (const background of backgrounds) {
    const backdrop = background.parent ? background.parent.rendered : pageColor
    const { local, override } = background
    if (!local || local[3] === 1) background.rendered = local
    else if (local[3] === 0 || !backdrop) background.rendered = backdrop
    else background.rendered = composite(local, backdrop)
    if (override) {
      const hex = background.preservesColumnPaint
        ? override.authoredHex
        : (override.rowColors?.get(override.authoredHex) ??
          resolveColor(override.authoredHex, backdrop, override.authoredBackdrop))
      const value = background.rendered && hex === colorHex(background.rendered) ? undefined : hex
      paint.set(override.element, 'background-color', value)
      if (value && !background.preservesColumnPaint) background.rendered = readColor(value)!
    }
    if (background.tableColors)
      resolveTableColors(background.tableColors, background.rendered, background.authoredTableColor)
  }
}

function restorePagePalette(document: Document, page: PreparedPage) {
  page.paintStylesheet?.remove()
  page.paintStylesheet = undefined

  for (const root of [document.documentElement, document.body]) clearPaint(root, 'background-color')
  for (const { override } of page.styles?.backgrounds ?? []) {
    if (override) clearPaint(override.element, 'background-color')
  }
  for (const { element } of page.styles?.text ?? []) {
    clearPaint(element, 'color')
    clearPaint(element, 'text-shadow')
  }
  page.styles = undefined
}

function applyPagePalette(document: Document, page: PreparedPage, palette: Palette) {
  const styles = page.styles
  if (!styles || (!page.adaptText && !styles.hiddenImage))
    return writePagePaint(document, page, defaultTextRule(palette.foreground))
  if (!styles.text.length && !styles.hiddenImage) return
  const paint = createPagePaint(document)
  for (const root of [document.documentElement, document.body]) paint.set(root, 'background-color', 'transparent')
  const readColor = parseCssColor(document)
  const themeBackground = readColor(palette.background)
  if (!themeBackground) return
  applyBackgrounds(styles.backgrounds, themeBackground, palette.dark, readColor, paint)

  const mappedColors = new Map<string, string | undefined>()
  for (const text of styles.text) {
    const { element, color, background, hasTextBackdrop } = text
    let next: string | undefined
    const surface = background ? background.rendered : themeBackground
    if (!hasTextBackdrop && color?.[3] && surface) {
      const surfaceHex = colorHex(surface)
      const key = `${text.authored}|${surfaceHex}`
      if (!mappedColors.has(key)) {
        const source = colorHex(color)
        const visible = colorHex(composite(color, surface))
        const defaultText = source === '#000000' && surfaceHex === palette.background ? palette.foreground : undefined
        mappedColors.set(key, resolveReaderTextColorOverride(source, visible, surfaceHex, defaultText))
      }
      next = mappedColors.get(key)
      if (text.shadowColor) {
        const ink = next ?? colorHex(composite(color, surface))
        const shadow = colorHex(composite(text.shadowColor, surface))
        paint.set(element, 'text-shadow', shouldSuppressReaderTextShadow(shadow, ink, surfaceHex) ? 'none' : undefined)
      }
    }
    // Protect local text from the theme default and from adjusted ancestors.
    const usesLocalSurface = hasTextBackdrop || background !== undefined
    const inheritsDefaultInk = text.authored === 'rgb(0, 0, 0)'
    if (!next && (text.parent?.appliedColor || (usesLocalSurface && inheritsDefaultInk))) next = text.authored
    paint.set(element, 'color', next)
    text.appliedColor = next
  }
  writePagePaint(document, page, defaultTextRule(palette.foreground) + paint.rules())
}

export function applyEpubTextPalette(contents: Contents, palette: Palette) {
  if (contents.destroyed) return
  const { document } = contents
  let page = preparedPages.get(contents)
  if (!page) {
    page = {}
    preparedPages.set(contents, page)
  }
  const previous = page.palette
  page.palette = palette
  const reread =
    !previous ||
    (page.styles?.hasBackgroundImages !== false && previous.hideBackgroundImages !== palette.hideBackgroundImages)
  if (
    !reread &&
    previous?.background === palette.background &&
    previous.foreground === palette.foreground &&
    previous.dark === palette.dark
  )
    return
  if (reread && document.body && document.defaultView) {
    if (previous) {
      restorePagePalette(document, page)
      restoreBackgroundImages(contents)
    }
    page.styles = readPageStyles(contents, palette.hideBackgroundImages, !!page.adaptText)
  }
  applyPagePalette(document, page, palette)
}
