import type Rendition from './rendition'
import type { Location, RenditionDisplayOptions } from './rendition'
import type Section from './section'
import type { ReaderSpread } from './managers/default'
import type { ViewSettings } from './managers/views/iframe'
import { EVENTS } from './utils/constants'

type PageSnapshot = Readonly<{ sectionIndex: number; pageIndex: number }>
export interface ReaderSnapshot {
  readonly requestId: number
  readonly location: Location
  readonly layout: Readonly<NonNullable<ReaderSession['layout']>>
  readonly pagination: Readonly<ReturnType<ReaderSession['paginationModel']>>
  readonly visibleSectionIndexes: readonly number[]
  readonly spread?: Readonly<{
    anchor: 'left' | 'right'
    exact: boolean
    left?: PageSnapshot
    right?: PageSnapshot
    endsAtSectionEnd: boolean
  }>
}

export interface ReaderOperation {
  readonly requestId: number
  readonly finished: Promise<ReaderSnapshot | undefined>
}

function pageSnapshot(page: ReaderSpread['left']) {
  return page && Object.freeze({ sectionIndex: page.section.index, pageIndex: page.pageIndex })
}

/** Application-facing operations. Manager state and layout sequencing stay inside the engine. */
export default class ReaderSession {
  private declare rendition: Rendition | undefined
  private requestId = 0
  private lastDisplay = 0
  constructor(rendition: Rendition) {
    this.rendition = rendition
  }

  get container() {
    return this.rendition?.manager?.container
  }
  get layout() {
    const layout = this.rendition?.manager?.layout
    if (!layout) return undefined
    return {
      name: layout.name,
      width: layout.width,
      height: layout.height,
      columnWidth: layout.columnWidth,
      pageWidth: layout.pageWidth,
      gap: layout.gap,
      divisor: layout.divisor,
    }
  }
  get currentSpread() {
    const spread = this.rendition?.manager?.currentReflowableSpread
    if (!spread) return undefined
    return {
      ...spread,
      left: spread.left && { ...spread.left },
      right: spread.right && { ...spread.right },
    }
  }
  get axis() {
    return this.rendition?.manager?.settings.axis
  }
  private captureSpread(location: Location): ReaderSnapshot['spread'] {
    if (!this.supportsSpreadNavigation()) return
    const spread = this.currentSpread
    if (!spread) return
    const { left, right } = spread
    const displayed = location?.end?.displayed
    const endsAtSectionEnd =
      Boolean(spread.endsAtSectionEnd) ||
      (typeof displayed?.page === 'number' &&
        typeof displayed.total === 'number' &&
        displayed.total > 0 &&
        displayed.page >= displayed.total)
    const rightFirst = this.paginationModel().spreadSlotOrder === 'right-first'
    const terminalSlot = endsAtSectionEnd
      ? rightFirst
        ? left
          ? 'left'
          : 'right'
        : right
          ? 'right'
          : 'left'
      : undefined
    const anchor =
      terminalSlot ??
      (spread.anchor === 'right' && right
        ? 'right'
        : spread.anchor === 'left' && left
          ? 'left'
          : left
            ? 'left'
            : 'right')
    if (!(anchor === 'right' ? right : left)) return
    return Object.freeze({
      anchor, exact: !endsAtSectionEnd, endsAtSectionEnd,
      left: pageSnapshot(left), right: pageSnapshot(right),
    })
  }
  paginationModel(): Partial<
    ReturnType<Rendition['manager']['paginationModel']>
  > {
    return this.rendition?.manager?.paginationModel() ?? {}
  }
  supportsSpreadNavigation() {
    return this.rendition?.manager?.canUseLogicalReflowableSpread() ?? false
  }
  getViews() {
    const views = this.rendition?.manager?.views
    return views ? views.all().slice() : []
  }
  getDisplayedViews() {
    return this.rendition?.manager?.views?.displayed() ?? []
  }
  currentView() {
    return this.rendition?.manager?.current() ?? this.getViews()[0]
  }
  viewForWindow(win: Window | null) {
    return this.getViews().find((view) => view.window === win)
  }
  viewportSize() {
    const manager = this.rendition?.manager
    return {
      width:
        manager?._stageSize?.width ??
        manager?.viewSettings?.width ??
        this.container?.getBoundingClientRect().width,
      height:
        manager?._stageSize?.height ??
        manager?.viewSettings?.height ??
        this.container?.getBoundingClientRect().height,
    }
  }
  setBeforeLayout(
    beforeLayout: ViewSettings['beforeLayout'],
    layoutStyleSignature?: string,
  ) {
    const manager = this.rendition?.manager
    if (!manager) return
    manager.viewSettings.beforeLayout = beforeLayout
    manager.viewSettings.layoutStyleSignature = layoutStyleSignature
  }
  invalidateLayout() {
    this.rendition?.manager?.resetReflowablePageState(true)
  }

