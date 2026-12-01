import type { Contents } from '@flow/epub-engine'

const textPaint = 'data-flow-epub-text-background'
const inlineSize = 'data-flow-epub-inline-background-size'
const pseudos = ['before', 'after']

function restoreImageStyles(document: Document) {
  for (const element of document.querySelectorAll<HTMLElement>(`[${inlineSize}], [${textPaint}]`)) {
    const size = element.getAttribute(inlineSize)
    if (size?.startsWith('background:'))
      element.style.setProperty('background', size.slice('background:'.length), 'important')
    else if (size) element.style.setProperty('background-size', size, 'important')
    element.removeAttribute(inlineSize)
    element.removeAttribute(textPaint)
  }
}

function prepareImageStyles(document: Document, view: Window) {
  for (const element of document.querySelectorAll<HTMLElement>('*')) {
    const computed = view.getComputedStyle(element)
    const text = pseudos.filter((pseudo) =>
      view.getComputedStyle(element, `::${pseudo}`).backgroundClip.includes('text'),
    )
    if (computed.backgroundClip.includes('text')) text.push('self')
    else if (
      computed.backgroundImage !== 'none' &&
      element.style?.getPropertyPriority('background-size') === 'important'
    ) {
      const size = element.style.backgroundSize
      if (!size.startsWith('var(--flow-page-background-size,')) {
        // A variable in an inline shorthand can leave its CSSOM longhand empty.
        element.setAttribute(inlineSize, size || `background:${element.style.background}`)
        element.style.setProperty(
          'background-size',
          `var(--flow-page-background-size, ${size || computed.backgroundSize})`,
          'important',
        )
      }
    }
    if (text.length) element.setAttribute(textPaint, text.join(' '))
  }
}

export function setEpubBackgroundImagesHidden(contents: Contents, hidden: boolean) {
  const { document, backgrounds } = contents
  const view = document.defaultView
  const paint = backgrounds.pageBackgroundPaint
  if (!paint || !view?.CSSStyleSheet || !('adoptedStyleSheets' in document) || hidden === !!paint.stylesheet) return
  if (paint.stylesheet) {
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((sheet) => sheet !== paint.stylesheet)
    paint.stylesheet = undefined
    restoreImageStyles(document)
    return
  }

  prepareImageStyles(document, view)
  const stylesheet = new view.CSSStyleSheet()
  stylesheet.replaceSync(`@layer {
    :root { --flow-page-background-opacity: 0; }
    :not([${textPaint}~="self"]) { --flow-page-background-size: 0px 0px; }
    [${textPaint}~="self"] { --flow-page-background-size: initial; }
    :not([${textPaint}~="self"]), :not([${textPaint}~="before"])::before, :not([${textPaint}~="after"])::after {
      background-size: 0px 0px !important;
    }
  }`)
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, stylesheet]
  paint.stylesheet = stylesheet
}
