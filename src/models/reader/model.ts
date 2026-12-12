import { proxy, ref, type Snapshot, snapshot, useSnapshot } from 'valtio'
import { shallow } from 'zustand/shallow'

import type { Book, Contents, Location, Rendition } from '@flow/epub-engine'
import ePub, { BACKGROUND_EXPIRY_MS } from '@flow/epub-engine'
import type Navigation from '@flow/epub-engine/navigation'
import type { NavItem } from '@flow/epub-engine/navigation'
import type { ReaderOperation, ReaderView, RenditionSpread } from '@flow/epub-engine/rendition'
import epubRequest from '@flow/epub-engine/request'
import type Section from '@flow/epub-engine/section'
import { type AnnotationColor, createAnnotationSpine } from '@/annotation'
import { getBookDisplayTitle } from '@/book'
import { IS_SERVER } from '@/env'
import { openSupportedExternalUrl } from '@/externalLink'
import { normalizeHrefPath, safeDecodeHref, sameHref, sameNormalizedHref } from '@/noteLinks'
import {
  type BookTypographyOverrides,
  FONT_SIZE_MAX,
  FONT_SIZE_MIN,
  originalTypography,
  resolveTypographyValue,
  type TypographyConfiguration,
} from '@/reader/configuration'
import { setEpubBackgroundImagesHidden } from '@/reader/epubPageBackground'
import { applyEpubTextPalette, createEpubTextPalette } from '@/reader/epubTextColor'
import { emitReaderOpenError, type ReaderOpenErrorStage } from '@/reader/errorEvents'
import { resolveBookSpreadPolicy } from '@/reader/spreadPolicy'
import { getTypographyDefaults, isRecentReadingEnabled, loadSettings, useAppStore } from '@/state'
import {
  type BookImageIndexEntry,
  type BookModeSwitchResolution,
  type BookModeSwitchResult,
  type BookReaderPreparation,
  type BookRecord,
  type BookSearchResult,
  type BookTextReplaceTarget,
  cleanupExternalBook,
  db,
  type ReadingMetrics,
  type ReadingSpreadRecord,
} from '@/storage'
import { type BodyTextDetectionCache, defaultStyle, getBodyTypographyBaseline } from '@/styles'

import { dfs, type INode } from '../tree'

import { BookLayoutTransactionController } from './layoutTransaction'
import { BookNavigationController, displayFromSelector, displayImage, pageIndexForCfi } from './navigation'
import {
  calculateReadingPercentage,
  fallbackReadingPercentage,
  type HeaderPathItem,
  hydrateReflowableSpread,
  type LocationRequestIntent,
  mergeConfigurationWithSpread,
  type PaginationSnapshot,
  type RelocatedEventMeta,
  readingSpreadSectionIndexes,
  type SectionNavAnchorEntry,
  type SectionNavEntry,
  type SectionNavIndex,
  snapshotReflowableSpread,
} from './pagination'
import type { BookPersistenceHost } from './persistence'
import { BookPersistenceController } from './persistence'
import { BookSearchController, displaySearchResult, searchBook } from './search'

export type { HeaderPathItem, PaginationSnapshot } from './pagination'
export { readingOrderStartSectionIndex } from './pagination'

const RETURN_LOCATION_LIMIT = 50

interface ReturnLocation {
  target: string
  spread?: ReadingSpreadRecord
}

function updateIndex<T>(array: readonly T[], deletedItemIndex: number) {
  return Math.min(deletedItemIndex, array.length - 1)
}

function splitHrefTarget(href: string | undefined) {
  const [path = '', hash] = href?.split('#') ?? []
  return { hash, path }
}

function appendUrlQuery(url: string, name: string, value: string | number) {
  if (/^(?:blob|data|javascript):/i.test(url)) return url

  const hashIndex = url.indexOf('#')
  const base = hashIndex >= 0 ? url.slice(0, hashIndex) : url
  const hash = hashIndex >= 0 ? url.slice(hashIndex) : ''
  const joiner = base.includes('?') ? '&' : '?'

  return `${base}${joiner}${name}=${encodeURIComponent(String(value))}${hash}`
}

function documentBody(document: Document) {
  return document.body ?? document.getElementsByTagName('body')[0] ?? document.documentElement
}

function patchTextNode(textNode: Text | undefined, target: BookTextReplaceTarget, oldText: string, newText: string) {
  if (!textNode?.isConnected) return false
  const text = textNode.textContent ?? ''
  if (text !== target.textNodeText) return false
  if (text.slice(target.startOffset, target.endOffset) !== oldText) {
    return false
  }

  const parent = textNode.parentElement
  const heading = parent?.closest('h1.flow-txt-volume, h2.flow-txt-chapter')
  const previousHeading = heading?.textContent?.trim()
  const updatedText = text.slice(0, target.startOffset) + newText + text.slice(target.endOffset)
  textNode.textContent = updatedText

  const title = parent?.ownerDocument.querySelector('title')
  if (heading && title && title.textContent === previousHeading) {
    title.textContent = heading.textContent?.trim() ?? updatedText
  }
  return true
}

function generatedTxtHeadingText(document: Document | undefined) {
  return document?.querySelector<HTMLElement>('h1.flow-txt-volume, h2.flow-txt-chapter')?.textContent?.trim()
}

function matchingTextNodeInElement(element: Element | undefined, targetText: string) {
  if (!element) return undefined
  const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT)
  const matches: Text[] = []
  let current = walker.nextNode()
  while (current) {
    if ((current.textContent ?? '') === targetText) {
      matches.push(current as Text)
      if (matches.length > 1) return undefined
    }
    current = walker.nextNode()
  }
  return matches[0]
}

function patchDocumentTextNode(
  document: Document | undefined,
  target: BookTextReplaceTarget,
  oldText: string,
  newText: string,
  selectedTextNode?: Text,
) {
  const body = document && documentBody(document)
  const view = document?.defaultView ?? window
  if (!body || !view) return false

  if (selectedTextNode?.ownerDocument === document) {
    if (patchTextNode(selectedTextNode, target, oldText, newText)) return true
  }

  const generatedParagraphs = Array.from(
    body.querySelectorAll<HTMLElement>('[data-flow-body-text="true"] > p, p[data-flow-body-text="true"]'),
  )
  if (target.paragraphIndex !== undefined) {
    const paragraph = generatedParagraphs[target.paragraphIndex]
    const textNode = matchingTextNodeInElement(paragraph, target.textNodeText)
    if (patchTextNode(textNode, target, oldText, newText)) return true
    return false
  } else {
    const heading = body.querySelector<HTMLElement>('h1.flow-txt-volume, h2.flow-txt-chapter')
    const textNode = matchingTextNodeInElement(heading ?? undefined, target.textNodeText)
    if (patchTextNode(textNode, target, oldText, newText)) return true

    if (heading) return false
  }

  const walker = document.createTreeWalker(body, view.NodeFilter.SHOW_TEXT)
  let textNodeIndex = 0
  let current = walker.nextNode()
  while (current) {
    if (textNodeIndex === target.textNodeIndex) {
      return patchTextNode(current as Text, target, oldText, newText)
    }

    textNodeIndex += 1
    current = walker.nextNode()
  }

  return false
}

function markSectionRuntime(section: ISection | undefined) {
  return section ? ref(section) : section
}

function markSectionsRuntime(sections: ISection[]) {
  sections.forEach(markSectionRuntime)
  return ref(sections)
}

function markRuntimeObject<T extends object>(value: T) {
  return ref(value)
}

type RuntimeRef<T extends object> = T & {
  $$valtioSnapshot: T
}

function createRevisionedEpubRequest(getBook: () => Pick<BookRecord, 'sourceRevision' | 'revision'>) {
  return (url: string, type?: string | null, withCredentials?: boolean, headers?: Record<string, string>) => {
    const { sourceRevision, revision } = getBook()
    const requestUrl =
      sourceRevision || revision ? appendUrlQuery(url, 'flowRevision', `${sourceRevision ?? 0}.${revision ?? 0}`) : url
    return epubRequest(requestUrl, type, withCredentials, headers)
  }
}

const SECTION_DOCUMENT_HIGH_WATERMARK = 48
const SECTION_DOCUMENT_LOW_WATERMARK = 32
const BACKGROUND_SECTION_DOCUMENT_LIMIT = 4
const SECTION_DOCUMENT_TRIM_DELAY_MS = 5000

function compareDefinition(d1: string, d2: string) {
  return d1.toLowerCase() === d2.toLowerCase()
}

export interface INavItem extends NavItem, Omit<INode, 'id' | 'subitems'> {
  subitems: INavItem[]
}

export interface ISection extends Section {
  readonly $$valtioSnapshot: ISection
  images: BookImageIndexEntry[]
  navitem?: INavItem
}

export interface BookOverlayState {
  annotations: BookRecord['annotations']
  definitions: BookRecord['definitions']
}

export type BookBeforeLayout = (contents?: Contents, view?: ReaderView) => void

export type BookTypographyConfiguration = NonNullable<BookRecord['configuration']>['typography']

// Frame Windows are runtime-only: the non-enumerable identity and prototype
// accessors keep host objects out of Valtio's enumerable snapshots.
const frameRuntimeIdentity = Symbol('bookTabFrameRuntime')
const frameWindowsByRuntime = new WeakMap<object, readonly Window[]>()
const pendingImportedBooksByRuntime = new WeakMap<object, BookRecord>()

function getFrameRuntimeIdentity(tab: BookTab) {
  return (tab as unknown as { [frameRuntimeIdentity]: object })[frameRuntimeIdentity]
}

export function getBookTabFrameWindows(tab: BookTab): readonly Window[] {
  return frameWindowsByRuntime.get(getFrameRuntimeIdentity(tab)) ?? []
}

export class BookTab {
  readonly id: string
  epub?: RuntimeRef<Book>
  get iframe(): Window | undefined {
    return frameWindowsByRuntime.get(getFrameRuntimeIdentity(this))?.[0]
  }
  get iframes(): readonly Window[] {
    return frameWindowsByRuntime.get(getFrameRuntimeIdentity(this)) ?? []
  }
  rendition?: RuntimeRef<Rendition>
  nav?: RuntimeRef<Navigation>
  tocSearchKeyword?: string
  locationsToReturn: ReturnLocation[] = []
  section?: ISection
  sections?: ISection[]
  readingMetrics?: ReadingMetrics
  visibleSections: ISection[] = []
  visibleSectionIndexes: number[] = []
  results?: BookSearchResult[]
  searchFailed = false
  activeResultID?: string
  bodyTextCache: BodyTextDetectionCache = ref(new Map())
  overlayState: BookOverlayState = {
    annotations: [],
    definitions: [],
  }
  typographyConfiguration: BookTypographyConfiguration
  // Captured at open and refreshed only when this tab explicitly applies global defaults.
  typographyDefaults: Readonly<TypographyConfiguration>
  paginationSnapshot?: PaginationSnapshot
  rendered = false
  turning = false
  layoutVersion = 0
  viewVersion = 0
  paginationVersion = 0
  overlayVersion = 0
  active = false
  private sectionInfoPromises = new Map<number, Promise<void>>()
  private readerOpening?: Promise<BookReaderPreparation>
  private readerResourceOpen = false
  private destroyPromise?: Promise<void>
  private readonly navigation = ref(new BookNavigationController())
  private readonly searchController = ref(new BookSearchController())
  renderGeneration = 0
  private sectionNavIndex?: SectionNavIndex
  private currentSpreadState?: ReadingSpreadRecord
  preferredSectionIndex?: number
  allowLocationJump = false
  navigationDirection?: -1 | 1
  relayoutAnchorSectionIndexes?: number[]
  private acceptedLocationRequests = new Map<number, LocationRequestIntent>()
  private runtimeAnchorCfi?: string
  runtimeSpreadAnchor?: ReadingSpreadRecord
  contentReloadTarget?: string
  private pendingDeepLinkTarget?: string
  private deepLinkNavigationPromise?: Promise<void>
  private initialPositionPromise?: Promise<void>
  private spreadAnchorsByLayout = new Map<string, ReadingSpreadRecord>()
  private navRefreshGeneration = 0
  private readonly layoutTransactions = ref(new BookLayoutTransactionController())
  private readonly persistence = ref(new BookPersistenceController())
  private sectionDocumentAccessSeq = 0
  private sectionDocumentAccess = new Map<number, number>()
  private pendingSectionInfoIndexes = new Set<number>()
  private sectionDocumentTrimTimer?: ReturnType<typeof setTimeout>
  private backgroundExpiryTimer?: ReturnType<typeof setTimeout>
  private backgroundSince?: number
  rejectedLocationEventCount = 0

