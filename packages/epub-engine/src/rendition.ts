import type { Book } from './public-rendition'
import type Section from './section'
import type { ManagerSettings } from './managers/default'
import type { LayoutSettings, LayoutProperties } from './layout'
import type { PackagingMetadataObject } from './packaging'
import type { AnnotationData } from './annotations'
export interface RenditionDisplayOptions {
  alignTargetAsSpreadStart?: boolean
}

export interface RenditionOptions {
  width?: number | string
  height?: number | string
  ignoreClass?: string
  flow?:
    | 'auto'
    | 'paginated'
    | 'scrolled'
    | 'scrolled-continuous'
    | 'scrolled-doc'
  layout?: 'reflowable' | 'pre-paginated'
  spread?: (typeof RenditionSpread)[keyof typeof RenditionSpread]
  minSpreadWidth?: number
  overflow?: string
  defaultDirection?: 'ltr'
  globalLayoutProperties?: {
    flow?: string
  }
}

export interface DisplayedLocation {
  index: number
  href: string
  cfi: string
  location?: number
  percentage?: number
  displayed: {
    page: number
    total: number
    slot?: 'left' | 'right'
  }
}

export interface Location {
  start: DisplayedLocation
  end: DisplayedLocation
  atStart?: boolean
  atEnd?: boolean
}

type Settings = Omit<
  RenditionOptions,
  | 'width'
  | 'height'
  | 'flow'
  | 'layout'
  | 'spread'
  | 'globalLayoutProperties'
> & {
  width?: number | string | null
  height?: number | string | null
  flow?: string | null
  layout?: string | null
  spread?: string | boolean | null
  globalLayoutProperties?: LayoutSettings
  orientation?: string
  direction?: string
}
export type RenditionEvents = {
  started: []
  attached: []
  displayed: [Section]
  displayerror: [unknown]
  rendered: [Section, IframeView]
  removed: [Section, IframeView]
  internalLinkClicked: [string]
  relocated: [Location, { requestId?: number }]
  externalLinkClicked: [string]
  markClicked: [string, AnnotationData, Contents | undefined]
  selected: [string, Contents]
  layout: [LayoutProperties, Partial<LayoutProperties>]
  wheel: [WheelEvent, Contents | undefined]
} & {
  [K in (typeof DOM_EVENTS)[number]]: [
    K extends keyof DocumentEventMap ? DocumentEventMap[K] : Event,
    Contents,
  ]
}
import EventEmitter from './utils/event-emitter'

import Annotations from './annotations'
import Contents from './contents'
import EpubCFI from './epubcfi'
import Layout from './layout'
import DefaultViewManager from './managers/default/index'
import IframeView from './managers/views/iframe'
import { EVENTS, DOM_EVENTS } from './utils/constants'
import Hook from './utils/hook'
import Queue from './utils/queue'
import ReaderSession from './reader-session'
import { mediaMaxWidthRule, updateMediaMaxWidth } from './content-zoom'

export const RenditionSpread = Object.freeze({
  Auto: 'auto',
  None: 'none',
  Always: 'always',
})

class Rendition extends EventEmitter<RenditionEvents> {
  declare settings: Settings
  declare book: Book
  declare session: ReaderSession
  declare hooks: {
    content: Hook<[Contents, Rendition]>
    unloaded: Hook<[IframeView, Rendition]>
    render: Hook<[IframeView, Rendition]>
  }
  declare annotations: Annotations
  declare epubcfi: EpubCFI
  declare q: Queue<Rendition>
  declare location: Location | undefined
  declare started: Promise<void>
  declare manager: DefaultViewManager
  declare _layout: Layout
  declare destroyed: boolean | undefined

  constructor(book: Book, options?: RenditionOptions) {
    super()

    this.settings = { ignoreClass: '', minSpreadWidth: 800, defaultDirection: 'ltr', ...options }

    this.book = book
    this.session = new ReaderSession(this)

    this.hooks = {
      content: new Hook(this),
      unloaded: new Hook(this),
      render: new Hook(this),
    }
    this.hooks.content.register(
      this.handleLinks.bind(this),
      this.passEvents.bind(this),
      this.adjustImages.bind(this),
    )
    this.annotations = new Annotations(this)
    this.epubcfi = new EpubCFI()

    this.q = new Queue(this)

    this.started = this.book.opened.then(() => this.start())
  }

