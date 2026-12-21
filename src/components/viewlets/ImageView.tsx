import clsx from 'clsx'
import { RefreshCwIcon } from 'lucide-react'
import {
  type CSSProperties,
  createContext,
  type Dispatch,
  type PropsWithChildren,
  type SetStateAction,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

import { decodeHref } from '@flow/epub-engine/href'
import { LIST_ITEM_SIZE } from '@/hooks/useList'
import { useScrollViewport } from '@/hooks/useScrollViewport'
import { useStringSet } from '@/hooks/useStringSet'
import { useTranslation } from '@/hooks/useTranslation'
import { type ISection, reader, useReaderSnapshot } from '@/models/reader'
import { normalizeHrefPath, sameHref } from '@/noteLinks'
import { useReaderActionState } from '@/state'
import type { BookImageIndexCache, BookImageIndexEntry } from '@/storage'
import { loadBookImageIndex } from '@/storage'

import { OverlayScroll, PaneView, type PaneViewProps } from '../base/PaneView'
import { IconButton } from '../IconButton'
import { Row } from '../Row'
import { SegmentedControl, SegmentedControlItem } from '../ui/segmented-control'

const IMAGE_LIST_OVERSCAN = 6
const IMAGE_LIST_TOP_PADDING = 4
const IMAGE_SECTION_ESTIMATED_THUMBNAIL_HEIGHT = 180
const EMPTY_IMAGE_SECTIONS: ISection[] = []
// The entries themselves live on the sections. Reopening the pane only needs to
// know whether this exact spine already received the current book's index.
const appliedImageIndexes = new WeakMap<ISection[], Pick<BookImageIndexCache, 'revision' | 'sourceRevision'>>()

type ImageDisplayMode = 'illustrations' | 'all'
type ImageIndexStatus = 'error' | 'loading' | 'ready'

interface ImageSection {
  images: BookImageIndexEntry[]
  section: ISection
}

interface ImageAssetEntry {
  href?: string
  index: number
  normalizedHref?: string
}

interface ImageAssetLookup {
  assets: any[]
  blobs: string[]
  entries: ImageAssetEntry[]
  indexesByHref: Map<string, number>
  resolveHref: (href: string) => string | undefined
}

interface VirtualImageSection {
  section: ImageSection
  start: number
}

const ImageSelectionContext = createContext<[string | undefined, Dispatch<SetStateAction<string | undefined>>] | null>(
  null,
)

const ImageSelectionProvider: React.FC<PropsWithChildren> = ({ children }) => {
  const selection = useState<string>()

  return <ImageSelectionContext.Provider value={selection}>{children}</ImageSelectionContext.Provider>
}

function useImageSelection() {
  const value = useContext(ImageSelectionContext)
  if (!value) throw new Error('Image selection requires its provider')
  return value
}

function resolveImageHref(href: string, resolve: (href: string) => string | undefined) {
  if (/^[a-z][a-z\d+.-]*:/i.test(href) || href.startsWith('//') || href.startsWith('#')) {
    return href
  }
  return resolve(href)
}

function createImageAssetLookup(
  resources: any,
  resolve: ((href: string) => string | undefined) | undefined,
): ImageAssetLookup | undefined {
  if (!resources || !resolve) return

  const assets = resources.assets ?? []
  const blobs = resources.replacementUrls ?? []
  const indexesByHref = new Map<string, number>()
  const entries = assets.map((asset: any, index: number) => {
    const href = asset?.href
    const normalizedHref = normalizeHrefPath(href)

    if (href) indexesByHref.set(href, index)
    if (normalizedHref) indexesByHref.set(normalizedHref, index)

    return {
      href,
      index,
      normalizedHref,
    }
  })

  return {
    assets,
    blobs,
    entries,
    indexesByHref,
    resolveHref: (href) => resolveImageHref(href, resolve),
  }
}

function applyImageIndexCache(
  tab: NonNullable<typeof reader.focusedBookTab>,
  sections: ISection[],
  cache: BookImageIndexCache,
) {
  let sectionsByUrl: Map<string, ISection> | undefined
  const matchedSections = cache.sections.map((cachedSection) => {
    const indexedSection = sections[cachedSection.index]
    if (indexedSection?.href === cachedSection.href) return indexedSection
    const href = decodeHref(cachedSection.href)
    if (indexedSection?.href === href) return indexedSection
    // The spine resolves relative paths against the OPF directory, so ./chapter.xhtml and chapter.xhtml share a URL.
    const url = tab.epub?.resolve(href)
    if (!url) return
    if (indexedSection?.url === url) return indexedSection
    if (!sectionsByUrl) {
      sectionsByUrl = new Map()
      for (const section of sections) {
        if (!sectionsByUrl.has(section.url)) sectionsByUrl.set(section.url, section)
      }
    }
    return sectionsByUrl.get(url)
  })
  if (matchedSections.some((section) => !section)) return false

  cache.sections.forEach((cachedSection, index) => {
    const section = matchedSections[index]
    if (!section) return

    section.images = cachedSection.images
    section.navitem ??= tab.mapSectionToNavItem(section.href)
  })

  return true
}

function sectionKey(section: ISection) {
  return section.href
}

function useVirtualImageSections(sections: ImageSection[], expandedKeys: ReadonlySet<string>) {
  const { outerRef, updateViewport, viewport } = useScrollViewport()
  const measuredHeights = useRef<Map<string, number> | null>(null)
  const [measureRevision, setMeasureRevision] = useState(0)

  measuredHeights.current ??= new Map()

  useLayoutEffect(() => {
    updateViewport()
  }, [sections.length, updateViewport])

  void measureRevision

  const overscan = IMAGE_LIST_OVERSCAN * LIST_ITEM_SIZE
  const start = viewport.scrollTop - overscan
  const end = viewport.scrollTop + viewport.height + overscan
  const visibleItems: VirtualImageSection[] = []
  let totalSize = 0

  if (!expandedKeys.size) {
    // Include the row whose bottom touches the overscan boundary.
    const first = Math.max(0, Math.ceil(start / LIST_ITEM_SIZE) - 1)
    for (let i = first; i < sections.length && i * LIST_ITEM_SIZE <= end; i++) {
      visibleItems.push({ section: sections[i]!, start: i * LIST_ITEM_SIZE })
    }
    totalSize = sections.length * LIST_ITEM_SIZE
  } else {
    for (const section of sections) {
      const key = sectionKey(section.section)
      const height = expandedKeys.has(key)
        ? (measuredHeights.current.get(key) ??
          LIST_ITEM_SIZE + section.images.length * IMAGE_SECTION_ESTIMATED_THUMBNAIL_HEIGHT)
        : LIST_ITEM_SIZE
      if (totalSize + height >= start && totalSize <= end) visibleItems.push({ section, start: totalSize })
      totalSize += height
    }
  }

  const setMeasuredHeight = useCallback((key: string, height: number) => {
    const next = Math.max(LIST_ITEM_SIZE, Math.ceil(height))
    if (measuredHeights.current?.get(key) === next) return

    measuredHeights.current?.set(key, next)
    setMeasureRevision((revision) => revision + 1)
  }, [])

  return {
    outerRef,
    scrollbar: {
      scrollTop: viewport.scrollTop,
      totalSize: totalSize + IMAGE_LIST_TOP_PADDING,
      viewportHeight: viewport.height,
    },
    setMeasuredHeight,
    totalSize,
    visibleItems,
  }
}

export const ImageView: React.FC<PaneViewProps> = (props) => {
  const active = props.active ?? true
  const [mode, setMode] = useState<ImageDisplayMode>('illustrations')

  return (
    <PaneView {...props}>
      {active && (
        <ImageSelectionProvider>
          <ImagePane mode={mode} onModeChange={setMode} />
        </ImageSelectionProvider>
      )}
    </PaneView>
  )
}

interface ImagePaneProps {
  mode: ImageDisplayMode
  onModeChange: (mode: ImageDisplayMode) => void
}

const ImagePane: React.FC<ImagePaneProps> = ({ mode, onModeChange }) => {
  const [action] = useReaderActionState()
  const { focusedBookTab } = useReaderSnapshot()
  const t = useTranslation()
  const tab = reader.focusedBookTab
  const [expandedKeys, { reset: resetExpandedKeys, toggle: toggleSection }] = useStringSet()
  const [imageIndexStatus, setImageIndexStatus] = useState<ImageIndexStatus>('loading')
  const [imageIndexRetryCount, setImageIndexRetryCount] = useState(0)
  const liveSections = (tab?.sections as ISection[] | undefined) ?? EMPTY_IMAGE_SECTIONS
  const snapshotSections = focusedBookTab?.sections as ISection[] | undefined
  const canLoadImages = action === 'image' && !!snapshotSections
  const revision = tab?.book.revision
  const sourceRevision = tab?.book.sourceRevision
  const appliedIndex = appliedImageIndexes.get(liveSections)
  const indexReady =
    !!appliedIndex && appliedIndex.revision === revision && appliedIndex.sourceRevision === sourceRevision
  const imageAssetLookup = useMemo(() => {
    const epub = tab?.epub
    return createImageAssetLookup(epub?.resources, epub ? (href) => epub.resolve(href) : undefined)
  }, [tab?.epub])

  useEffect(() => {
    if (!canLoadImages || !liveSections.length || !tab || indexReady) return

    let cancelled = false
    setImageIndexStatus('loading')

    void loadBookImageIndex(tab.book.id)
      .then((cache) => {
        if (cancelled || reader.focusedBookTab !== tab) return
        if (cache.revision !== revision || cache.sourceRevision !== sourceRevision) {
          setImageIndexStatus('error')
          return
        }
        if (!applyImageIndexCache(tab, liveSections, cache)) {
          setImageIndexStatus('error')
          return
        }
        appliedImageIndexes.set(liveSections, { revision, sourceRevision })
        setImageIndexStatus('ready')
      })
      .catch((error: unknown) => {
        if (cancelled || reader.focusedBookTab !== tab) return
        console.error(error)
        setImageIndexStatus('error')
      })

    return () => {
      cancelled = true
    }
  }, [canLoadImages, imageIndexRetryCount, liveSections, tab, revision, sourceRevision, indexReady])

  const { sections, totalImageCount, visibleImageCount } = useMemo(() => {
    const sections: ImageSection[] = []
    let totalImageCount = 0
    let visibleImageCount = 0
    if (indexReady) {
      for (const section of liveSections) {
        const entries = section.images
        totalImageCount += entries.length
        const images = mode === 'all' ? entries : entries.filter((image) => !image.hiddenByDefault)
        if (!images.length) continue
        visibleImageCount += images.length
        sections.push({ images, section })
      }
    }
    return { sections, totalImageCount, visibleImageCount }
  }, [indexReady, liveSections, mode])
  const { outerRef, scrollbar, setMeasuredHeight, totalSize, visibleItems } = useVirtualImageSections(
    sections,
    expandedKeys,
  )

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-11 shrink-0 items-center gap-2 bg-(--flow-bg-sidebar) px-2">
        <SegmentedControl className="flex min-w-0 flex-1 bg-(--flow-sidebar-item-bg) ring-(--flow-sidebar-item-border)">
          {(['illustrations', 'all'] as const).map((item) => (
            <SegmentedControlItem
              key={item}
              selected={mode === item}
              className={[
                'h-full min-w-0 flex-1 truncate rounded-md px-2 py-0 text-base leading-tight',
                mode === item
                  ? 'bg-(--flow-accent-bg) text-(--flow-text) ring-1 ring-(--flow-accent-border) ring-inset hover:bg-(--flow-accent-bg)'
                  : 'text-(--flow-text-muted) hover:bg-(--flow-sidebar-item-bg-hover) hover:text-(--flow-text)',
              ].join(' ')}
              onClick={() => {
                if (item === mode) return
                resetExpandedKeys()
                onModeChange(item)
              }}
            >
              {t(item === 'all' ? 'option.all' : 'image.filter.illustrations')}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        <span className="flex h-7 min-w-8 shrink-0 items-center justify-center rounded-full bg-(--flow-sidebar-item-bg) px-1.5 text-sm leading-none font-medium text-(--flow-text-muted) ring-1 ring-(--flow-sidebar-item-border) ring-inset">
          {indexReady ? (mode === 'all' ? visibleImageCount : `${visibleImageCount}/${totalImageCount}`) : '—'}
        </span>
      </div>
      <OverlayScroll
        ref={outerRef}
        className="text-muted-foreground text-base"
        containerClassName="min-h-0 flex-1"
        reserveScrollbarWidth
        scrollbar={{ ...scrollbar, scrollRef: outerRef }}
      >
        {!indexReady && imageIndexStatus !== 'error' ? (
          <div className="px-5 pt-1 pb-4 text-base text-(--flow-text-muted)">{t('image.loading')}</div>
        ) : !indexReady ? (
          <div className="inline-flex items-center gap-1 px-5 pt-1 pb-4 text-base text-destructive">
            <span>{t('image.load_error')}</span>
            <IconButton
              aria-label={t('image.retry')}
              Icon={RefreshCwIcon}
              className="size-6 shrink-0 text-(--flow-text-muted) hover:text-(--flow-text)"
              onClick={() => {
                setImageIndexStatus('loading')
                setImageIndexRetryCount((count) => count + 1)
              }}
            />
          </div>
        ) : sections.length ? (
          <div className="relative pt-1" style={{ height: totalSize + IMAGE_LIST_TOP_PADDING }}>
            {visibleItems.map(({ section: imageSection, start }) => {
              const key = sectionKey(imageSection.section)
              const expanded = expandedKeys.has(key)

              return (
                <MeasuredImageBlock
                  key={key}
                  assetLookup={imageAssetLookup}
                  expanded={expanded}
                  images={imageSection.images}
                  section={imageSection.section}
                  style={{
                    position: 'absolute',
                    top: start,
                    width: '100%',
                  }}
                  onMeasured={(height) => setMeasuredHeight(key, height)}
                  onToggle={() => toggleSection(key)}
                />
              )
            })}
          </div>
        ) : (
          <div className="px-5 pt-1 pb-4 text-base text-(--flow-text-muted)">{t('image.empty')}</div>
        )}
      </OverlayScroll>
    </div>
  )
}

interface BlockProps {
  assetLookup?: ImageAssetLookup
  expanded: boolean
  images: BookImageIndexEntry[]
  onToggle: () => void
  section: ISection
}

interface MeasuredImageBlockProps extends BlockProps {
  onMeasured: (height: number) => void
  style: CSSProperties
}

const MeasuredImageBlock: React.FC<MeasuredImageBlockProps> = ({ onMeasured, style, ...props }) => {
  const ref = useRef<HTMLDivElement | null>(null)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return

    let frame = 0
    const measure = () => {
      if (frame) return

      frame = window.requestAnimationFrame(() => {
        frame = 0
        onMeasured(el.offsetHeight)
      })
    }

    measure()

    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)

    if (observer) {
      observer.observe(el)
    }

    return () => {
      observer?.disconnect()
      if (frame) window.cancelAnimationFrame(frame)
    }
  }, [onMeasured])

  return (
    <div ref={ref} style={style}>
      <Block {...props} />
    </div>
  )
}