  get container() {
    return this?.rendition?.session?.container as HTMLDivElement | undefined
  }

  get isScrolledDocument() {
    return this.rendition?.settings.globalLayoutProperties?.flow === 'scrolled-doc'
  }

  currentLocation?: Location
  get location() {
    return this.currentLocation
  }
  get locationToReturn() {
    return this.locationsToReturn[this.locationsToReturn.length - 1]
  }

  private sectionForDisplayTarget(target?: string) {
    if (!target) return

    try {
      return this.epub?.spine?.get(target) as ISection | undefined
    } catch (_error) {
      // Invalid CFIs are ignored so callers can fall back to the current flow.
    }
  }

  private locationAnchorCfi(location = this.currentLocation) {
    return location?.start.cfi
  }

  private currentAnchorCfi() {
    if (this.sectionForDisplayTarget(this.runtimeAnchorCfi)) {
      return this.runtimeAnchorCfi
    }

    return this.locationAnchorCfi()
  }

  targetIsInCurrentLocation(target: string, preferredSection?: ISection) {
    const location = this.currentLocation
    if (!location) return false

    const section = preferredSection ?? this.sectionForDisplayTarget(target)
    if (section && target === section.href) {
      return [location.start, location.end].some(
        (point) => point.index === section.index && point.displayed?.page === 1,
      )
    }

    const compare = this.rendition?.epubcfi?.compare
    if (!compare) return false

    try {
      const startComparison = compare(target, location.start.cfi)
      const endComparison = compare(target, location.end.cfi)
      const collapsedLocation = compare(location.start.cfi, location.end.cfi) === 0

      // A paginated location's end CFI is the boundary at the start of the
      // following page, so only a collapsed location includes that endpoint.
      return startComparison >= 0 && (collapsedLocation ? endComparison === 0 : endComparison < 0)
    } catch {
      return false
    }
  }

  committedDisplayTarget() {
    const target = this.currentAnchorCfi()
    return this.sectionForDisplayTarget(target) ? target : undefined
  }

  private initialDisplayTarget() {
    const candidates = [this.currentAnchorCfi(), this.book.cfi, (this.epub?.spine?.get() as ISection | undefined)?.href]

    return candidates.find((target) => this.sectionForDisplayTarget(target))
  }

  getCurrentDisplayTarget() {
    return this.committedDisplayTarget()
  }

  waitForPendingNavigation() {
    return this.navigation.waitForPending()
  }

  waitForPendingLayout() {
    return this.layoutTransactions.waitForPending()
  }

  resizeRendition(width: number, height: number) {
    this.layoutTransactions.resize(this, width, height)
  }

  resolveDisplayTarget(target?: string, fallback: 'current' | 'initial' | false = 'current') {
    if (target && this.sectionForDisplayTarget(target)) return target
    if (target && /^\d*\.?\d+$/.test(target)) return target

    if (fallback === 'current') return this.committedDisplayTarget()
    if (fallback === 'initial') return this.initialDisplayTarget()
  }

  private async displayResolvedTarget(
    target?: string,
    {
      alignTargetAsSpreadStart = false,
      anchorCfi,
      preferredSection,
      restoredSpread,
      returnable = true,
    }: {
      alignTargetAsSpreadStart?: boolean
      anchorCfi?: string
      preferredSection?: ISection
      restoredSpread?: ReadingSpreadRecord
      returnable?: boolean
    } = {},
  ) {
    const generation = this.renderGeneration
    await this.navigation.enqueueDisplay(async () => {
      if (generation !== this.renderGeneration || !this.rendition) return

      const resolvedTarget = this.resolveDisplayTarget(target, target ? false : 'current')
      if (!resolvedTarget) return

      const resolvedSection = preferredSection ?? this.sectionForDisplayTarget(resolvedTarget)
      const session = this.rendition.session
      if (this.targetIsInCurrentLocation(anchorCfi ?? resolvedTarget, resolvedSection)) {
        // A spread's CFI bounds can encompass anchors on a different rendered page.
        if (!anchorCfi || !resolvedSection || session.isTargetOnCurrentPage(resolvedSection, resolvedTarget) !== false)
          return
      }

      const ownsTurning = !this.turning
      if (ownsTurning) this.turning = true
      try {
        this.preferredSectionIndex = resolvedSection?.index
        this.allowLocationJump = true
        this.navigationDirection = undefined
        this.relayoutAnchorSectionIndexes = undefined
        if (returnable) this.showPrevLocation()

        const spread = hydrateReflowableSpread(restoredSpread, this.sections, this.layoutStyleSignature)
        if (spread && session?.supportsSpreadNavigation()) {
          await this.commitReaderOperation(session.restoreSpread(spread), {
            anchorTarget: resolvedTarget,
            updateAnchor: true,
            userNavigation: true,
          })
          return
        }

        const display = this.rendition.session.display(resolvedTarget, {
          alignTargetAsSpreadStart,
        })
        await this.commitReaderOperation(display, {
          anchorTarget: resolvedTarget,
          updateAnchor: true,
          userNavigation: true,
        })
      } catch (error) {
        if (generation === this.renderGeneration) console.error(error)
      } finally {
        if (ownsTurning) this.turning = false
      }
    })
  }

  display(target?: string, returnable = true) {
    return this.displayResolvedTarget(target, { returnable })
  }

  async displayBookLink(target: string) {
    const hashIndex = target.indexOf('#')
    const section = this.sectionForDisplayTarget(target)
    if (hashIndex >= 0 && section) {
      return this.displayFromSelector(target.slice(hashIndex), section)
    }

    await this.displayResolvedTarget(target)
  }

  navigateFromDeepLink(cfi: string) {
    this.pendingDeepLinkTarget = cfi
    if (this.rendered) void this.displayPendingDeepLinkTarget().catch(console.error)
  }

  takePendingDeepLinkTarget() {
    const target = this.pendingDeepLinkTarget
    this.pendingDeepLinkTarget = undefined
    return target
  }

  async displayPendingDeepLinkTarget() {
    if (this.deepLinkNavigationPromise) return this.deepLinkNavigationPromise

    const operation = (async () => {
      while (this.rendered) {
        const target = this.takePendingDeepLinkTarget()
        if (!target) return
        await this.waitForPendingPositionTransactions()
        if (!this.rendered) return

        this.turning = true
        try {
          await this.displayResolvedTarget(target)
        } finally {
          this.turning = false
        }
      }
    })()
    this.deepLinkNavigationPromise = operation
    try {
      await operation
    } finally {
      if (this.deepLinkNavigationPromise === operation) this.deepLinkNavigationPromise = undefined
    }
  }

  private async waitForPendingPositionTransactions() {
    while (true) {
      const initialPosition = this.initialPositionPromise
      if (initialPosition) await initialPosition
      await this.navigation.waitForPending()
      await this.layoutTransactions.waitForPending()
      if (!this.initialPositionPromise && !this.navigation.pending) return
    }
  }

  async pageIndexForCfi(sectionIndex: number, cfi: string) {
    return pageIndexForCfi(this, sectionIndex, cfi)
  }
  async displayReflowableTarget(sectionIndex: number, cfi: string) {
    const section = this.sections?.find((s) => s.index === sectionIndex)
    await this.displayResolvedTarget(cfi, {
      preferredSection: section,
      returnable: false,
    })
  }
  async displaySectionStart(section: ISection, returnable = false) {
    return this.displayTarget(section, undefined, {
      alignTargetAsSpreadStart: true,
      returnable,
    })
  }
  async displayTarget(
    section: ISection,
    target?: string,
    {
      returnable = false,
      ...options
    }: { alignTargetAsSpreadStart?: boolean; anchorCfi?: string; returnable?: boolean } = {},
  ) {
    await this.displayResolvedTarget(target?.startsWith('#') ? `${section.href}${target}` : (target ?? section.href), {
      ...options,
      preferredSection: section,
      returnable,
    })
  }

  displayFromSelector(selector: string, section: ISection, options?: { alignTargetAsSpreadStart?: boolean }) {
    return displayFromSelector(this, selector, section, options)
  }

  async displayImage(section: ISection, src: string, index: number, returnable = true) {
    return displayImage(this, section, src, index, returnable)
  }

  displaySearchResult(result: BookSearchResult, occurrence: number, keyword: string) {
    return displaySearchResult(this, result, occurrence, keyword)
  }

  async prev() {
    return this.navigation.turnPage(this, -1)
  }
  async next() {
    return this.navigation.turnPage(this, 1)
  }
  prevSection() {
    return this.navigation.navigateSection(this, -1)
  }
  nextSection() {
    return this.navigation.navigateSection(this, 1)
  }

  private replaceBookContent(book: BookRecord) {
    // Keep live tab state, including changes since a background import was queued.
    this.book = {
      ...book,
      annotations: this.book.annotations,
      cfi: this.book.cfi,
      configuration: this.book.configuration,
      definitions: this.book.definitions,
      lastReadAt: this.book.lastReadAt,
      percentage: this.book.percentage,
    }
    this.overlayState = {
      annotations: this.book.annotations,
      definitions: this.book.definitions,
    }
    this.typographyConfiguration = this.book.configuration?.typography
  }

  private applyBookUpdate(book: BookRecord, changes: Partial<BookRecord>) {
    this.book = book
    if ('annotations' in changes || 'definitions' in changes) {
      this.overlayState = {
        annotations: changes.annotations ?? this.overlayState.annotations,
        definitions: changes.definitions ?? this.overlayState.definitions,
      }
    }
    if ('configuration' in changes) {
      const typography = changes.configuration?.typography
      if (typography !== this.typographyConfiguration) {
        this.typographyConfiguration = typography
      }
    }
  }

  private persistenceHost(): BookPersistenceHost {
    return {
      getBook: () => this.book,
      applyBookUpdate: (book, changes) => this.applyBookUpdate(book, changes),
      createCurrentPositionUpdate: () => this.createCurrentPositionUpdate(),
      waitForNavigation: () => this.navigation.pending,
    }
  }

  async reloadContent() {
    await this.persistence.persistCurrentState(this.persistenceHost())
    const target = this.getCurrentDisplayTarget()
    const book = await db.books.get(this.book.id)
    if (!book) throw new Error(`Book not found: ${this.book.id}`)
    if (this.destroyPromise) return
    this.reloadContentAfterEdit(book, target)
  }