  private start() {
    if (this.destroyed) return
    if (
      !this.settings.layout &&
      this.book.package.metadata.layout === 'pre-paginated'
    ) {
      this.settings.layout = 'pre-paginated'
    }
    switch (this.book.package.metadata.spread) {
      case 'none':
        this.settings.spread = 'none'
        break
      case 'both':
        this.settings.spread = true
        break
    }

    const metadata = this.book.package.metadata
    this.settings.direction = metadata.direction || this.settings.defaultDirection
    const properties = this.determineLayoutProperties(metadata)
    this.settings.globalLayoutProperties = properties
    this.settings.flow = properties.flow
    this.manager = new DefaultViewManager({
      view: IframeView,
      request: this.book.load.bind(this.book),
      settings: this.settings,
    })
    this.manager.updateFlow(properties.flow.startsWith('scrolled') ? 'scrolled' : 'paginated')
    this._layout = new Layout(properties)
    this._layout.spread(properties.spread, this.settings.minSpreadWidth)
    this._layout.on(EVENTS.LAYOUT.UPDATED, (props, changed) => {
      this.emit(EVENTS.RENDITION.LAYOUT, props, changed)
    })
    this.manager.layout = this._layout

    this.manager.prepareView = this.prepareView.bind(this)
    this.manager.on(EVENTS.MANAGERS.REMOVED, this.afterRemoved.bind(this))

    this.manager.on(EVENTS.MANAGERS.SCROLLED, () => {
      if (this.location) this.emit(EVENTS.RENDITION.RELOCATED, this.location, {})
    })
    this.emit(EVENTS.RENDITION.STARTED)
  }

  async attachTo(element: HTMLElement) {
    await this.started
    if (this.destroyed) return
    this.manager.render(element, {
      width: this.settings.width,
      height: this.settings.height,
    })
    this.emit(EVENTS.RENDITION.ATTACHED)
  }

  async display(target?: string | number, options?: RenditionDisplayOptions) {
    const section = this.book.spine.get(target)
    if (!section) throw new Error('No Section Found')
    await this.manager.display(section, target, options)
    if (!this.destroyed) this.emit(EVENTS.RENDITION.DISPLAYED, section)
  }

  private async prepareView(view: IframeView) {
    view.on(EVENTS.VIEWS.MARK_CLICKED, (cfiRange, data) =>
      this.triggerMarkEvent(cfiRange, data, view.contents),
    )
    view.on(EVENTS.VIEWS.WHEEL, (event) =>
      this.emit(EVENTS.VIEWS.WHEEL, event, view.contents),
    )

    await this.hooks.render.trigger(view, this)
    if (this.destroyed || !view.displayed) return
    if (view.contents) await this.hooks.content.trigger(view.contents, this)
    if (!this.destroyed && view.displayed) this.emit(EVENTS.RENDITION.RENDERED, view.section, view)
  }

  afterRemoved(view: IframeView) {
    if (this.destroyed) return
    this.hooks.unloaded
      .trigger(view, this)
      .then(() => {
        if (this.destroyed) return
        this.emit(EVENTS.RENDITION.REMOVED, view.section, view)
      })
      .catch((error) => {
        if (!this.destroyed) this.emit(EVENTS.RENDITION.DISPLAY_ERROR, error)
      })
  }
  determineLayoutProperties(metadata: PackagingMetadataObject) {
    var layout = this.settings.layout || metadata.layout || 'reflowable'
    var spread = this.settings.spread || metadata.spread || 'auto'
    var orientation =
      this.settings.orientation || metadata.orientation || 'auto'
    var flow = this.settings.flow || metadata.flow || 'auto'
    var viewport = metadata.viewport || ''
    var minSpreadWidth =
      this.settings.minSpreadWidth || metadata.minSpreadWidth || 800
    var direction = this.settings.direction || metadata.direction || 'ltr'

    // Image-first publications use "roll" for authored visual plates that
    // require fixed-page sizing and spread placement.
    if (layout === 'roll') {
      layout = 'pre-paginated'
    }
    if (flow === 'scrolled-continuous') {
      flow = 'scrolled-doc'
    }
    if (flow === 'scrolled-doc') {
      spread = 'none'
    }

    return { layout, spread, orientation, flow, viewport, minSpreadWidth, direction }
  }

  spread(spread: string | boolean, min?: number) {
    this.settings.spread = spread

    if (min) {
      this.settings.minSpreadWidth = min
    }

    if (this._layout) {
      this._layout.spread(spread, min)
    }

    this.manager?.updateLayout()
  }

