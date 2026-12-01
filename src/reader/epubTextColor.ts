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
type Palette = { background: string; foreground: string; dark: boolean }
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
  color: Color | undefined
  authored: string
  appliedColor?: string
  shadowColor?: Color
}
type PreparedPage = {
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

export function createEpubTextPalette(theme: ThemeConfiguration | undefined): Palette {
  const tokens = createFlowThemeTokens(theme)
  return {
    background: tokens['--flow-bg-content'],
    foreground: tokens['--flow-text'],
    dark: normalizeThemeConfiguration(theme).scheme === 'dark',
  }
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

function readBackgroundColor(style: CSSStyleDeclaration, readColor: ReturnType<typeof parseCssColor>) {
  if (style.backgroundClip.includes('text')) return transparent
  const solid = readColor(style.backgroundColor) ?? transparent
  // Use the first and last computed stops as a single representative background color.
  const gradient = /(?:^|,\s*)(?:repeating-)?(?:linear|radial|conic)-gradient\(((?:[^()]|\([^()]*\))*)\)/.exec(
    style.backgroundImage,
  )
  const stops = gradient?.[1]?.match(/\b(?:rgba?|hsla?|hwb|oklch|oklab|lch|lab|color)\([^()]*\)/g)
  if (!stops || stops.length < 2) return solid
  const midpoint = readColor(`color-mix(in srgb, ${stops[0]}, ${stops.at(-1)})`)
  return midpoint ? composite(midpoint, solid) : solid
}

function hasPaintedColumns(table: HTMLElement, view: Window, readColor: ReturnType<typeof parseCssColor>) {
  const paints = (style: CSSStyleDeclaration) =>
    style.display !== 'none' && readBackgroundColor(style, readColor)[3] > 0
  for (const column of table.children) {
    if (column.localName !== 'col' && column.localName !== 'colgroup') continue
    const style = view.getComputedStyle(column)
    if (style.display === 'none') continue
    if (paints(style)) return true
    for (const child of column.children) {
      if (child.localName === 'col' && paints(view.getComputedStyle(child))) return true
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

function collectPageElements(document: Document) {
  const { body } = document
  const textElements = new Set<HTMLElement>()
  const ancestors = new Set<Element>([body])
  const includeAncestors = (element: Element) => {
    for (let current: Element | null = element; current && !ancestors.has(current); current = current.parentElement) {
      ancestors.add(current)
    }
  }
  const content = document.createTreeWalker(body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
  for (let node = content.nextNode(); node; node = content.nextNode()) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      const element = node as Element
      if (element.namespaceURI === htmlNamespace && layoutBackgroundTags.has(element.localName))
        includeAncestors(element)
      continue
    }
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

  return { textElements, ancestors }
}

function readPageStyles(document: Document) {
  const { body, defaultView: view } = document
  const readColor = parseCssColor(document)
  const { textElements, ancestors } = collectPageElements(document)
  const rootStyle = view!.getComputedStyle(document.documentElement)
  const bodyStyle = view!.getComputedStyle(body)
  const text: TextStyle[] = []
  const backgrounds: Background[] = []
  const rootColor = readBackgroundColor(rootStyle, readColor)
  const bodyColor = readBackgroundColor(bodyStyle, readColor)
  const originalPage = composite(bodyColor, rootColor)

  const inherited = new Map<
    Element,
    { background?: Background; authored?: Color | null; table?: Background; text?: TextStyle }
  >()
  const elements = document.createTreeWalker(body, NodeFilter.SHOW_ELEMENT)
  for (let node: Node | null = textElements.size ? body : null; node; node = elements.nextNode()) {
    const element = node as HTMLElement
    if (!ancestors.has(element) || element.namespaceURI !== htmlNamespace) continue
    const computed = element === body ? bodyStyle : view!.getComputedStyle(element)
    const parent = element === body ? { authored: originalPage } : inherited.get(element.parentElement!)
    if (!parent) continue

    // Include hidden endnotes so revealing them needs no rescan or observer.
    let { background, authored, table } = parent
    const layoutPaint = element !== body && !computed.backgroundClip.includes('text')
    const local = element === body ? transparent : readBackgroundColor(computed, readColor)
    const isTable = element.localName === 'table'
    const preservesColumnPaint = isTable && hasPaintedColumns(element, view!, readColor)
    const rowTable = layoutPaint && element.localName === 'tr' ? table : undefined
    let authoredPaper: Color | undefined
    if (preservesColumnPaint && local[3] < 1 && authored) {
      // Keep the original paper behind translucent areas. An unpainted book starts on white paper.
      authoredPaper = composite(local, composite(authored, [255, 255, 255, 1]))
    }
    const rowSource = rowTable && local[3] === 0 ? authored : local
    const source = preservesColumnPaint ? authoredPaper : rowSource
    const hasOwnBackground = local[3] > 0
    const canRecolor = source?.[3] === 1 && layoutBackgroundTags.has(element.localName)
    if (hasOwnBackground || canRecolor || isTable) {
      // Column paint lies outside the cell's ancestor chain. Preserve it as authored artwork.
      const next: Background = {
        parent: background,
        local: preservesColumnPaint ? null : local,
        rendered: null,
      }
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
      else if (hasOwnBackground) authored = local[3] === 1 ? local : authored ? composite(local, authored) : null
      if (isTable) {
        next.authoredTableColor = authored?.[3] === 1 ? authored : undefined
        if (preservesColumnPaint) next.preservesColumnPaint = true
        table = next
      }
      backgrounds.push(next)
      if (hasOwnBackground || canRecolor || preservesColumnPaint) background = next
    }

    let nearestText = parent.text
    if (textElements.has(element)) {
      nearestText = {
        element,
        parent: parent.text,
        background,
        color: readColor(computed.color),
        authored: computed.color,
      }
      if (nearestText.color?.[3]) {
        nearestText.shadowColor = readCenteredShadowColor(computed, readColor)
      }
      text.push(nearestText)
    }
    inherited.set(element, { background, authored, table, text: nearestText })
  }
  return { text, backgrounds }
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

function applyPagePalette(document: Document, page: PreparedPage, palette: Palette) {
  const styles = page.styles
  if (!styles) return writePagePaint(document, page, defaultTextRule(palette.foreground))
  if (!styles.text.length) return
  const paint = createPagePaint(document)
  for (const root of [document.documentElement, document.body]) paint.set(root, 'background-color', 'transparent')
  const readColor = parseCssColor(document)
  const themeBackground = readColor(palette.background)
  if (!themeBackground) return
  applyBackgrounds(styles.backgrounds, themeBackground, palette.dark, readColor, paint)
  applyTextColors(styles.text, themeBackground, palette, paint)
  writePagePaint(document, page, defaultTextRule(palette.foreground) + paint.rules())
}

function applyTextColors(textStyles: TextStyle[], themeBackground: Color, palette: Palette, paint: PagePaint) {
  const mappedColors = new Map<string, string | undefined>()
  for (const text of textStyles) {
    const { element, color, background } = text
    let next: string | undefined
    const surface = background?.rendered ?? themeBackground
    if (color?.[3]) {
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
    const usesLocalSurface = background !== undefined
    const inheritsDefaultInk = text.authored === 'rgb(0, 0, 0)'
    if (!next && (text.parent?.appliedColor || (usesLocalSurface && inheritsDefaultInk))) next = text.authored
    paint.set(element, 'color', next)
    text.appliedColor = next
  }
}

export function applyEpubTextPalette(contents: Contents, palette: Palette) {
  const { document } = contents
  let page = preparedPages.get(contents)
  if (!page) {
    page = {}
    preparedPages.set(contents, page)
  }
  const previous = page.palette
  if (!page.styles && contents.backgrounds.preserveAuthoredColors && document.body && document.defaultView) {
    page.paintStylesheet?.remove()
    page.paintStylesheet = undefined
    page.styles = readPageStyles(document)
  } else if (
    previous?.background === palette.background &&
    previous.foreground === palette.foreground &&
    previous.dark === palette.dark
  ) {
    return
  }
  applyPagePalette(document, page, palette)
  page.palette = palette
}