  reloadContentAfterEdit(book: BookRecord, target?: string) {
    this.replaceBookContent(book)
    this.destroyRendering()
    this.contentReloadTarget = target
    this.bumpViewVersion()
  }

  refreshImportedBook(book: BookRecord) {
    const runtime = getFrameRuntimeIdentity(this)
    const currentBook = pendingImportedBooksByRuntime.get(runtime) ?? this.book
    const currentRevision = Math.max(currentBook.sourceRevision, currentBook.revision)
    const importedRevision = Math.max(book.sourceRevision, book.revision)
    if (importedRevision < currentRevision) return
    const contentChanged = book.sourceRevision !== currentBook.sourceRevision || book.revision !== currentBook.revision
    if (!contentChanged) {
      if (pendingImportedBooksByRuntime.has(runtime)) {
        pendingImportedBooksByRuntime.set(runtime, book)
      } else {
        this.replaceBookContent(book)
      }
      return
    }

    if (!this.active) {
      pendingImportedBooksByRuntime.set(runtime, book)
      return
    }

    pendingImportedBooksByRuntime.delete(runtime)
    this.reloadContentAfterEdit(book, this.getCurrentDisplayTarget())
  }

  private refreshPendingImportedBook() {
    const runtime = getFrameRuntimeIdentity(this)
    const book = pendingImportedBooksByRuntime.get(runtime)
    if (!book) return

    pendingImportedBooksByRuntime.delete(runtime)
    this.reloadContentAfterEdit(book, this.getCurrentDisplayTarget())
  }

  async promoteExternalBook(libraryBook: BookRecord) {
    if (this.book.scope !== 'external') return
    if (!this.book.sourceHash || this.book.sourceHash !== libraryBook.sourceHash) {
      return
    }

    const reloadTarget = this.getCurrentDisplayTarget()
    await this.persistence.persistCurrentState(this.persistenceHost())

    this.reloadContentAfterEdit({ ...libraryBook, scope: 'library' }, reloadTarget)
  }

  async applyRenderedTextEdit(book: BookRecord, patch: BookContentEditPatch) {
    const { target, oldText, newText, document: selectionDocument, textNode: selectionTextNode } = patch
    const session = this.rendition?.session
    const views = session?.getViews()
    const selectionView = selectionDocument?.defaultView ? this.viewForWindow(selectionDocument.defaultView) : undefined
    const view =
      selectionView ??
      views?.find(
        (view) =>
          view.section?.href &&
          (view.section.href === target.sectionHref || sameHref(view.section.href, target.sectionHref)),
      )
    if (!view) return false

    const frameDocuments = [selectionDocument, view.contents?.document, view.window?.document, view.document].filter(
      (document, index, documents): document is Document => {
        return !!document && documents.indexOf(document) === index
      },
    )
    const previousHeading =
      book.sourceFormat === 'txt' && target.paragraphIndex === undefined
        ? frameDocuments.map(generatedTxtHeadingText).find((heading) => heading !== undefined)
        : undefined
    const patchedFrame = frameDocuments.some((document) =>
      patchDocumentTextNode(document, target, oldText, newText, selectionTextNode),
    )
    if (!patchedFrame) return false

    const sectionDocument = view.section.document
    if (sectionDocument && !frameDocuments.includes(sectionDocument)) {
      patchDocumentTextNode(sectionDocument, target, oldText, newText)
    }

    if (book.sourceFormat === 'txt' && target.paragraphIndex === undefined) {
      const updatedHeading = frameDocuments.map(generatedTxtHeadingText).find((heading) => heading !== undefined)
      const navItem = (view.section as ISection).navitem ?? this.mapSectionToNavItem(target.sectionHref)
      if (previousHeading && updatedHeading && navItem?.label === previousHeading) navItem.label = updatedHeading
      this.tocVersion++
    }

    this.replaceBookContent(book)
    this.annotationRange = undefined
    this.annotationCfi = undefined
    this.runtimeAnchorCfi = undefined
    this.runtimeSpreadAnchor = undefined
    this.spreadAnchorsByLayout.clear()
    try {
      await this.commitReaderOperation(session?.refreshSection(view.section), {
        updateAnchor: true,
      })
    } catch (error) {
      console.error(error)
    }
    this.invalidateEditedSection(view.section as ISection)
    this.bumpViewVersion()
    return true
  }

  private invalidateEditedSection(section: ISection) {
    const index = this.sectionInfoIndex(section)

    // Keep the patched document available to active-view consumers such as
    // definitions and repeated text edits. Clearing the render inputs still
    // forces Section.load() to fetch the new revision when the view is rebuilt.
    section.invalidateRender()
    if (index < 0) return

    this.sectionInfoPromises.delete(index)
    this.sectionDocumentAccess.delete(index)
    this.bodyTextCache.delete(String(index))
  }

  checkpointContentEdit() {
    return this.persistence.checkpointContentEdit(this.persistenceHost())
  }

  updateConfiguration(configuration: BookRecord['configuration']) {
    this.persistence.recordConfiguration(this.persistenceHost(), configuration)
  }

  updateTypography(changes: BookTypographyOverrides | 'global') {
    const previous = this.book.configuration?.typography
    const globalDefaults = getTypographyDefaults()
    const nextDefaults = changes === 'global' ? globalDefaults : { ...this.typographyDefaults }
    let typography: BookTypographyOverrides | undefined
    if (changes !== 'global') {
      const next = { ...previous }
      const applyField = <Key extends keyof TypographyConfiguration>(key: Key) => {
        const value = changes[key]
        const original = originalTypography[key]
        const segmented =
          key === 'spread' || key === 'pageAppearance' || key === 'textAlign' || key === 'backgroundImages'
        if (segmented || (original === null && value === undefined)) nextDefaults[key] = globalDefaults[key]
        const inherited =
          key === 'spread'
            ? resolveBookSpreadPolicy({
                applicationDefault: nextDefaults.spread,
                publicationSpread: this.book.metadata.spread,
              })
            : (nextDefaults[key] ?? original)
        const matchesDefault =
          key === 'pageAppearance' ? (value ?? undefined) === inherited : value !== null && value === inherited
        if (value === undefined || matchesDefault) delete next[key]
        else next[key] = value
      }
      for (const key of Object.keys(changes) as (keyof TypographyConfiguration)[]) applyField(key)
      typography = next
    }
    const defaultsChanged = !shallow(this.typographyDefaults, nextDefaults)
    const overridesChanged = !shallow(previous ?? {}, typography ?? {})
    if (defaultsChanged) this.typographyDefaults = nextDefaults
    if (overridesChanged) this.updateConfiguration({ ...this.book.configuration, typography })
    return defaultsChanged || overridesChanged
  }

  currentFontSize() {
    const configured = resolveTypographyValue(
      this.book.configuration?.typography?.fontSize,
      this.typographyDefaults.fontSize,
    )
    const size = Number.parseFloat(configured ?? '')
    return Number.isFinite(size) ? size : (getBodyTypographyBaseline(this.view?.contents).fontSize ?? 16)
  }

  stepFontSize(direction: -1 | 1, current = this.currentFontSize()) {
    if (
      !Number.isFinite(current) ||
      (direction < 0 && current <= FONT_SIZE_MIN) ||
      (direction > 0 && current >= FONT_SIZE_MAX)
    )
      return
    const next = direction > 0 ? Math.floor(current) + 1 : Math.ceil(current) - 1
    const size = Math.min(FONT_SIZE_MAX, Math.max(FONT_SIZE_MIN, next))
    this.updateTypography({ fontSize: `${size}px` })
    return size
  }

  private hasRecordedOpen = false

  recordOpened(force = false) {
    if (this.hasRecordedOpen && !force) return false
    this.hasRecordedOpen = true
    this.persistence.recordOpened(this.persistenceHost())
    return true
  }

  private createCurrentPositionUpdate(percentage?: number): Partial<BookRecord> | undefined {
    if (!this.currentLocation || !this.sections) return

    percentage ??= calculateReadingPercentage({
      location: this.currentLocation,
      readingMetrics: this.readingMetrics,
      sectionCount: this.sections.length,
      sectionAsPage: this.isScrolledDocument || this.rendition?.session?.layout?.name === 'pre-paginated',
    })

    const cfi = this.locationAnchorCfi(this.currentLocation)

    return {
      cfi,
      percentage,
      configuration: mergeConfigurationWithSpread(this.book.configuration, this.currentSpreadState),
    }
  }

  async flushForClose(onStateCaptured?: () => void) {
    return this.persistence.flushForClose(this.persistenceHost(), onStateCaptured)
  }

  prepareForAppClose() {
    return this.persistence.captureForAppClose(this.persistenceHost())
  }

  annotationRange?: Range
  annotationCfi?: string
  setAnnotationRange(cfi: string, target?: EventTarget | null) {
    const views = this.rendition?.session?.getViews() ?? []
    const targetNode = target && 'nodeType' in target ? (target as unknown as Node) : undefined
    const doc = target && 'ownerDocument' in target ? (target.ownerDocument as Document | undefined) : undefined
    // EPUB engine mark callbacks originate from SVG overlays beside the iframe.
    const targetView =
      (targetNode ? views.find((view) => view.element?.contains(targetNode)) : undefined) ??
      (doc?.defaultView ? this.viewForWindow(doc.defaultView) : undefined)
    const candidates = targetView ? [targetView] : [this.view, ...views]

    for (const view of [...new Set(candidates)]) {
      try {
        const range = view?.contents?.range(cfi)
        if (range) {
          this.annotationRange = ref(range)
          this.annotationCfi = cfi
          return true
        }
      } catch (_error) {
        // The CFI only resolves in the view that owns the annotation.
      }
    }

    return false
  }

  private bumpOverlayVersion() {
    this.overlayVersion++
  }

  private bumpViewVersion() {
    this.viewVersion++
    this.bumpOverlayVersion()
  }

  private commitPaginationSnapshot(location: Location, percentage?: number, activeSection = this.section) {
    const session = this.rendition?.session
    const divisor = session?.layout?.divisor
    const paginationModel = session?.paginationModel?.()

    this.paginationVersion++
    this.paginationSnapshot = {
      location,
      percentage,
      spreadDivisor: typeof divisor === 'number' && Number.isFinite(divisor) && divisor > 0 ? divisor : 1,
      writingMode: paginationModel?.writingMode,
      pageProgressionDirection: paginationModel?.pageProgressionDirection,
      spreadSlotOrder: paginationModel?.spreadSlotOrder,
      layoutVersion: this.layoutVersion,
      paginationVersion: this.paginationVersion,
      headerPath: this.snapshotHeaderPath(activeSection),
      visibleSectionIndexes: [...this.visibleSectionIndexes],
    }
  }

  markLayoutChanged() {
    this.layoutVersion++
  }

  async commitReaderOperation(operation: ReaderOperation | undefined, intent: LocationRequestIntent) {
    if (!operation) return
    const { requestId } = operation
    this.acceptedLocationRequests.set(requestId, intent)
    try {
      const location = await operation.finished
      if (location && this.acceptedLocationRequests.has(requestId)) {
        this.commitRelocatedLocation(location, { requestId })
      }
    } finally {
      this.acceptedLocationRequests.delete(requestId)
      reader.refreshImageResourceActivity()
    }
  }