const Block: React.FC<BlockProps> = ({ assetLookup, expanded, images, onToggle, section }) => {
  const { focusedBookTab } = useReaderSnapshot()
  const [activeKey, setActiveKey] = useImageSelection()

  return (
    <div>
      <Row badge expanded={expanded} toggle={onToggle} subitems={images}>
        {section.navitem?.label ?? section.href}
      </Row>

      {expanded && (
        <div>
          {images.map((image) => {
            const { src } = image
            const key = imageSelectionKey(focusedBookTab?.id, section, image)
            const i = findImageAssetIndex(src, assetLookup)
            const asset = assetLookup?.assets[i]
            const imageSrc = assetLookup?.blobs[i] ?? assetLookup?.resolveHref(asset?.href ?? src) ?? src
            const active = key === activeKey

            if (!imageSrc) return null
            return (
              <button
                type="button"
                key={`${src}:${image.index}`}
                className={clsx(
                  'focus:ring-ring block w-full cursor-pointer border-0 bg-transparent py-0 pr-2.5 pl-0 text-left outline-none focus:ring-1 focus:ring-inset',
                  active ? 'flow-bg-active hover:bg-(--flow-bg-active-hover)' : 'hover:bg-(--flow-bg-control-hover)',
                )}
                onClick={() => {
                  setActiveKey(key)
                  void reader.focusedBookTab?.displayImage(section, src, image.index)
                }}
              >
                <img
                  className="h-auto w-full px-5 py-2"
                  loading="lazy"
                  width={240}
                  height={IMAGE_SECTION_ESTIMATED_THUMBNAIL_HEIGHT}
                  src={imageSrc}
                  alt={asset?.href ?? src}
                />
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

function imageSelectionKey(tabId: string | undefined, section: ISection, image: BookImageIndexEntry) {
  return `${tabId ?? ''}:${section.href}:${image.src}:${image.index}`
}

function findImageAssetIndex(src: string, lookup?: ImageAssetLookup) {
  if (!lookup) return -1

  const normalizedSrc = normalizeHrefPath(src)
  const exactIndex =
    lookup.indexesByHref.get(src) ?? (normalizedSrc ? lookup.indexesByHref.get(normalizedSrc) : undefined)

  if (exactIndex !== undefined) return exactIndex

  return lookup.entries.findIndex((entry) => imageSourceMatchesAsset(src, normalizedSrc, entry))
}

function imageSourceMatchesAsset(src: string, normalizedSrc: string | undefined, asset: ImageAssetEntry) {
  const href = asset.href
  if (!href) return false
  if (sameHref(src, href)) return true

  return !!(normalizedSrc && asset.normalizedHref && sameHref(normalizedSrc, asset.normalizedHref))
}
