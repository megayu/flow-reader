import type Rendition from './rendition'
import type IframeView from './managers/views/iframe'
import EpubCFI from './epubcfi'

type Layer = 'saved' | 'search' | 'chapter'
export type AnnotationData = Record<string, unknown> & { layer?: Layer }
export type AnnotationCallback = (event: Event) => void
export type AnnotationStyles = Record<string, string | number>

interface Annotation {
  type: 'highlight' | 'underline'
  cfiRange: string
  data?: AnnotationData
  cb?: AnnotationCallback
  className?: string
  styles?: AnnotationStyles
}

function markKey(cfi: string, layer: Layer = 'saved') {
  return layer + ':' + cfi
}

// The registry owns descriptions only. Each view owns its DOM ranges and marks.
export default class Annotations {
  private bySection = new Map<number, Map<string, Annotation>>()
  private rendition?: Rendition

  constructor(rendition: Rendition) {
    this.rendition = rendition
    rendition.hooks.render.register(this.inject)
  }

  highlight(
    cfiRange: string,
    data?: AnnotationData,
    cb?: AnnotationCallback,
    className?: string,
    styles?: AnnotationStyles,
    range?: Range | null,
  ) {
    return this.add({ type: 'highlight', cfiRange, data, cb, className, styles }, range)
  }

  underline(
    cfiRange: string,
    data?: AnnotationData,
    cb?: AnnotationCallback,
    className?: string,
    styles?: AnnotationStyles,
  ) {
    return this.add({ type: 'underline', cfiRange, data, cb, className, styles })
  }

  /** Remeasures marks after a style change that moves text without resizing the view. */
  render() {
    for (const view of this.rendition?.session.getViews() ?? []) view.renderAnnotations()
  }

  private add(annotation: Annotation, range?: Range | null) {
    const { type, cfiRange, data } = annotation
    const index = new EpubCFI(cfiRange).spinePos
    const key = type + ':' + markKey(cfiRange, data?.layer)
    const entries = this.bySection.get(index) ?? new Map<string, Annotation>()
    for (const view of this.rendition?.session.getViews() ?? []) {
      if (view.index === index) this.attach(view, annotation, range)
    }
    entries.set(key, annotation)
    this.bySection.set(index, entries)
    return () => {
      if (entries.get(key) === annotation) this.remove(cfiRange, type, data?.layer)
    }
  }

  private attach(view: IframeView, annotation: Annotation, range?: Range | null) {
    const { type, cfiRange, data, cb, className, styles } = annotation
    if (type === 'highlight') {
      view.highlight(cfiRange, data, cb, className, styles, range, markKey(cfiRange, data?.layer))
    } else {
      view.underline(cfiRange, data, cb, className, styles)
    }
  }

  remove(cfi: string, type: Annotation['type'], layer?: Layer) {
    const index = new EpubCFI(cfi).spinePos
    const entries = this.bySection.get(index)
    const key = markKey(cfi, layer)
    if (!entries?.delete(type + ':' + key)) return
    if (!entries.size) this.bySection.delete(index)
    for (const view of this.rendition?.session.getViews() ?? []) {
      if (view.index !== index) continue
      if (type === 'highlight') view.unhighlight(key)
      else view.ununderline(cfi)
    }
  }

  updateHighlightStyles(cfi: string, styles: AnnotationStyles, bringToFront = false, layer?: Layer) {
    const key = markKey(cfi, layer)
    const annotation = this.bySection.get(new EpubCFI(cfi).spinePos)?.get('highlight:' + key)
    if (!annotation) return
    annotation.styles = { ...annotation.styles, ...styles }
    for (const view of this.rendition?.session.getViews() ?? []) {
      const mark = view.highlights[key]?.mark
      if (!mark?.element) continue
      Object.assign(mark.attributes, styles)
      for (const [name, value] of Object.entries(styles))
        mark.element.setAttribute(name, value)
      if (bringToFront) mark.element.parentNode!.appendChild(mark.element)
    }
  }

  batch<Result>(callback: () => Result) {
    if (!this.rendition) return
    const views = this.rendition.session.getViews()
    views.forEach((view) => view.beginAnnotationBatch())
    try {
      return callback()
    } finally {
      views.forEach((view) => view.endAnnotationBatch())
    }
  }

  private inject = (view: IframeView) => {
    const entries = this.bySection.get(view.index)
    if (!entries) return
    view.beginAnnotationBatch()
    try {
      for (const annotation of entries.values()) this.attach(view, annotation)
    } finally {
      view.endAnnotationBatch()
    }
  }

  destroy() {
    this.rendition?.hooks.render.deregister(this.inject)
    this.bySection.clear()
    this.rendition = undefined
  }
}