  private consumeLocationEventIntent(meta?: RelocatedEventMeta) {
    const requestId = meta?.requestId

    if (typeof requestId === 'number') {
      const intent = this.acceptedLocationRequests.get(requestId)
      if (intent) {
        this.acceptedLocationRequests.delete(requestId)
        return intent
      }

      this.rejectedLocationEventCount++
      return
    }

    this.rejectedLocationEventCount++
  }

  private commitRelocatedLocation(loc: Location, meta?: RelocatedEventMeta) {
    const locationIntent = this.consumeLocationEventIntent(meta)
    if (!locationIntent) return

    this.syncFrames()
    let percentage = fallbackReadingPercentage(loc)
    const visibleSections = this.visibleSectionsForLocation(loc)
    const end = loc.end ?? loc.start
    const hasKnownEndSection = this.sections?.some((section) => section.href === end.href)

    if (this.sections && hasKnownEndSection) {
      percentage = calculateReadingPercentage({
        location: loc,
        readingMetrics: this.readingMetrics,
        sectionCount: this.sections.length,
        sectionAsPage: this.isScrolledDocument || this.rendition?.session?.layout?.name === 'pre-paginated',
      })
    }

    if (!this.shouldAcceptRelocatedLocation(percentage, visibleSections)) {
      this.rejectedLocationEventCount++
      return
    }

    const currentSpreadState = snapshotReflowableSpread(this.rendition?.session, this.layoutStyleSignature, loc)
    this.currentLocation = loc
    this.observeRecentReadingLocation(loc, locationIntent)
    this.currentSpreadState = currentSpreadState
    if (locationIntent.updateAnchor) {
      this.spreadAnchorsByLayout.clear()
      this.runtimeSpreadAnchor = currentSpreadState
    }
    this.rememberCurrentLayoutSpread(locationIntent.layoutKey, {
      replace: locationIntent.updateAnchor,
      spread: currentSpreadState,
    })
    const activeSection = this.commitVisibleSections(loc, visibleSections)
    this.updateRuntimeAnchorCfi(loc, locationIntent)

    if (this.sections) {
      if (hasKnownEndSection) {
        const start = loc.start
        const activeNavItem = activeSection ? activeSection.navitem : this.mapSectionToNavItem(start.href)
        this.expandNavPath(activeNavItem)
      }
      void this.refreshVisibleNavItems(loc, activeSection, ++this.navRefreshGeneration)

      // Unmatched end sections refresh navigation but must not persist fallback progress.
      if (hasKnownEndSection) {
        const positionUpdate = this.createCurrentPositionUpdate(percentage)
        if (positionUpdate) {
          this.persistence.recordPosition(this.persistenceHost(), positionUpdate)
        }
      }
    }

    this.commitPaginationSnapshot(loc, percentage, activeSection)
    this.clearLocationIntent()
    this.rendered = true
  }

  beginRecentReadingSession() {
    if (!isRecentReadingEnabled()) {
      db.recentBooks.cancelSession(this.book.id)
      return
    }
    const baselineCfi = this.rendered ? this.locationAnchorCfi() : undefined
    db.recentBooks.beginSession(this.book.id, baselineCfi)
  }

  private observeRecentReadingLocation(location: Location, intent: LocationRequestIntent) {
    if (!isRecentReadingEnabled()) {
      db.recentBooks.cancelSession(this.book.id)
      return
    }
    // Keep the session available for library promotion without consuming recent-book slots.
    if (this.book.scope !== 'library') return
    db.recentBooks.observePosition(this.book.id, this.locationAnchorCfi(location), intent.userNavigation === true)
  }

  private updateRuntimeAnchorCfi(location: Location, intent: LocationRequestIntent) {
    if (!intent.updateAnchor) return

    const anchor = this.sectionForDisplayTarget(intent.anchorTarget)
      ? intent.anchorTarget
      : this.locationAnchorCfi(location)
    if (this.sectionForDisplayTarget(anchor)) {
      this.runtimeAnchorCfi = anchor
    }
  }

  setActive(active: boolean) {
    this.active = active

    this.rendition?.session.setAutomaticResize(false)
    if (active) this.refreshPendingImportedBook()
  }

  define(def: string[]) {
    this.persistence.recordDefinitions(this.persistenceHost(), [...this.book.definitions, ...def])
    this.bumpOverlayVersion()
  }
  undefine(def: string) {
    const definitions = this.book.definitions.filter((d) => !compareDefinition(d, def))
    if (definitions.length === this.book.definitions.length) return

    this.persistence.recordDefinitions(this.persistenceHost(), definitions)
    this.bumpOverlayVersion()
  }
  isDefined(def: string) {
    return this.book.definitions.some((d) => compareDefinition(d, def))
  }

  rangeToCfi(range: Range) {
    const view = this.viewForRange(range)
    if (!view) throw new Error('No active view for selected range')

    return view.contents!.cfiFromRange(range)
  }
  putAnnotation(cfi: string, color: AnnotationColor, text: string, notes?: string, section = this.section) {
    const spine = section ?? this.section
    if (!spine) return Promise.resolve()

    const navitem = spine.navitem ?? this.mapSectionToNavItem(spine.href)
    if (navitem) spine.navitem = navitem
    const annotationSpine = createAnnotationSpine(spine)
    if (!annotationSpine) return Promise.resolve()

    const annotations = [...snapshot(this.book.annotations)]
    const i = annotations.findIndex((a) => a.cfi === cfi)
    const before = annotations[i]
    let annotation = before

    const now = Date.now()
    if (!annotation) {
      annotation = {
        cfi,
        spine: annotationSpine,
        createdAt: now,
        updatedAt: now,
        color,
        notes,
        text,
      }

      annotations.push(annotation)
    } else {
      annotation = {
        ...annotation,
        updatedAt: now,
        color,
        notes,
        text,
      }
      annotations.splice(i, 1, annotation)
    }

    this.bumpOverlayVersion()
    return this.persistence.recordAnnotation(this.persistenceHost(), before, annotation, annotations)
  }
  removeAnnotation(cfi: string) {
    const before = snapshot(this.book.annotations).find((annotation) => annotation.cfi === cfi)
    if (!before) return Promise.resolve()
    const annotations = snapshot(this.book.annotations).filter((annotation) => annotation.cfi !== cfi)

    this.bumpOverlayVersion()
    return this.persistence.recordAnnotation(this.persistenceHost(), before, undefined, annotations)
  }

  keyword = ''
  tocVersion = 0
  setKeyword(keyword: string) {
    this.searchController.setKeyword(this, keyword)
  }

  async searchKeywordImmediately(keyword: string) {
    await this.searchController.searchImmediately(this, keyword)
  }

  toggleNavItem(target: Pick<INavItem, 'id' | 'href'> & Partial<INavItem>) {
    const item = this.findNavItem(target)
    if (item) {
      item.expanded = !item.expanded
      this.tocVersion++
      return
    }

    if ('expanded' in target) {
      target.expanded = !target.expanded
      this.tocVersion++
    }
  }

  setNavExpanded(expanded: boolean) {
    let changed = false

    this.nav?.toc?.forEach((root) =>
      dfs(root as INavItem, (item) => {
        if (item.expanded === expanded) return
        item.expanded = expanded
        changed = true
      }),
    )

    if (changed) this.tocVersion++
  }

  findNavItem(target: Pick<INavItem, 'id' | 'href'>, nodes = this.nav?.toc): INavItem | undefined {
    if (!target.id && !target.href) return
    if (!nodes) return

    for (const item of nodes as INavItem[]) {
      if (target.id ? item.id === target.id : item.href === target.href) {
        return item
      }

      const child = this.findNavItem(target, item.subitems)
      if (child) return child
    }
  }

  toggleResult(id: string) {
    const item = this.results?.find((result) => result.id === id)
    if (item) item.expanded = !item.expanded
  }

  showPrevLocation(target = this.location?.start.cfi, spread = this.currentSpreadState) {
    if (!target) return

    if (this.locationsToReturn.length >= RETURN_LOCATION_LIMIT) {
      // Keep the origin at index 0 and make room before appending, so the
      // final history is always one origin plus at most 49 recent locations.
      this.locationsToReturn.splice(1, this.locationsToReturn.length - RETURN_LOCATION_LIMIT + 1)
    }
    this.locationsToReturn.push({
      target,
      ...(spread ? { spread } : {}),
    })
  }

  private displayReturnLocation(location: ReturnLocation) {
    void this.displayResolvedTarget(location.target, {
      restoredSpread: location.spread,
      returnable: false,
    })
  }

  returnToPreviousLocation() {
    const location = this.locationsToReturn.pop()
    if (!location) return false

    void this.displayReturnLocation(location)
    return true
  }

  returnToFirstLocation() {
    const location = this.locationsToReturn[0]
    if (!location) return false

    this.locationsToReturn = []
    void this.displayReturnLocation(location)
    return true
  }

  hidePrevLocation(all = true) {
    if (all) {
      this.locationsToReturn = []
    } else {
      this.locationsToReturn.pop()
    }
  }

  getSectionNavIndex(sections = this.sections) {
    if (!this.nav || !sections) return

    if (this.sectionNavIndex?.nav === this.nav && this.sectionNavIndex.sections === sections) {
      return this.sectionNavIndex
    }

    markSectionsRuntime(sections)

    const exactBySectionHref = new Map<string, INavItem>()
    const firstNavItemById = new Map<string, INavItem>()
    const entriesBySectionIndex = new Map<number, SectionNavEntry[]>()
    const entries: SectionNavIndex['entries'] = []
    let order = 0
    const normalizedSections = sections.map((section) => ({
      href: normalizeHrefPath(section.href),
      section,
    }))
    const sectionsByHref = new Map<string, ISection>()
    normalizedSections.forEach((entry) => {
      if (entry.href && !sectionsByHref.has(entry.href)) {
        sectionsByHref.set(entry.href, entry.section)
      }
    })

    const matchSection = (href: string | undefined) => {
      const normalizedHref = normalizeHrefPath(href)
      if (!normalizedHref) return

      return (
        sectionsByHref.get(normalizedHref) ??
        normalizedSections.find((entry) => sameNormalizedHref(entry.href, normalizedHref))?.section
      )
    }

    this.nav.toc.forEach((item) =>
      dfs(item as INavItem, (navItem) => {
        if (navItem.id && !firstNavItemById.has(navItem.id)) {
          firstNavItemById.set(navItem.id, navItem)
        }

        const matchedSection = matchSection(navItem.href)

        if (matchedSection) {
          const { hash, path } = splitHrefTarget(navItem.href)
          const entry = {
            href: path,
            hash,
            item: navItem,
            order,
            sectionIndex: matchedSection.index,
          }

          exactBySectionHref.set(matchedSection.href, exactBySectionHref.get(matchedSection.href) ?? navItem)
          entries.push(entry)

          const sectionEntries = entriesBySectionIndex.get(matchedSection.index) ?? []
          sectionEntries.push(entry)
          entriesBySectionIndex.set(matchedSection.index, sectionEntries)
        }

        order++
      }),
    )

    entries.sort((a, b) => a.sectionIndex - b.sectionIndex || a.order - b.order)
    const nextIndex = {
      anchorEntriesBySectionIndex: new Map(),
      anchorPromisesBySectionIndex: new Map(),
      entriesBySectionIndex,
      nav: this.nav,
      sections,
      exactBySectionHref,
      firstNavItemById,
      entries,
    }

    try {
      this.sectionNavIndex = markRuntimeObject(nextIndex)
      return nextIndex
    } catch (_error) {
      return nextIndex
    }
  }

