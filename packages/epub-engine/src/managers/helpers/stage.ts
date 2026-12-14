import { uuid, windowBounds } from '../../utils/core'

interface StageSettings {
  width?: number | string | null
  height?: number | string | null
  overflow?: string
  axis?: string
  direction?: string
}

const scrollbarClass = 'epub-container-horizontal-scrollbar-hidden'
const scrollbarStyle = 'epub-container-horizontal-scrollbar-style'

function dimension(value: StageSettings['width']) {
  return typeof value === 'number' ? value + 'px' : value || '100%'
}

/** The host owns resize scheduling. Each rendition scrolls only its own container. */
export default class Stage {
  readonly container = document.createElement('div')
  private horizontal = false

  constructor(host: HTMLElement, settings: StageSettings) {
    const { container } = this
    container.id = 'flow-epub-container-' + uuid()
    container.className = 'epub-container'
    Object.assign(container.style, {
      wordSpacing: '0',
      lineHeight: '0',
      verticalAlign: 'top',
      position: 'relative',
      width: dimension(settings.width),
      height: dimension(settings.height),
    })
    this.axis(settings.axis ?? 'vertical')
    if (settings.overflow) this.overflow(settings.overflow)
    if (settings.direction) this.direction(settings.direction)
    host.appendChild(container)
  }

  size(width?: number, height?: number) {
    const { container } = this
    if (width !== undefined) container.style.width = dimension(width)
    if (height !== undefined) container.style.height = dimension(height)
    const style = window.getComputedStyle(container)
    return {
      width: (width ?? container.clientWidth) - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      height: (height ?? container.clientHeight) - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
    }
  }

  bounds() {
    const box = this.container.getBoundingClientRect()
    return box.width && box.height ? box : windowBounds()
  }

  axis(axis: string) {
    this.horizontal = axis === 'horizontal'
    const style = this.container.style
    style.display = this.horizontal ? 'flex' : 'block'
    if (this.horizontal) style.flexFlow = 'row nowrap'
  }

  direction(dir: string) {
    this.container.dir = dir
    this.container.style.direction = dir
  }

  overflow(value: string) {
    const { style, classList, ownerDocument } = this.container
    const scrollable = value === 'auto' || value === 'scroll'
    style.overflowX = scrollable && !this.horizontal ? 'hidden' : value
    style.overflowY = scrollable && this.horizontal ? 'hidden' : value

    const hide = this.horizontal && value === 'scroll'
    classList.toggle(scrollbarClass, hide)
    style.scrollbarWidth = hide ? 'none' : ''
    if (hide && !ownerDocument.getElementById(scrollbarStyle)) {
      const rule = ownerDocument.createElement('style')
      rule.id = scrollbarStyle
      rule.textContent = `.${scrollbarClass}::-webkit-scrollbar{display:none;width:0;height:0;}`
      ownerDocument.head.appendChild(rule)
    }
  }

  destroy() {
    this.container.remove()
  }
}