  private operation({ update, move, replacesPosition }: {
    update?: (rendition: Rendition) => void
    move?: (rendition: Rendition) => unknown
    replacesPosition?: boolean
  }): ReaderOperation {
    const rendition = this.rendition
    if (!rendition) throw new Error('Reader session is closed')
    const requestId = ++this.requestId
    if (replacesPosition) this.lastDisplay = requestId
    const finished = rendition.q.enqueue(async () => {
      if (!this.rendition) return
      try {
        // A jump can replace an earlier destination, but must inherit edits and dimensions.
        update?.(rendition)
        if (requestId < this.lastDisplay) return
        if (move) await move(rendition)
        if (!this.rendition || requestId !== this.requestId) return
        // Keep preparation, layout and publication inside the same queue entry.
        const location = await rendition.reportLocation()
        if (!location || !this.rendition || requestId !== this.requestId) return
        return this.commit(rendition, requestId, location)
      } catch (error) {
        if (!this.rendition || requestId < this.lastDisplay) return
        rendition.emit(EVENTS.RENDITION.DISPLAY_ERROR, error)
        throw error
      }
    }).then((result) => result || undefined)
    return { requestId, finished }
  }

  private commit(rendition: Rendition, requestId: number, location: Location): ReaderSnapshot {
    const manager = rendition.manager
    for (const point of [location.start, location.end]) {
      Object.freeze(point.displayed)
      Object.freeze(point)
    }
    const spread = this.captureSpread(location)
    const indexes = new Set<number>()
    if (spread?.left) indexes.add(spread.left.sectionIndex)
    if (spread?.right) indexes.add(spread.right.sectionIndex)
    indexes.add(location.start.index)
    indexes.add(location.end.index)
    const snapshot = Object.freeze({
      requestId,
      location: Object.freeze(location),
      layout: Object.freeze(this.layout!),
      pagination: Object.freeze(this.paginationModel()),
      spread,
      visibleSectionIndexes: Object.freeze([...indexes]),
    })
    rendition.book.resources.imageResources?.commitDisplayedViews(manager.views.all())
    rendition.location = location
    rendition.emit(EVENTS.RENDITION.RELOCATED, location, { requestId })
    return snapshot
  }

  display(target?: string | number, options?: RenditionDisplayOptions) {
    return this.operation({ move: (r) => r.display(target, options), replacesPosition: true })
  }
  next() {
    return this.operation({ move: (r) => r.manager.next() })
  }
  prev() {
    return this.operation({ move: (r) => r.manager.prev() })
  }
  restoreSpread(spread: ReaderSpread) {
    return this.operation({ move: (r) => r.manager.renderReflowableSpread(spread), replacesPosition: true })
  }
  resize(width: number, height: number, target?: string, spread?: ReaderSpread) {
    return this.operation({
      update(r) {
        r.settings.width = width
        r.settings.height = height
        r.manager.resize(width, height)
      },
      move: (r) => spread ? r.manager.renderReflowableSpread(spread) : r.display(target),
      replacesPosition: true,
    })
  }
  refreshSection(section: Section) {
    return this.operation({ update: (r) => r.manager.refreshSection(section) })
  }
  sectionLayoutKey(section: Section) {
    return this.rendition?.manager?.sectionMeasurements.layoutKey(section)
  }
  pageForTarget(section: Section, target?: string) {
    return (
      this.rendition?.manager?.reflowablePageForTarget(section, target) ??
      Promise.resolve(undefined)
    )
  }
  isTargetOnCurrentPage(section: Section, target: string) {
    return this.rendition?.manager?.isTargetOnCurrentPage(section, target)
  }
  findInDisplayedSection(section: Section, query: string, signal: AbortSignal) {
    return (
      this.rendition?.manager?.findInDisplayedSection(section, query, signal) ??
      Promise.resolve([])
    )
  }
  firstSpreadPage(spread: ReaderSpread) {
    return this.rendition?.manager?.reflowableSpreadEarlierPage(spread)
  }
  scrollHorizontalByReadingDirection(delta: number, silent?: boolean) {
    return (
      this.rendition?.manager?.scrollHorizontalByReadingDirection(
        delta,
        silent,
      ) ?? false
    )
  }
  destroy() {
    this.rendition = undefined
    this.requestId++
  }
}