  mapSectionToNavItem(sectionHref: string, sections = this.sections) {
    if (!sectionHref || !sections) return

    const index = this.getSectionNavIndex(sections)
    if (!index) return
    // An earlier suffix match takes precedence over a later literal match.
    let target: string | undefined
    const section = sections.find((candidate) => {
      if (candidate.href === sectionHref) return true
      target ??= normalizeHrefPath(sectionHref)
      return sameNormalizedHref(normalizeHrefPath(candidate.href), target)
    })
    if (!section) return

    const exact = index.exactBySectionHref.get(section.href)
    if (exact) return exact

    for (let i = index.entries.length - 1; i >= 0; i--) {
      const entry = index.entries[i]!
      if (entry.sectionIndex <= section.index) {
        return entry.item
      }
    }
  }

  private sectionHasMultipleNavItems(section: ISection | undefined) {
    if (!section) return false

    const entries = this.getSectionNavIndex()?.entriesBySectionIndex.get(section.index)
    return !!entries && entries.length > 1
  }

  private async navAnchorsForSection(section: ISection) {
    const index = this.getSectionNavIndex()
    const entries = index?.entriesBySectionIndex.get(section.index)
    if (!index || !entries || entries.length <= 1) return []

    const cached = index.anchorEntriesBySectionIndex.get(section.index)
    if (cached) return cached

    const pending = index.anchorPromisesBySectionIndex.get(section.index)
    if (pending) return pending

    const promise = this.createNavAnchorsForSection(section, entries)
    index.anchorPromisesBySectionIndex.set(section.index, promise)
    return promise
  }

  private async createNavAnchorsForSection(section: ISection, entries: SectionNavEntry[]) {
    await this.ensureSectionInfo(section)

    const anchors = entries.flatMap((entry) => {
      const element = this.findNavAnchorElement(section, entry.hash)
      if (!element) return []

      try {
        return [
          {
            ...entry,
            cfi: section.cfiFromElement(element),
          },
        ]
      } catch (_error) {
        return []
      }
    })

    anchors.sort((a, b) => this.compareCfi(a.cfi, b.cfi) || a.order - b.order)
    this.getSectionNavIndex()?.anchorEntriesBySectionIndex.set(section.index, anchors)
    return anchors
  }

  private findNavAnchorElement(section: ISection, hash: string | undefined) {
    const document = section.document
    if (!document) return

    if (!hash) return document.body
    const decoded = safeDecodeHref(hash)

    return document.getElementById(hash) ?? (decoded !== hash ? document.getElementById(decoded) : undefined)
  }

  compareCfi(a: string, b: string) {
    try {
      return this.rendition?.epubcfi?.compare(a, b) ?? 0
    } catch {
      return 0
    }
  }

  private navItemFromCachedSectionCfi(section: ISection | undefined, cfi: string | undefined) {
    if (!section || !cfi) return

    const anchors = this.getSectionNavIndex()?.anchorEntriesBySectionIndex.get(section.index)
    if (!anchors?.length) return

    return this.pickNavAnchorForCfi(anchors, cfi)?.item
  }

  private pickNavAnchorForCfi(anchors: SectionNavAnchorEntry[], cfi: string | undefined) {
    if (!cfi) return anchors[0]

    let selected = anchors[0]
    for (const anchor of anchors) {
      const comparison = this.compareCfi(anchor.cfi, cfi)
      if (comparison > 0) break
      if (selected && this.sameNavAnchorTarget(selected, anchor)) continue
      selected = anchor
    }

    return selected
  }

  private sameNavAnchorTarget(a: SectionNavAnchorEntry, b: SectionNavAnchorEntry) {
    return a.sectionIndex === b.sectionIndex && a.href === b.href && a.hash === b.hash
  }

  async navAnchorForLocationPoint(point: Pick<Location['start'], 'index' | 'href' | 'cfi'> | undefined) {
    const section = this.sectionFromLocationPoint(point)
    if (!section || !this.sectionHasMultipleNavItems(section)) return

    const anchors = await this.navAnchorsForSection(section)
    return this.pickNavAnchorForCfi(anchors, point?.cfi)
  }

  get currentHref() {
    return this.location?.start.href
  }

  sectionFromLocationPoint(point?: Pick<Location['start'], 'index' | 'href'>) {
    if (!point) return

    const indexed = this.sections?.[point.index]
    if (indexed && indexed.index === point.index) return indexed

    return (
      this.sections?.find((section) => section.index === point.index) ??
      this.sections?.find((section) => section.href === point.href) ??
      this.sections?.find((section) => sameHref(section.href, point.href))
    )
  }

  private visibleSectionsForLocation(location: Location) {
    const sections: ISection[] = []
    const seen = new Set<number>()
    const add = (section?: ISection) => {
      if (!section || seen.has(section.index)) return

      this.assignSectionNavItem(section)
      seen.add(section.index)
      sections.push(section)
    }

    const spread = this.rendition?.session?.currentSpread
    add(spread?.left?.section as ISection | undefined)
    add(spread?.right?.section as ISection | undefined)
    add(this.sectionFromLocationPoint(location.start))
    add(this.sectionFromLocationPoint(location.end))

    return sections
  }

  private commitVisibleSections(location: Location, visibleSections = this.visibleSectionsForLocation(location)) {
    this.visibleSections = markSectionsRuntime(visibleSections)
    this.visibleSectionIndexes = visibleSections.map((section) => section.index)

    const preferredSection =
      this.preferredSectionIndex === undefined
        ? undefined
        : visibleSections.find((section) => section.index === this.preferredSectionIndex)
    const activeSection =
      preferredSection ?? this.sectionFromLocationPoint(location.start) ?? visibleSections[0] ?? this.section

    if (activeSection) {
      if (!visibleSections.includes(activeSection)) {
        markSectionRuntime(activeSection)
        this.assignSectionNavItem(activeSection)
      }
      this.section = activeSection
    }

    return activeSection
  }

  private async refreshVisibleNavItems(location: Location, activeSection: ISection | undefined, generation: number) {
    if (!this.sections) return

    const [startAnchor, endAnchor] = await Promise.all([
      this.navAnchorForLocationPoint(location.start),
      this.navAnchorForLocationPoint(location.end),
    ])

    if (this.navRefreshGeneration !== generation) return

    if (activeSection && startAnchor?.item) {
      if (activeSection.navitem !== startAnchor.item) {
        activeSection.navitem = startAnchor.item
        this.tocVersion++
      }
    }

    ;[startAnchor?.item, endAnchor?.item].forEach((item) => {
      if (item) this.expandNavPath(item)
    })
  }

  private shouldAcceptRelocatedLocation(percentage: number | undefined, visibleSections: ISection[]) {
    if (this.relayoutAnchorSectionIndexes?.length) {
      const nextIndexes = new Set(visibleSections.map((section) => section.index))
      const stillAnchored = this.relayoutAnchorSectionIndexes.some((index) => nextIndexes.has(index))
      if (!stillAnchored) return false
    }

    if (this.isNavigationSectionProgressConsistent(visibleSections)) {
      return true
    }

    const currentPercentage = this.paginationSnapshot?.percentage
    if (
      !this.allowLocationJump &&
      typeof currentPercentage === 'number' &&
      Number.isFinite(currentPercentage) &&
      typeof percentage === 'number' &&
      Number.isFinite(percentage)
    ) {
      const delta = percentage - currentPercentage

      if (this.navigationDirection === 1 && delta < -0.01) return false
      if (this.navigationDirection === -1 && delta > 0.01) return false
      if (!this.navigationDirection && delta < -0.2) return false
    }

    return true
  }

  private isNavigationSectionProgressConsistent(visibleSections: ISection[]) {
    if (!this.navigationDirection) return false

    const nextIndexes = visibleSections.map((section) => section.index).filter((index) => typeof index === 'number')
    const currentIndexes = this.paginationSnapshot?.visibleSectionIndexes.length
      ? this.paginationSnapshot.visibleSectionIndexes
      : this.visibleSectionIndexes

    if (!nextIndexes.length || !currentIndexes.length) return false

    const nextMin = Math.min(...nextIndexes)
    const nextMax = Math.max(...nextIndexes)
    const currentMin = Math.min(...currentIndexes)
    const currentMax = Math.max(...currentIndexes)

    if (this.navigationDirection === 1) {
      return nextMax > currentMax && nextMin >= currentMin
    }

    return nextMin < currentMin && nextMax <= currentMax
  }

  private clearLocationIntent() {
    this.allowLocationJump = false
    this.navigationDirection = undefined
    this.relayoutAnchorSectionIndexes = undefined
  }

  get currentSection() {
    const index = this.location?.start.index
    return (
      this.sections?.find((s) => s.index === index) ??
      this.sections?.find((s) => s.href === this.currentHref) ??
      this.section
    )
  }

  get currentNavItem() {
    const currentSection = this.currentSection

    return (
      this.navItemFromCachedSectionCfi(currentSection, this.location?.start.cfi) ??
      currentSection?.navitem ??
      (this.currentHref ? this.mapSectionToNavItem(this.currentHref) : undefined)
    )
  }

  private sectionHeading(section = this.currentSection) {
    const heading = section?.document?.querySelector('h1, h2, h3, h4, h5, h6')
    return heading?.textContent?.trim()
  }

  get currentSectionHeading() {
    return this.sectionHeading()
  }

  getHeaderPath(section = this.currentSection) {
    const navItem = section?.navitem ?? (section?.href ? this.mapSectionToNavItem(section.href) : undefined)
    const path = this.getNavPath(navItem)
    const heading = this.sectionHeading(section)

    if (!heading) return path
    if (!path.length) return [{ id: heading, label: heading } as INavItem]

    const last = path[path.length - 1]
    if (last?.label === heading) return path

    return [
      ...path.slice(0, -1),
      {
        ...last,
        id: last?.id ?? heading,
        label: heading,
      } as INavItem,
    ]
  }

  private snapshotHeaderPath(section = this.currentSection): HeaderPathItem[] {
    return this.getHeaderPath(section).map((item) => ({
      id: item.id,
      href: item.href,
      label: item.label,
    }))
  }

  get view() {
    return this.rendition?.session.currentView()
  }

  viewForWindow(win: Window | null) {
    return this.rendition?.session.viewForWindow(win)
  }

  viewForRange(range: Range) {
    const doc = range.commonAncestorContainer.ownerDocument ?? (range.commonAncestorContainer as Document)

    return this.viewForWindow(doc.defaultView) ?? this.view
  }

  private replaceFrameWindows(windows: readonly Window[]) {
    const current = getBookTabFrameWindows(this)

    if (windows.length === current.length && windows.every((win, index) => current[index] === win)) {
      return false
    }

    if (windows.length) {
      frameWindowsByRuntime.set(getFrameRuntimeIdentity(this), windows)
    } else {
      frameWindowsByRuntime.delete(getFrameRuntimeIdentity(this))
    }
    this.bumpViewVersion()
    return true
  }

  sectionForRange(range: Range) {
    const section = this.viewForRange(range)?.section as ISection | undefined
    if (section) {
      this.assignSectionNavItem(section)
      return section
    }

    return this.section
  }

