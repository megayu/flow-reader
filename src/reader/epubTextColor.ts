import type { Contents } from '@flow/epub-engine'
import {
  createFlowThemeTokens,
  resolveReaderTextColorOverride,
  rgbToHex,
  shouldSuppressReaderTextShadow,
  type ThemeConfiguration,
} from '@/styles/theme'

const htmlNamespace = 'http://www.w3.org/1999/xhtml'
const textProperty = '--flow-epub-default-text'
const shadowProperty = 'text-shadow'
const minimumShadowBlurRatio = 0.1
const transparent: Color = [0, 0, 0, 0]

type Color = [red: number, green: number, blue: number, alpha: number]
type Palette = { background: string; foreground: string }
type TextStyle = {
  element: HTMLElement
  parent?: TextStyle
  background: Color | null
  color: Color | undefined
  authored: string
  inlineColor: string
  inlinePriority: string
  overridden: boolean
  shadowColor?: Color
  originalInlineShadow?: { value: string; priority: string }
}
type PreparedPage = {
  palette?: Palette
  text?: TextStyle[]
}

const preparedPages = new WeakMap<Contents, PreparedPage>()

function setDefaultTextColor(document: Document, color: string) {
  const rootStyle = document.documentElement.style
  if (!rootStyle.getPropertyValue(textProperty) && document.head) {
    const style = document.createElementNS(htmlNamespace, 'style')
    style.textContent = `@layer { :root { color: var(${textProperty}); } }`
    document.head.prepend(style)
  }
  rootStyle.setProperty(textProperty, color)
}

export function createEpubTextPalette(theme: ThemeConfiguration | undefined): Palette {
  const tokens = createFlowThemeTokens(theme)
  return { background: tokens['--flow-bg-content'], foreground: tokens['--flow-text'] }
}

export function prepareEpubPageColors(contents: Contents) {
  const { document } = contents
  if (preparedPages.has(contents) || !document.body || !document.defaultView) return

  // The engine still fits and paints authored images.
  contents.backgrounds.preserveAuthoredColors = true
  preparedPages.set(contents, {})
}

function parseCssColor(document: Document) {
  const cache = new Map<string, Color | undefined>()
  let canvas: CanvasRenderingContext2D | null | undefined
  return (value: string) => {
    if (cache.has(value)) return cache.get(value)
    const rgb = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/.exec(value)
    let color: Color | undefined
    if (rgb) {
      color = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), Number(rgb[4] ?? 1)]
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

function readTextStyles(document: Document) {
  const { body, defaultView: view } = document
  const readColor = parseCssColor(document)
  const textElements = new Set<HTMLElement>()
  const ancestors = new Set<Element>([body])
  const text = document.createTreeWalker(body, NodeFilter.SHOW_TEXT)
  for (let node = text.nextNode(); node; node = text.nextNode()) {
    const element = node.parentElement
    if (
      !element ||
      element.namespaceURI !== htmlNamespace ||
      /^(script|style|template|noscript)$/.test(element.localName) ||
      !node.nodeValue?.trim()
    )
      continue

    textElements.add(element)
    for (
      let ancestor: Element | null = element;
      ancestor && !ancestors.has(ancestor);
      ancestor = ancestor.parentElement
    ) {
      ancestors.add(ancestor)
    }
  }

  const inherited = new Map<Element, { background: Color | null; text?: TextStyle }>()
  let pageHasArtwork: boolean | undefined
  const result: TextStyle[] = []
  for (const element of [body, ...body.querySelectorAll<HTMLElement>('*')]) {
    if (!ancestors.has(element) || element.namespaceURI !== htmlNamespace) continue
    const parent = element === body ? { background: transparent } : inherited.get(element.parentElement!)
    if (!parent) continue

    const computed = view!.getComputedStyle(element)
    if (element === body && computed.backgroundImage !== 'none') pageHasArtwork = true
    // Include hidden endnotes so revealing them needs no rescan or observer.
    const local = element === body ? transparent : readColor(computed.backgroundColor)
    let background = local?.[3] === 1 ? local : parent.background
    if (element !== body && computed.backgroundImage !== 'none') background = null
    else if (background && local && local[3] > 0 && local[3] < 1) background = composite(local, background)

    let nearestText = parent.text
    if (textElements.has(element)) {
      nearestText = {
        element,
        parent: parent.text,
        background,
        color: readColor(computed.color),
        authored: computed.color,
        inlineColor: element.style.getPropertyValue('color'),
        inlinePriority: element.style.getPropertyPriority('color'),
        overridden: false,
      }
      if (!pageHasArtwork && background && nearestText.color?.[3]) {
        const shadowColor = readCenteredShadowColor(computed, readColor)
        if (shadowColor) {
          pageHasArtwork ??= view!.getComputedStyle(document.documentElement).backgroundImage !== 'none'
          if (!pageHasArtwork) nearestText.shadowColor = shadowColor
        }
      }
      result.push(nearestText)
    }
    inherited.set(element, { background, text: nearestText })
  }
  return result
}

function colorHex([red, green, blue]: Color) {
  return rgbToHex([red, green, blue])
}

function applyTextShadow(text: TextStyle, suppress: boolean) {
  const { element, originalInlineShadow } = text
  if (suppress === Boolean(originalInlineShadow)) return
  const { style } = element
  if (originalInlineShadow) {
    style.setProperty(shadowProperty, originalInlineShadow.value, originalInlineShadow.priority)
    delete text.originalInlineShadow
  } else {
    text.originalInlineShadow = {
      value: style.getPropertyValue(shadowProperty),
      priority: style.getPropertyPriority(shadowProperty),
    }
    style.setProperty(shadowProperty, 'none', 'important')
  }
}

function applyPagePalette(document: Document, page: PreparedPage, palette: Palette) {
  if (!page.text) {
    page.text = readTextStyles(document)
    if (!page.text.length) return
    for (const root of [document.documentElement, document.body]) {
      root.style.setProperty('background-color', 'transparent', 'important')
    }
  }
  if (!page.text.length) return
  setDefaultTextColor(document, palette.foreground)

  const themeBackground = parseCssColor(document)(palette.background)
  if (!themeBackground) return
  const mappedColors = new Map<string, string | undefined>()
  for (const text of page.text) {
    const { element, color, background } = text
    let next: string | undefined
    if (color?.[3] && background) {
      const surface = composite(background, themeBackground)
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
        applyTextShadow(text, shouldSuppressReaderTextShadow(shadow, ink, surfaceHex))
      }
    }
    // Protect local text from the theme default and from adjusted ancestors.
    const usesLocalSurface = !background || background[3] > 0
    const inheritsDefaultInk = text.authored === 'rgb(0, 0, 0)'
    if (!next && (text.parent?.overridden || (usesLocalSurface && inheritsDefaultInk))) next = text.authored
    if (next) element.style.setProperty('color', next, 'important')
    else if (text.overridden) {
      if (text.inlineColor) element.style.setProperty('color', text.inlineColor, text.inlinePriority)
      else element.style.removeProperty('color')
    }
    text.overridden = next !== undefined
  }
}

export function applyEpubTextPalette(contents: Contents, palette: Palette) {
  if (contents.destroyed) return
  const { document } = contents
  const page = preparedPages.get(contents)
  if (!page) {
    setDefaultTextColor(document, palette.foreground)
    return
  }

  if (page.palette?.background === palette.background && page.palette.foreground === palette.foreground) {
    return
  }
  page.palette = palette
  applyPagePalette(document, page, palette)
}