  async reportLocation(): Promise<Location | undefined> {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    if (this.destroyed) return
    this.manager.flushLayout()
    const location = this.manager.currentLocation()
    if (!location.length) throw new Error('No visible page after navigation')
    let start = location[0]!
    let end = location[location.length - 1]!

    let located: Location = {
      start: {
        index: start.index,
        href: start.href,
        cfi: start.mapping!.start,
        displayed: {
          page: start.pages[0] || 1,
          total: start.totalPages,
          slot: start.startSlot,
        },
      },
      end: {
        index: end.index,
        href: end.href,
        cfi: end.mapping!.end,
        displayed: {
          page: end.pages[end.pages.length - 1] || 1,
          total: end.totalPages,
          slot: end.endSlot,
        },
      },
    }

    if (
      end.index === this.book.spine.last()!.index &&
      located.end.displayed.page >= located.end.displayed.total
    ) {
      located.atEnd = true
    }

    if (
      start.index === this.book.spine.first()!.index &&
      located.start.displayed.page === 1
    ) {
      located.atStart = true
    }

    return located
  }

  /**
   * Remove and Clean Up the Rendition
   */
  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    this.session.destroy()
    this.q.stop()
    this.manager?.destroy()
    this.annotations.destroy()
    for (const hook of Object.values(this.hooks)) hook.clear()
    this.removeAllListeners()
    this.manager = undefined!
    this.book = undefined!
    this.location = undefined
  }

  /**
   * Pass the events from a view's Contents
   * @private
   * @param  {Contents} view contents
   */
  passEvents(contents: Contents) {
    DOM_EVENTS.forEach((e) => {
      contents.on(e, (ev) => this.triggerViewEvent(ev, contents))
    })

    contents.on(EVENTS.CONTENTS.SELECTED, (e) =>
      this.triggerSelectedEvent(e, contents),
    )
  }

  /**
   * Emit events passed by a view
   * @private
   * @param  {event} e
   */
  triggerViewEvent(e: Event, contents: Contents) {
    this.emit(e.type as (typeof DOM_EVENTS)[number], e, contents)
  }

  /**
   * Emit a selection event's CFI Range passed from a a view
   * @private
   * @param  {string} cfirange
   */
  triggerSelectedEvent(cfirange: string, contents: Contents) {
    /**
     * Emit that a text selection has occurred
     * @event selected
     * @param {string} cfirange
     * @param {Contents} contents
     * @memberof Rendition
     */
    this.emit(EVENTS.RENDITION.SELECTED, cfirange, contents)
  }

  /**
   * Emit a markClicked event with the cfiRange and data from a mark
   * @private
   * @param  {EpubCFI} cfirange
   */
  triggerMarkEvent(
    cfiRange: string,
    data: AnnotationData,
    contents?: Contents,
  ) {
    /**
     * Emit that a mark was clicked
     * @event markClicked
     * @param {EpubCFI} cfirange
     * @param {object} data
     * @param {Contents} contents
     * @memberof Rendition
     */
    this.emit(EVENTS.RENDITION.MARK_CLICKED, cfiRange, data, contents)
  }

  /**
   * Hook to adjust images to fit in columns
   * @param  {Contents} contents
   * @private
   */
  adjustImages(contents: Contents) {
    if (this._layout.name === 'pre-paginated') {
      return
    }

    let computed = contents.window.getComputedStyle(contents.content, null)
    let height =
      (contents.content.offsetHeight -
        (parseFloat(computed.paddingTop) +
          parseFloat(computed.paddingBottom))) *
      0.95
    updateMediaMaxWidth(contents.content, this._layout, computed)

    contents.addStylesheetRules({
      img: {
        'max-width': mediaMaxWidthRule,
        'max-height': height + 'px' + '!important',
        'object-fit': 'contain',
        'page-break-inside': 'avoid',
        'break-inside': 'avoid',
        'box-sizing': 'border-box',
      },
      svg: {
        'max-width': mediaMaxWidthRule,
        'max-height': height + 'px' + '!important',
        'page-break-inside': 'avoid',
        'break-inside': 'avoid',
      },
    })

  }

  /**
   * Get the Contents object of each rendered view
   * @returns {Contents[]}
   */
  getContents() {
    return this.manager ? this.manager.getContents() : []
  }

  /**
   * Hook to handle link clicks in rendered content
   * @param  {Contents} contents
   * @private
   */
  handleLinks(contents: Contents) {
    if (contents) {
      contents.on(EVENTS.CONTENTS.LINK_CLICKED, (href, meta) => {
        if (meta && meta.external) {
          this.emit(EVENTS.RENDITION.EXTERNAL_LINK_CLICKED, href)
          return
        }

        this.emit('internalLinkClicked', this.book.path.relative(href))
      })
    }
  }
}

export { Rendition }
export default Rendition
