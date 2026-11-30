import type { Contents } from '@flow/epub-engine'

const textBackgroundAttribute = 'data-flow-epub-text-background'

const inlineSizeAttribute = 'data-flow-epub-inline-background-size'

export function prepareBackgroundImage(element: HTMLElement | SVGElement, computed: CSSStyleDeclaration) {
  if (computed.backgroundClip.includes('text')) {
    element.setAttribute(textBackgroundAttribute, '')
    return
  }
  const { style } = element
  if (style.getPropertyPriority('background-size') !== 'important') return
  const size = style.backgroundSize
  if (size.startsWith('var(--flow-page-background-size,')) return
  // A shorthand with var() can have an empty CSSOM longhand until computed.
  element.setAttribute(inlineSizeAttribute, size || `background:${style.background}`)
  style.setProperty(
    'background-size',
    `var(--flow-page-background-size, ${size || computed.backgroundSize})`,
    'important',
  )
}

function fillsAxis(size: string, inset: string, extent: number) {
  return size === 'auto' ? inset === '0px' : size === '100%' || (size.endsWith('px') && parseFloat(size) >= extent)
}

export function readPageBackgrounds(
  document: Document,
  rootStyle: CSSStyleDeclaration,
  bodyStyle: CSSStyleDeclaration,
) {
  const view = document.defaultView!
  const backgrounds: string[] = []
  for (const root of [document.documentElement, document.body]) {
    const style = root === document.body ? bodyStyle : rootStyle
    const name = root.localName
    if (style.backgroundImage !== 'none' && !style.backgroundClip.includes('text')) {
      backgrounds.push(name)
    }
    for (const pseudo of ['::before', '::after']) {
      const paint = view.getComputedStyle(root, pseudo)
      if (
        paint.content === 'none' ||
        paint.content === 'normal' ||
        paint.display === 'none' ||
        paint.backgroundImage === 'none' ||
        paint.backgroundClip.includes('text') ||
        (paint.position !== 'fixed' && paint.position !== 'absolute') ||
        paint.top !== '0px' ||
        paint.left !== '0px'
      )
        continue

      // A scaled fixed-layout page supplies the containing block for its backdrop.
      const width = style.transform === 'none' ? view.innerWidth : root.clientWidth
      const height = style.transform === 'none' ? view.innerHeight : root.clientHeight
      if (fillsAxis(paint.width, paint.right, width) && fillsAxis(paint.height, paint.bottom, height)) {
        backgrounds.push(name + pseudo)
      }
    }
  }
  return backgrounds
}

export function hidePageBackgrounds(contents: Contents, candidates: string[]) {
  const { document } = contents
  const paint = contents.backgrounds.pageBackgroundPaint!
  const pseudos = candidates.filter((selector) => selector.includes('::')).join(', ')
  const stylesheet = new document.defaultView!.CSSStyleSheet()
  stylesheet.replaceSync(`@layer {
        :root { --flow-page-background-opacity: 0; }
        :not([${textBackgroundAttribute}]) { background-size: 0px 0px !important; --flow-page-background-size: 0px 0px; }
        [${textBackgroundAttribute}] { --flow-page-background-size: initial; }
        ${pseudos && `${pseudos} { background-size: 0px 0px !important; background-color: transparent !important; }`}
      }`)
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, stylesheet]
  paint.stylesheet = stylesheet
}

export function restoreBackgroundImages(contents: Contents) {
  const { document } = contents
  const paint = contents.backgrounds.pageBackgroundPaint
  if (!paint?.stylesheet) return
  document.adoptedStyleSheets = document.adoptedStyleSheets.filter((sheet) => sheet !== paint.stylesheet)
  paint.stylesheet = undefined
  for (const element of document.querySelectorAll<HTMLElement>(
    `[${inlineSizeAttribute}], [${textBackgroundAttribute}]`,
  )) {
    const saved = element.getAttribute(inlineSizeAttribute)
    if (saved !== null) {
      if (saved.startsWith('background:'))
        element.style.setProperty('background', saved.slice('background:'.length), 'important')
      else element.style.setProperty('background-size', saved, 'important')
      element.removeAttribute(inlineSizeAttribute)
    }
    element.removeAttribute(textBackgroundAttribute)
  }
}