  syncFrames() {
    const views = this.rendition?.session?.getViews() ?? []
    const windows: Window[] = views.map((view) => view.window).filter((win): win is NonNullable<typeof win> => !!win)
    const current = getBookTabFrameWindows(this)

    if (windows.length === current.length && windows.every((win, index) => current[index] === win)) {
      return false
    }

    return this.replaceFrameWindows(windows)
  }

  destroy(onSaveFailure: () => void) {
    if (this.destroyPromise) return this.destroyPromise

    this.cancelBackgroundExpiry()
    this.epub?.resources?.imageResources?.destroy()
    this.searchController.cancel()
    this.renderGeneration++
    this.destroyPromise = this.destroyAfterFlush(onSaveFailure)
    return this.destroyPromise
  }

  private async destroyAfterFlush(onSaveFailure: () => void) {
    let renderingDestroyed = false
    let saved = false
    try {
      await this.flushForClose(() => {
        this.destroyRendering()
        renderingDestroyed = true
      })
      saved = true
    } finally {
      db.recentBooks.cancelSession(this.book.id)
      await this.readerOpening?.catch(() => undefined)
      if (!renderingDestroyed) this.destroyRendering()
      try {
        if (this.readerResourceOpen) {
          await db.files.closeReader(this.book.id)
          this.readerResourceOpen = false
        }
      } finally {
        if (!saved) {
          this.destroyPromise = undefined
          this.hasRecordedOpen = false
          onSaveFailure()
        } else if (this.book.scope === 'external') {
          await cleanupExternalBook(this.book.id).catch(console.error)
        }
      }
    }
  }

  private destroyRendering() {
    this.cancelBackgroundExpiry()
    this.layoutTransactions.invalidate()

    try {
      this.rendition?.destroy?.()
    } catch (error) {
      console.error(error)
    }

    try {
      this.epub?.destroy()
    } catch (error) {
      console.error(error)
    }

    this.epub = undefined
    this.replaceFrameWindows([])
    this.rendition = undefined
    this.section = undefined
    this.sections = undefined
    this.readingMetrics = undefined
    this.sectionNavIndex = undefined
    this.annotationRange = undefined
    this.annotationCfi = undefined
    this.visibleSections = []
    this.visibleSectionIndexes = []
    this.preferredSectionIndex = undefined
    this.runtimeAnchorCfi = undefined
    this.runtimeSpreadAnchor = undefined
    this.contentReloadTarget = undefined
    this.pendingDeepLinkTarget = undefined
    this.deepLinkNavigationPromise = undefined
    this.initialPositionPromise = undefined
    this.acceptedLocationRequests.clear()
    this.spreadAnchorsByLayout.clear()
    this.rendered = false
    this._el = undefined
    this.renderingEl = undefined
    if (this.sectionDocumentTrimTimer) {
      clearTimeout(this.sectionDocumentTrimTimer)
      this.sectionDocumentTrimTimer = undefined
    }
    this.sectionInfoPromises.clear()
    this.sectionDocumentAccess.clear()
    this.pendingSectionInfoIndexes.clear()
    this.bodyTextCache = ref(new Map())
  }

  getNavPath(navItem = this.currentNavItem) {
    const path: INavItem[] = []

    if (this.nav) {
      const seenItems = new Set<INavItem>()
      const seenIds = new Set<string>()
      while (navItem) {
        const itemId = navItem.id
        if (seenItems.has(navItem)) break
        seenItems.add(navItem)
        if (itemId) seenIds.add(itemId)

        path.unshift(navItem)
        const parentId = navItem.parent
        if (!parentId) {
          navItem = undefined
        } else {
          const firstParent = this.getSectionNavIndex()?.firstNavItemById.get(parentId)
          if (firstParent) {
            if (firstParent === navItem || (firstParent.id === navItem.id && firstParent.parent === navItem.parent)) {
              break
            }
            navItem = firstParent
          } else {
            const index = this.nav.tocById[parentId]!
            const parent = this.nav.getByIndex(parentId, index, this.nav.toc)
            if (parent?.id && seenIds.has(parent.id)) break
            navItem = parent
          }
        }
      }
    }

    return path
  }

  expandNavPath(navItem = this.currentNavItem) {
    const path = this.getNavPath(navItem)
    let changed = false

    path.slice(0, -1).forEach((item) => {
      if (!item.expanded) changed = true
      item.expanded = true
    })

    if (changed) this.tocVersion++
  }

  async search(keyword = this.keyword) {
    return searchBook(this, keyword)
  }

  private assignSectionNavItem(section: ISection, sections = this.sections) {
    const navitem = this.mapSectionToNavItem(section.href, sections)
    if (navitem) section.navitem = navitem
  }

  private assignSectionNavItems(sections = this.sections) {
    if (!this.nav || !sections) return

    const index = this.getSectionNavIndex(sections)
    if (!index) return

    const orderedSections = [...sections].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    let entryIndex = 0
    let nearestNavItem: INavItem | undefined

    orderedSections.forEach((section) => {
      const exact = index.exactBySectionHref.get(section.href)
      if (exact) {
        section.navitem = exact
        return
      }

      while (entryIndex < index.entries.length && index.entries[entryIndex]!.sectionIndex <= section.index) {
        nearestNavItem = index.entries[entryIndex]!.item
        entryIndex++
      }

      if (nearestNavItem) section.navitem = nearestNavItem
    })
  }

  private sectionInfoIndex(section: ISection) {
    return section.index ?? this.sections?.indexOf(section) ?? -1
  }

  private markSectionDocumentAccess(section: ISection) {
    if (!section.document?.documentElement) return

    const index = this.sectionInfoIndex(section)
    if (index < 0) return

    this.sectionDocumentAccess.set(index, ++this.sectionDocumentAccessSeq)
    this.scheduleSectionDocumentTrim()
  }

  private loadedSectionDocumentCount() {
    return this.sections?.filter((section) => !!section.document?.documentElement).length ?? 0
  }

  private protectedSectionDocumentIndexes() {
    const indexes = new Set<number>([...this.visibleSectionIndexes, ...this.pendingSectionInfoIndexes])

    if (this.section?.index !== undefined) {
      indexes.add(this.section.index)
    }

    const views = this.rendition?.session?.getViews() as Array<{ section?: ISection }> | undefined
    views?.forEach((view) => {
      if (view.section?.index !== undefined) {
        indexes.add(view.section.index)
      }
    })

    return indexes
  }

  private cancelBackgroundExpiry() {
    clearTimeout(this.backgroundExpiryTimer)
    this.backgroundExpiryTimer = undefined
    this.backgroundSince = undefined
  }

  updateResourceActivity(foreground: boolean, now: number) {
    if (!this.epub || this.destroyPromise) return
    this.epub.resources?.imageResources?.updateForeground(foreground, now)
    if (foreground) {
      if (this.backgroundSince !== undefined) this.cancelBackgroundExpiry()
      return
    }
    if (this.backgroundSince !== undefined) return
    this.backgroundSince = now
    const expire = () => {
      if (this.backgroundSince === undefined) return
      const current = Date.now()
      const remaining = this.backgroundSince + BACKGROUND_EXPIRY_MS + 1 - current
      if (remaining > 0) {
        this.backgroundExpiryTimer = setTimeout(expire, remaining)
        return
      }
      this.backgroundExpiryTimer = undefined
      this.epub?.resources?.imageResources?.updateForeground(false, current)
      this.trimSectionDocuments(BACKGROUND_SECTION_DOCUMENT_LIMIT, BACKGROUND_SECTION_DOCUMENT_LIMIT)
    }
    this.backgroundExpiryTimer = setTimeout(expire, BACKGROUND_EXPIRY_MS + 1)
  }

  private scheduleSectionDocumentTrim() {
    if (this.sectionDocumentTrimTimer) return
    if (this.loadedSectionDocumentCount() <= SECTION_DOCUMENT_HIGH_WATERMARK) {
      return
    }

    this.sectionDocumentTrimTimer = setTimeout(() => {
      this.sectionDocumentTrimTimer = undefined
      this.trimSectionDocuments()
    }, SECTION_DOCUMENT_TRIM_DELAY_MS)
  }

  private trimSectionDocuments(threshold = SECTION_DOCUMENT_HIGH_WATERMARK, limit = SECTION_DOCUMENT_LOW_WATERMARK) {
    const sections = this.sections
    if (!sections) return

    const loaded = sections.filter((section) => !!section.document?.documentElement)
    if (loaded.length <= threshold) return

    const protectedIndexes = this.protectedSectionDocumentIndexes()
    const candidates = loaded
      .filter((section) => !protectedIndexes.has(section.index))
      .sort((a, b) => (this.sectionDocumentAccess.get(a.index) ?? 0) - (this.sectionDocumentAccess.get(b.index) ?? 0))

    let loadedCount = loaded.length
    for (const section of candidates) {
      if (loadedCount <= limit) break

      try {
        section.unload()
      } catch (error) {
        console.error(error)
        continue
      }

      this.sectionInfoPromises.delete(section.index)
      this.sectionDocumentAccess.delete(section.index)
      this.bodyTextCache.delete(String(section.index))
      loadedCount -= 1
    }
  }

  async ensureSectionInfo(section: ISection) {
    if (!this.epub) return

    if (section.resourceAvailable === false || !section.url) {
      section.images = []
      return
    }

    if (section.document?.documentElement) {
      this.assignSectionNavItem(section)
      this.markSectionDocumentAccess(section)
      return
    }

    const index = this.sectionInfoIndex(section)
    const cached = this.sectionInfoPromises.get(index)
    if (cached) return cached

    if (index >= 0) this.pendingSectionInfoIndexes.add(index)
    let loaded = false
    const promise = Promise.resolve()
      .then(() => section.load(this.epub!.load.bind(this.epub)))
      .then(() => {
        loaded = true
        this.assignSectionNavItem(section)
        this.markSectionDocumentAccess(section)
      })
      .catch((error) => {
        console.error('Failed to load section info', error)
      })
      .finally(() => {
        if (index >= 0) {
          this.pendingSectionInfoIndexes.delete(index)
          if (!loaded) this.sectionInfoPromises.delete(index)
        }
      })

    if (index >= 0) this.sectionInfoPromises.set(index, promise)
    return promise
  }

  private _el?: HTMLDivElement
  private renderingEl?: HTMLDivElement
  onBeforeLayout?: BookBeforeLayout
  layoutStyleSignature?: string

  setBeforeLayout(beforeLayout?: BookBeforeLayout, layoutStyleSignature?: string) {
    if (beforeLayout) {
      this.onBeforeLayout = beforeLayout
    }
    if (layoutStyleSignature !== undefined) {
      this.layoutStyleSignature = layoutStyleSignature
    }

    const session = this.rendition?.session
    if (!session) return

    session.setBeforeLayout((contents, view) => {
      if (contents) contents.backgrounds.pageBackgroundPaint ??= {}
      this.onBeforeLayout?.(contents, view)
      // On reflowable pages the reader needs the author's colors to compute the theme palette.
      if (contents) contents.backgrounds.preserveAuthoredColors = view?.layout.name !== 'pre-paginated'
    }, this.layoutStyleSignature)
  }

  updateReaderBackgroundImages(frames = this.rendition?.getContents() ?? []) {
    const { zenTypographyOverrides } = useAppStore.getState()
    const backgroundImages =
      zenTypographyOverrides[this.id]?.backgroundImages ??
      this.typographyConfiguration?.backgroundImages ??
      this.typographyDefaults.backgroundImages
    const hide = backgroundImages === 'hide'
    for (const frame of frames) {
      if (!frame.destroyed) setEpubBackgroundImagesHidden(frame, hide)
    }
  }

  updateReaderTextColors(frames = this.rendition?.getContents() ?? []) {
    const palette = createEpubTextPalette(useAppStore.getState().settings.theme)
    for (const frame of frames) {
      if (!frame.destroyed) applyEpubTextPalette(frame, palette)
    }
  }

  resetLayoutPageState() {
    const session = this.rendition?.session
    if (!session) return

    session.invalidateLayout()
    this.markLayoutChanged()
  }

  layoutAnchorKey(width?: number, height?: number) {
    const session = this.rendition?.session
    const size = session?.viewportSize()
    const resolvedWidth = width ?? size?.width
    const resolvedHeight = height ?? size?.height

    if (!resolvedWidth || !resolvedHeight) return

    return [
      Math.round(resolvedWidth),
      Math.round(resolvedHeight),
      this.layoutStyleSignature ?? '',
      this.rendition?.settings.spread ?? '',
    ].join(':')
  }

  rememberCurrentLayoutSpread(
    key = this.layoutAnchorKey(),
    { replace = true, spread }: { replace?: boolean; spread?: ReadingSpreadRecord } = {},
  ) {
    if (!key) return
    if (!replace && this.spreadAnchorsByLayout.has(key)) return

    const currentSpread =
      spread ??
      snapshotReflowableSpread(
        this.rendition?.session,
        this.layoutStyleSignature,
        this.rendition?.location ?? this.currentLocation,
      )
    if (
      currentSpread &&
      this.visibleSectionIndexes.length &&
      !readingSpreadSectionIndexes(currentSpread).some((sectionIndex) =>
        this.visibleSectionIndexes.includes(sectionIndex),
      )
    ) {
      return
    }
    if (currentSpread) {
      this.spreadAnchorsByLayout.set(key, currentSpread)
    }
  }

  storedSpreadForLayout(width: number, height: number) {
    const key = this.layoutAnchorKey(width, height)
    if (!key) return

    return hydrateReflowableSpread(this.spreadAnchorsByLayout.get(key), this.sections, this.layoutStyleSignature)
  }

  relayoutCurrentView(target?: string) {
    return this.layoutTransactions.relayout(this, target)
  }

  private async displayInitialPosition() {
    await this.layoutTransactions.displayInitialPosition(this)
  }

  async render(
    el: HTMLDivElement,
    initialSpread?: RenditionSpread,
    beforeLayout?: BookBeforeLayout,
    layoutStyleSignature?: string,
  ) {
    this.setBeforeLayout(beforeLayout, layoutStyleSignature)
    if (el === this._el) return
    if (el === this.renderingEl) return
    if (el.getBoundingClientRect().width === 0) return

    const openStartedAt = performance.now()
    this.renderingEl = ref(el)
    const generation = ++this.renderGeneration
    const clearRendering = () => {
      if (el === this.renderingEl) this.renderingEl = undefined
    }

    let preparation: BookReaderPreparation
    const readerOpening = db.files.openReader(this.book.id)
    this.readerOpening = readerOpening
    try {
      preparation = await readerOpening
      this.readerResourceOpen = true
    } catch (error) {
      if (generation === this.renderGeneration) this.reportOpenError('source', error)
      clearRendering()
      return
    } finally {
      if (this.readerOpening === readerOpening) this.readerOpening = undefined
    }
    if (generation !== this.renderGeneration) {
      clearRendering()
      return
    }
    if (preparation.updatedBook) {
      this.replaceBookContent(preparation.updatedBook)
    }
    const { source } = preparation
    if (!source.url) {
      clearRendering()
      return
    }
    if (this.recordOpened()) this.beginRecentReadingSession()
    this.readingMetrics = source.readingMetrics ? markRuntimeObject(source.readingMetrics) : undefined

    let epub: RuntimeRef<Book>
    let openingBook: Book | undefined
    try {
      openingBook = ePub(
        source.mode === 'epub'
          ? undefined
          : {
              requestMethod: createRevisionedEpubRequest(() => this.book),
              containerRootUrl: source.rootUrl,
              imageCandidates: source.imageCandidates,
            },
      )
      await openingBook.open(source.url, source.mode === 'epub' ? 'epub' : undefined)
      epub = ref(openingBook)
      openingBook = undefined
    } catch (error) {
      try {
        openingBook?.destroy()
      } catch (destroyError) {
        console.error(destroyError)
      }
      if (generation === this.renderGeneration) this.reportOpenError('open', error)
      clearRendering()
      return
    }

    if (generation !== this.renderGeneration) {
      try {
        epub.destroy()
      } catch (error) {
        console.error(error)
      }
      clearRendering()
      return
    }

    if (el.getBoundingClientRect().width === 0) {
      try {
        epub.destroy()
      } catch (error) {
        console.error(error)
      }
      clearRendering()
      return
    }

    const initialRect = el.getBoundingClientRect()
    const initialWidth = Math.round(initialRect.width)
    const initialHeight = Math.round(initialRect.height)
    if (initialWidth <= 0 || initialHeight <= 0) {
      try {
        epub.destroy()
      } catch (error) {
        console.error(error)
      }
      clearRendering()
      return
    }

    let rendition: RuntimeRef<Rendition>
    try {
      rendition = ref(
        await epub.renderTo(el, {
          width: initialWidth,
          height: initialHeight,
        }),
      )
      rendition.session.setAutomaticResize(false)
    } catch (error) {
      if (generation === this.renderGeneration) this.reportOpenError('render', error)
      try {
        epub.destroy()
      } catch (destroyError) {
        console.error(destroyError)
      }
      clearRendering()
      return
    }

    if (generation !== this.renderGeneration) {
      try {
        rendition.destroy()
        epub.destroy()
      } catch (error) {
        console.error(error)
      }
      clearRendering()
      return
    }

    this.epub = epub
    reader.refreshImageResourceActivity([this])
    this.rendition = rendition
    this._el = ref(el)
    clearRendering()
    void this.epub.loaded.navigation
      .then((nav) => {
        if (generation !== this.renderGeneration) return
        const previousTocVersion = this.tocVersion
        this.nav = markRuntimeObject(nav)
        this.expandNavPath(this.currentNavItem)
        this.assignSectionNavItems()
        if (this.tocVersion === previousTocVersion) this.tocVersion++
      })
      .catch((error) => {
        if (generation === this.renderGeneration) this.reportOpenError('toc', error, false)
      })
    try {
      const spine = await this.epub.loaded.spine
      if (generation !== this.renderGeneration) return
      const sections = spine.spineItems as ISection[]
      sections.forEach((s) => {
        s.images ??= []
      })
      const runtimeSections = markSectionsRuntime(sections)
      this.assignSectionNavItems(sections)
      this.sections = runtimeSections
    } catch (error) {
      this.failCommittedRender(generation, 'spine', error)
      return
    }
    this.setBeforeLayout()
    this.rendition.themes.setDefaultRules(defaultStyle)
    this.rendition.hooks.content.register((contents) => {
      this.updateReaderTextColors([contents])
      this.updateReaderBackgroundImages([contents])
    })
    this.rendition.hooks.render.register(() => {
      this.syncFrames()
    })
    if (initialSpread) {
      this.rendition.spread(this.isScrolledDocument ? 'none' : initialSpread)
    }

    this.rendition.on('relocated', (loc: Location, meta?: RelocatedEventMeta) =>
      this.commitRelocatedLocation(loc, meta),
    )

    this.rendition.on('rendered', (renderedSection) => {
      const section = renderedSection as ISection
      markSectionRuntime(section)
      if (!this.section) this.section = section
      if (!this.visibleSections.length) {
        this.visibleSections = markSectionsRuntime([section])
        this.visibleSectionIndexes = [section.index]
      }
      void this.ensureSectionInfo(section)
      if (!this.syncFrames()) this.bumpViewVersion()
    })
    this.rendition.on('removed', () => {
      if (!this.syncFrames()) this.bumpViewVersion()
    })
    this.rendition.on('externalLinkClicked', (href: string) => {
      void openSupportedExternalUrl(href).catch((error) => {
        console.error(error)
      })
    })

    const initialPosition = this.displayInitialPosition()
    this.initialPositionPromise = initialPosition
    try {
      await initialPosition
    } catch (error) {
      this.failCommittedRender(generation, 'position', error)
      return
    } finally {
      if (this.initialPositionPromise === initialPosition) this.initialPositionPromise = undefined
    }
    if (generation !== this.renderGeneration) return
    const openDurationMs = performance.now() - openStartedAt
    this.rendition.on('displayerror', (error: unknown) => {
      if (generation === this.renderGeneration) this.reportOpenError('render', error, false)
    })
    await this.displayPendingDeepLinkTarget().catch((error) => {
      if (generation === this.renderGeneration) this.reportNavigationError(error)
    })
    if (generation === this.renderGeneration) return openDurationMs
  }

  private failCommittedRender(generation: number, stage: ReaderOpenErrorStage, error: unknown) {
    if (generation !== this.renderGeneration) return

    this.reportOpenError(stage, error)
    this.renderGeneration++
    this.destroyRendering()
  }

  reportNavigationError(error: unknown) {
    this.reportOpenError('navigation', error, false)
  }

  private reportOpenError(stage: ReaderOpenErrorStage, error: unknown, fatal = true) {
    console.error(error)
    emitReaderOpenError({
      bookId: this.book.id,
      bookTitle: getBookDisplayTitle(this.book),
      closeTab: fatal && !this.book.managed && this.book.sourceFormat === 'epub' && !this.book.editable,
      fatal,
      error,
      stage,
    })
  }

  constructor(public book: BookRecord) {
    this.id = book.id
    this.typographyDefaults = getTypographyDefaults()
    Object.defineProperty(this, frameRuntimeIdentity, {
      value: ref({}),
    })
    this.overlayState = {
      annotations: book.annotations,
      definitions: book.definitions,
    }
    this.typographyConfiguration = book.configuration?.typography
    this.persistence.initialize(book)
  }
}

interface BookContentEditPatch {
  target: BookTextReplaceTarget
  oldText: string
  newText: string
  document?: Document
  textNode?: Text
}

export function completeTabOpen(opening: BookTab | Promise<BookTab>, onOpened: () => void) {
  if (opening instanceof Promise) {
    void opening.then(onOpened).catch(console.error)
    return
  }

  onOpened()
}

export class Reader {
  paneTabs: BookTab[] = []
  tabs: BookTab[] = []
  selectedIndex = -1
  private closingBooks = new Map<string, Promise<BookTab>>()
  private switchingBooks = new Map<string, Promise<BookModeSwitchResult>>()
  private requestedForegroundBookId?: string
  private imageWindowFocused = true

  get focusedBookTab() {
    return this.tabs[this.selectedIndex]
  }

  getOpenBookIds() {
    return this.tabs.map((tab) => tab.book.id)
  }

  setImageWindowFocused(focused: boolean) {
    this.imageWindowFocused = focused
    this.refreshImageResourceActivity()
  }

  refreshImageResourceActivity(tabs: readonly BookTab[] = this.tabs) {
    if (!tabs.length) return
    const foreground =
      this.imageWindowFocused && !globalThis.document?.hidden && useAppStore.getState().viewMode === 'reader'
    const selected = foreground ? this.focusedBookTab : undefined
    const now = Date.now()
    for (const tab of tabs) tab.updateResourceActivity(tab === selected, now)
  }

  private setSelectedRuntimeActive(active: boolean) {
    this.focusedBookTab?.setActive(active)
  }

  private detachTab(index: number) {
    const previousSelectedIndex = this.selectedIndex
    const wasSelected = index === this.selectedIndex
    const [tab] = this.tabs.splice(index, 1)
    if (!tab) return

    const paneIndex = this.paneTabs.findIndex((item) => item.id === tab.id)
    if (paneIndex > -1) this.paneTabs.splice(paneIndex, 1)
    tab.setActive(false)
    if (wasSelected) {
      this.selectedIndex = updateIndex(this.tabs, index)
      this.setSelectedRuntimeActive(true)
    } else if (index < previousSelectedIndex) {
      this.selectedIndex = previousSelectedIndex - 1
    }
    return tab
  }

  private attachTab(tab: BookTab, activate: boolean) {
    if (!activate && this.selectedIndex >= 0) {
      this.tabs.push(tab)
      this.paneTabs.push(tab)
      tab.setActive(false)
      return tab
    }

    this.setSelectedRuntimeActive(false)
    this.selectedIndex += 1
    this.tabs.splice(this.selectedIndex, 0, tab)
    this.paneTabs.push(tab)
    tab.setActive(true)
    this.refreshImageResourceActivity()
    return tab
  }

  private findBookTab(bookId: string) {
    const tabIndex = this.tabs.findIndex((tab) => tab.book.id === bookId)
    if (tabIndex >= 0) return { tab: this.tabs[tabIndex]!, tabIndex }
  }

  private focusBookTab({ tab, tabIndex }: NonNullable<ReturnType<Reader['findBookTab']>>) {
    this.selectTab(tabIndex)
    return tab
  }

  selectTab(index: number) {
    if (index < 0 || index >= this.tabs.length) return
    this.requestedForegroundBookId = this.tabs[index]!.book.id
    if (index === this.selectedIndex) return

    this.setSelectedRuntimeActive(false)
    this.selectedIndex = index
    this.setSelectedRuntimeActive(true)
    this.refreshImageResourceActivity()
  }

  selectLastTab() {
    this.selectTab(this.tabs.length - 1)
  }

  selectAdjacentTab(delta: -1 | 1, loop = false) {
    if (!this.tabs.length) return

    let index = this.selectedIndex + delta

    if (loop) {
      index = (index + this.tabs.length) % this.tabs.length
    }

    this.selectTab(index)
  }

  moveTab(fromIndex: number, toIndex: number) {
    if (
      fromIndex < 0 ||
      fromIndex >= this.tabs.length ||
      toIndex < 0 ||
      toIndex >= this.tabs.length ||
      fromIndex === toIndex
    ) {
      return
    }

    const selectedTabId = this.focusedBookTab?.id
    const [tab] = this.tabs.splice(fromIndex, 1)
    if (!tab) return

    this.tabs.splice(toIndex, 0, tab)
    this.selectedIndex = this.tabs.findIndex((item) => item.id === selectedTabId)
  }

  moveSelectedTab(delta: -1 | 1) {
    const toIndex = this.selectedIndex + delta
    this.moveTab(this.selectedIndex, toIndex)
  }

  openBookFromLibrary(bookId: string, options?: { activate?: boolean }) {
    const activate = options?.activate !== false
    if (activate) this.requestedForegroundBookId = bookId
    if (activate && isRecentReadingEnabled()) db.recentBooks.record(bookId)

    const switching = this.switchingBooks.get(bookId)
    if (switching)
      return this.loadAndAddBookTab(
        bookId,
        switching.catch(() => undefined),
        activate,
      )

    const existing = this.findBookTab(bookId)
    if (existing) {
      if (!activate) return existing.tab

      const tab = this.focusBookTab(existing)
      tab.beginRecentReadingSession()
      tab.recordOpened(true)
      return tab
    }

    return this.loadAndAddBookTab(bookId, this.closingBooks.get(bookId), activate)
  }

  async openBookFromDeepLink(bookId: string, cfi?: string) {
    this.requestedForegroundBookId = bookId
    while (this.switchingBooks.has(bookId)) {
      await this.switchingBooks.get(bookId)?.catch(() => undefined)
    }
    const existing = this.findBookTab(bookId)
    let tab: BookTab
    if (existing) {
      tab = this.requestedForegroundBookId === bookId ? this.focusBookTab(existing) : existing.tab
      tab.beginRecentReadingSession()
      tab.recordOpened(true)
    } else {
      const book = await db.books.get(bookId)
      if (!book) return

      tab = await this.addRequestedTab(book, true)
    }

    if (tab.book.scope === 'library' && isRecentReadingEnabled()) db.recentBooks.record(bookId)
    if (cfi) tab.navigateFromDeepLink(cfi)
    return tab
  }

  addTab(book: BookRecord, options?: { activate?: boolean }): BookTab | Promise<BookTab> {
    const activate = options?.activate !== false
    if (activate) this.requestedForegroundBookId = book.id
    return this.addRequestedTab(book, activate)
  }

  private addRequestedTab(book: BookRecord, activate: boolean): BookTab | Promise<BookTab> {
    if (!IS_SERVER && !useAppStore.getState().settingsReady) {
      return loadSettings().then(() => this.addTabWithSettings(book, activate))
    }
    return this.addTabWithSettings(book, activate)
  }

  private addTabWithSettings(book: BookRecord, activate: boolean): BookTab | Promise<BookTab> {
    const bookId = book.id
    const switching = this.switchingBooks.get(bookId)
    if (switching)
      return this.loadAndAddBookTab(
        bookId,
        switching.catch(() => undefined),
        activate,
      )
    const existing = this.findBookTab(bookId)
    if (existing) {
      return activate && this.requestedForegroundBookId === bookId ? this.focusBookTab(existing) : existing.tab
    }

    const closingBook = this.closingBooks.get(bookId)
    if (closingBook) {
      return this.loadAndAddBookTab(bookId, closingBook, activate)
    }

    return this.attachTab(new BookTab(book), activate && this.requestedForegroundBookId === bookId)
  }

  private async loadAndAddBookTab(bookId: string, closingBook: Promise<unknown> | undefined, activate = true) {
    await closingBook

    const existing = this.findBookTab(bookId)
    if (existing) {
      return this.addRequestedTab(existing.tab.book, activate)
    }

    const book = await db.books.get(bookId)
    if (!book) throw new Error(`Book not found: ${bookId}`)

    return this.addRequestedTab(book, activate)
  }

  removeTab(index: number) {
    const tab = this.tabs[index]
    if (!tab) return Promise.resolve(undefined)

    const wasSelected = index === this.selectedIndex
    this.detachTab(index)
    if (wasSelected) this.refreshImageResourceActivity()
    return this.disposeDetachedTab(tab)
  }

  closeFocusedTab() {
    return this.removeTab(this.selectedIndex)
  }

  closeBookTab(bookId: string) {
    const located = this.findBookTab(bookId)
    if (located) return this.removeTab(located.tabIndex)
    return this.closingBooks.get(bookId) ?? Promise.resolve(undefined)
  }

  switchBookContentMode(bookId: string, editable: boolean, resolution?: BookModeSwitchResolution) {
    const pending = this.switchingBooks.get(bookId)
    if (pending) return pending

    // Publish the barrier before closing; all opening paths wait for the entire transaction.
    const switching = Promise.resolve()
      .then(async () => {
        const closed = await this.closeBookTab(bookId)
        // A prior failed close may have detached the tab without releasing native resources.
        if (!closed) await db.files.closeReader(bookId)
        return db.books.switchContentMode(bookId, editable, resolution)
      })
      .finally(() => {
        this.switchingBooks.delete(bookId)
      })
    this.switchingBooks.set(bookId, switching)
    return switching
  }

  async applyBookContentEdit(
    book: BookRecord,
    reloadTarget?: string,
    editedTab?: BookTab,
    patch?: BookContentEditPatch,
  ) {
    const tab = this.findBookTab(book.id)?.tab
    if (!tab) return
    if (tab === editedTab && patch) {
      const patched = await tab.applyRenderedTextEdit(book, patch)
      if (!patched) throw new Error('TEXT_REPLACE_RENDER_PATCH_FAILED')
      await tab.checkpointContentEdit()
      return
    }
    tab.reloadContentAfterEdit(book, reloadTarget)
  }

  refreshImportedBooks(books: BookRecord[]) {
    const booksById = new Map(books.map((book) => [book.id, book]))
    const openBookIds = new Set<string>()
    if (!booksById.size) return openBookIds

    this.tabs.forEach((tab) => {
      const book = booksById.get(tab.book.id)
      if (!book) return

      openBookIds.add(book.id)
      tab.refreshImportedBook(book)
    })
    return openBookIds
  }

  promoteExternalBooks(libraryBooks: BookRecord[]) {
    const booksByHash = new Map(
      libraryBooks
        .filter((book) => book.scope !== 'external' && book.sourceHash)
        .map((book) => [book.sourceHash, book]),
    )
    if (!booksByHash.size) return Promise.resolve(new Set<string>())

    const promotedBookIds = new Set<string>()
    const tasks = this.tabs
      .map((tab) => {
        const book =
          tab.book.scope === 'external' && tab.book.sourceHash ? booksByHash.get(tab.book.sourceHash) : undefined
        if (!book) return

        promotedBookIds.add(book.id)
        return tab.promoteExternalBook(book)
      })
      .filter((task): task is Promise<void> => !!task)

    return Promise.all(tasks).then(() => promotedBookIds)
  }

  closeAllTabs() {
    const tabs = [...this.tabs]
    while (this.tabs.length) this.detachTab(this.tabs.length - 1)
    return Promise.all(tabs.map((tab) => this.disposeDetachedTab(tab)))
  }

  async collectAppCloseBookCheckpoints() {
    await Promise.all(this.closingBooks.values())
    const checkpoints = await Promise.all(this.tabs.map((tab) => tab.prepareForAppClose()))
    await db.waitForPendingWrites()
    return checkpoints.filter((checkpoint) => checkpoint !== undefined)
  }

  private disposeDetachedTab(tab: BookTab) {
    const bookId = tab.book.id
    const closing = tab.destroy(() => this.attachTab(tab, false)).then(() => tab)
    this.closingBooks.set(bookId, closing)
    void closing
      .finally(() => {
        if (this.closingBooks.get(bookId) === closing) {
          this.closingBooks.delete(bookId)
        }
      })
      .catch(() => undefined)
    return closing
  }
}

export const reader = proxy(new Reader())

// Prototype getters return live engine and DOM objects; they are not recursively copied into snapshots.
type ReaderRuntimeGetters = 'view' | 'iframe' | 'iframes' | 'container'
type BookTabSnapshot = Snapshot<Omit<BookTab, ReaderRuntimeGetters>> & Pick<BookTab, ReaderRuntimeGetters>
type ReaderSnapshot = Omit<Snapshot<Reader>, 'tabs' | 'paneTabs' | 'focusedBookTab'> & {
  readonly tabs: readonly BookTabSnapshot[]
  readonly paneTabs: readonly BookTabSnapshot[]
  readonly focusedBookTab: BookTabSnapshot | undefined
}
export function useReaderSnapshot(): ReaderSnapshot {
  return useSnapshot(reader) as unknown as ReaderSnapshot
}

declare global {
  interface Window {
    reader: Reader
  }
}

if (!IS_SERVER) {
  window.reader = reader
}
