import clsx from 'clsx'
import {
  BookOpenIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronsDownIcon,
  ChevronsUpIcon,
  ChevronUpIcon,
} from 'lucide-react'
import React, {
  type ComponentProps,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useSnapshot } from 'valtio'

import type { Contents } from '@flow/epub-engine'
import { type ReaderView, RenditionSpread } from '@flow/epub-engine/rendition'
import {
  useAppStore,
  useReaderActionState,
  useSetSettingsDialogOpen,
  useSettingsReady,
  useSetViewMode,
  useSetZenMode,
  useSetZenTypographyOverrides,
  useUiFontSizeValue,
  useViewModeValue,
  useZenModeValue,
} from '@/state'
import { backgroundClassNames } from '@/styles/theme'

import { type BookPresentation, getBookDisplayTitle, getBookTooltip } from '../book'
import { handleFilePaths, handleFiles } from '../file'
import { useEventListener } from '../hooks/useEventListener'
import { useTranslation } from '../hooks/useTranslation'
import { useTypography } from '../hooks/useTypography'
import { isEditableKeyboardTarget } from '../keyboard'
import { type BookTab, completeTabOpen, getBookTabFrameWindows, reader, useReaderSnapshot } from '../models/reader'
import { revealRestoredBook } from '../reader/reload'
import { createReaderKeyDownHandler, hasKeyboardCapturingLayer } from '../reader/shortcuts'
import { useFontSelection } from '../reader/systemFonts'
import { getShortcutChords } from '../shortcuts'
import { type BookImportProgress, type BookImportResult, db } from '../storage'
import { createTypographyLayoutSignature, createTypographyStyleSignature, updateCustomStyle } from '../styles'

import { Annotations } from './Annotation'
import { BookTooltipContent } from './BookTooltipContent'
import { DropZone } from './base/DropZone'
import { ChapterFindBar, ChapterFindHighlights, ChapterFindOverlay } from './reader/ChapterFind'
import { ExternalLinkPopover } from './reader/ExternalLinkPopover'
import { ReaderImagePreview } from './reader/ReaderImagePreview'
import { useBookPaneChapterFind, useBookPaneChapterFindResults } from './reader/useBookPaneChapterFind'
import { useBookPaneFrameContent } from './reader/useBookPaneFrameContent'
import { useBookPaneWheelNavigation } from './reader/useBookPaneWheelNavigation'
import { useBookRenditionLifecycle } from './reader/useBookRenditionLifecycle'
import { CAPTURE_EVENT_OPTIONS, useFrameEvent } from './reader/useFrameEvent'
import { useReaderPageGeometry } from './reader/useReaderPageGeometry'
import { ShortcutChord } from './ShortcutChord'
import { Tab } from './Tab'
import { TextSelectionMenu } from './TextSelectionMenu'
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from './ui/menu'
import { useNotifications } from './ui/notificationContext'
import { TruncatedLabel } from './ui/truncated-label'

function preventContextMenu(e: Event) {
  e.preventDefault()
}

function getFocusedBookTab() {
  return reader.focusedBookTab
}

interface ReaderGridViewProps {
  content?: React.ReactNode
  directTextImport: boolean
  onEpubImportProgress?: (progress: BookImportProgress | undefined) => void
  onEpubImportResult?: (result: BookImportResult) => Set<string> | void | Promise<Set<string> | void>
}

export function ReaderGridView({
  content,
  directTextImport,
  onEpubImportProgress,
  onEpubImportResult,
}: ReaderGridViewProps) {
  const { tabs } = useReaderSnapshot()
  const { dismiss } = useNotifications()
  const [action, setAction] = useReaderActionState()
  const setViewMode = useSetViewMode()
  const viewMode = useViewModeValue()
  const zenMode = useZenModeValue()
  const setZenMode = useSetZenMode()
  const setSettingsOpen = useSetSettingsDialogOpen()
  const setZenTypographyOverrides = useSetZenTypographyOverrides()
  const enterReaderMode = useCallback(() => {
    if (viewMode !== 'reader') setViewMode('reader')
  }, [setViewMode, viewMode])

  useEventListener(
    'keydown',
    createReaderKeyDownHandler(
      getFocusedBookTab,
      viewMode,
      enterReaderMode,
      zenMode,
      setZenMode,
      setZenTypographyOverrides,
      {
        action,
        setAction,
        setViewMode,
        setSettingsOpen,
        dismiss,
      },
    ),
  )
  useEventListener('contextmenu', preventContextMenu)

  if (!tabs.length) return null

  return (
    <div className="ReaderGridView relative flex h-full min-h-0">
      <ReaderTabs
        content={content}
        directTextImport={directTextImport}
        onEpubImportProgress={onEpubImportProgress}
        onEpubImportResult={onEpubImportResult}
        onEnterReaderMode={enterReaderMode}
      />
    </div>
  )
}

interface ReaderTabsProps {
  content?: React.ReactNode
  directTextImport: boolean
  onEpubImportProgress?: (progress: BookImportProgress | undefined) => void
  onEpubImportResult?: (result: BookImportResult) => Set<string> | void | Promise<Set<string> | void>
  onEnterReaderMode: () => void
}

interface TabPointerDrag {
  dragging: boolean
  pointerId: number
  sourceIndex: number
  startX: number
  startY: number
  targetIndex?: number
}

// Keep one text glyph visible in addition to the tab's fixed icon, gap, and padding.
const READER_TAB_FIXED_CHROME_WIDTH = 36

interface ReaderTabIconOnlyState {
  element: HTMLElement
  iconOnly: boolean
}

function readReaderTabIconOnlyStates(elements: HTMLElement[], iconOnlyWidth: number) {
  return elements.map((element) => ({
    element,
    iconOnly: element.getBoundingClientRect().width <= iconOnlyWidth,
  }))
}

function observeReaderTabIconOnlyStates(
  elements: HTMLElement[],
  iconOnlyWidth: number,
  applyStates: (states: ReaderTabIconOnlyState[]) => void,
) {
  const observer = new ResizeObserver((entries) => {
    const states = entries.map((entry) => {
      const element = entry.target as HTMLElement
      const width = entry.borderBoxSize[0]?.inlineSize ?? element.getBoundingClientRect().width
      return { element, iconOnly: width <= iconOnlyWidth }
    })
    applyStates(states)
  })
  elements.forEach((element) => observer.observe(element))
  return () => observer.disconnect()
}

function ReaderTabs({
  content,
  directTextImport,
  onEpubImportProgress,
  onEpubImportResult,
  onEnterReaderMode,
}: ReaderTabsProps) {
  const { paneTabs, tabs, selectedIndex } = useReaderSnapshot()
  const selectedTabId = tabs[selectedIndex]?.id
  const zenMode = useZenModeValue()
  const uiFontSize = useUiFontSizeValue()
  const tabIconOnlyWidth = READER_TAB_FIXED_CHROME_WIDTH + uiFontSize
  const tabWheelDelta = useRef(0)
  const tabListRef = useRef<HTMLUListElement>(null)
  const tabPointerDrag = useRef<TabPointerDrag | undefined>(undefined)
  const suppressTabClick = useRef(false)
  const [hoveredTabIndex, setHoveredTabIndex] = useState<number | undefined>()
  const [tabDragPreview, setTabDragPreview] = useState<{
    sourceIndex: number
    targetIndex?: number
  }>()
  const tabElementSignature = tabs.map((tab) => tab.id).join('\u0000')

  useLayoutEffect(() => {
    const list = tabListRef.current
    if (!list) return

    const tabElements = Array.from(list.querySelectorAll<HTMLElement>('[data-flow-reader-tab-index]'))
    const applyIconOnlyStates = (states: Array<{ element: HTMLElement; iconOnly: boolean }>) => {
      states.forEach(({ element, iconOnly }) => {
        element.toggleAttribute('data-flow-tab-icon-only', iconOnly)
      })
    }

    applyIconOnlyStates(readReaderTabIconOnlyStates(tabElements, tabIconOnlyWidth))
    if (typeof ResizeObserver === 'undefined') {
      const updateIconOnlyStates = () => applyIconOnlyStates(readReaderTabIconOnlyStates(tabElements, tabIconOnlyWidth))
      window.addEventListener('resize', updateIconOnlyStates)

      return () => {
        window.removeEventListener('resize', updateIconOnlyStates)
        tabElements.forEach((element) => element.removeAttribute('data-flow-tab-icon-only'))
      }
    }

    const stopObserving = observeReaderTabIconOnlyStates(tabElements, tabIconOnlyWidth, applyIconOnlyStates)
    return () => {
      stopObserving()
      tabElements.forEach((element) => element.removeAttribute('data-flow-tab-icon-only'))
    }
  }, [tabElementSignature, tabIconOnlyWidth])

  const handleTabWheel = useCallback(
    (e: React.WheelEvent) => {
      e.preventDefault()
      e.stopPropagation()

      const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX
      if (!delta) return

      tabWheelDelta.current += delta

      if (Math.abs(tabWheelDelta.current) < 30) return

      reader.selectAdjacentTab(tabWheelDelta.current > 0 ? 1 : -1, true)
      onEnterReaderMode()
      tabWheelDelta.current = 0
    },
    [onEnterReaderMode],
  )

  const clearTabPointerDrag = useCallback(() => {
    tabPointerDrag.current = undefined
    setTabDragPreview(undefined)
  }, [])

  const handleTabPointerDown = useCallback((event: React.PointerEvent<HTMLUListElement>) => {
    if (event.button !== 0) return
    if (!(event.target instanceof Element)) return
    if (event.target.closest('button')) return

    const tabElement = event.target.closest<HTMLElement>('[data-flow-reader-tab-index]')
    const sourceIndex = Number(tabElement?.dataset.flowReaderTabIndex ?? Number.NaN)
    if (!Number.isInteger(sourceIndex)) return

    tabPointerDrag.current = {
      dragging: false,
      pointerId: event.pointerId,
      sourceIndex,
      startX: event.clientX,
      startY: event.clientY,
    }
  }, [])

  const handleTabPointerMove = useCallback((event: React.PointerEvent<HTMLUListElement>) => {
    const drag = tabPointerDrag.current
    if (!drag || drag.pointerId !== event.pointerId) return

    const list = event.currentTarget
    const listRect = list.getBoundingClientRect()
    const inside =
      event.clientX >= listRect.left &&
      event.clientX <= listRect.right &&
      event.clientY >= listRect.top &&
      event.clientY <= listRect.bottom
    const distance = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY)

    if (!drag.dragging) {
      if (!inside || distance < 5) return
      drag.dragging = true
      list.setPointerCapture(event.pointerId)
    }

    event.preventDefault()
    let targetIndex: number | undefined
    if (inside) {
      const tabElements = Array.from(list.querySelectorAll<HTMLElement>('[data-flow-reader-tab-index]'))
      targetIndex = Math.max(0, tabElements.length - 1)
      for (const tabElement of tabElements) {
        const index = Number(tabElement.dataset.flowReaderTabIndex)
        const rect = tabElement.getBoundingClientRect()
        if (event.clientX < rect.left + rect.width / 2) {
          targetIndex = index
          break
        }
      }
    }

    if (drag.targetIndex === targetIndex) return
    drag.targetIndex = targetIndex
    setTabDragPreview({ sourceIndex: drag.sourceIndex, targetIndex })
  }, [])

  const handleTabPointerUp = useCallback(
    (event: React.PointerEvent<HTMLUListElement>) => {
      const drag = tabPointerDrag.current
      if (!drag || drag.pointerId !== event.pointerId) return

      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }

      if (drag.dragging) {
        suppressTabClick.current = true
        window.setTimeout(() => {
          suppressTabClick.current = false
        }, 0)

        const rect = event.currentTarget.getBoundingClientRect()
        const releasedInside =
          event.clientX >= rect.left &&
          event.clientX <= rect.right &&
          event.clientY >= rect.top &&
          event.clientY <= rect.bottom
        if (releasedInside && drag.targetIndex !== undefined) {
          reader.moveTab(drag.sourceIndex, drag.targetIndex)
        }
      }

      clearTabPointerDrag()
    },
    [clearTabPointerDrag],
  )

  const handleTabPointerCancel = useCallback(
    (event: React.PointerEvent<HTMLUListElement>) => {
      if (tabPointerDrag.current?.pointerId !== event.pointerId) return
      clearTabPointerDrag()
    },
    [clearTabPointerDrag],
  )

  const handleTabSelect = useCallback(
    (tabIndex: number) => {
      if (suppressTabClick.current) return
      reader.selectTab(tabIndex)
      onEnterReaderMode()
    },
    [onEnterReaderMode],
  )

  return (
    <div className="ReaderTabs flex h-full min-h-0 flex-1 flex-col overflow-hidden focus:outline-none">
      <Tab.List
        className={clsx('flex', zenMode && 'hidden!')}
        listRef={tabListRef}
        onWheel={handleTabWheel}
        onPointerDown={handleTabPointerDown}
        onPointerMove={handleTabPointerMove}
        onPointerUp={handleTabPointerUp}
        onPointerCancel={handleTabPointerCancel}
      >
        {tabs.map((tabSnapshot, i) => {
          const tab = reader.tabs[i]!
          const selected = i === selectedIndex
          const focused = selected
          return (
            <ReaderTabItem
              index={i}
              key={tabSnapshot.id}
              focused={focused}
              selected={selected}
              showSeparator={
                !selected &&
                i + 1 < tabs.length &&
                i + 1 !== selectedIndex &&
                hoveredTabIndex !== i &&
                hoveredTabIndex !== i + 1
              }
              tab={tab}
              onEpubImportProgress={onEpubImportProgress}
              onEpubImportResult={onEpubImportResult}
              onHoverChange={setHoveredTabIndex}
              onSelect={handleTabSelect}
              dragging={tabDragPreview?.sourceIndex === i}
              dropIndicator={
                tabDragPreview?.targetIndex === i && tabDragPreview.sourceIndex !== i
                  ? tabDragPreview.sourceIndex < i
                    ? 'after'
                    : 'before'
                  : undefined
              }
            />
          )
        })}
      </Tab.List>

      <div className="relative min-h-0 flex-1">
        <DropZone
          className={clsx('h-full min-h-0', Boolean(content) && 'pointer-events-none opacity-0')}
          onDrop={async (e) => {
            // read `e.dataTransfer` first to avoid get empty value after `await`
            const files = e.dataTransfer.files
            let tabs = []

            if (files.length) {
              tabs = await handleFiles(files, {
                directTextImport,
                onImportProgress: onEpubImportProgress,
                onImportResult: onEpubImportResult,
              })
            } else {
              const text = e.dataTransfer.getData('text/plain')
              const book = await db.books.get(text)
              if (book) tabs.push(book)
            }

            if (tabs.length) {
              tabs.forEach((tab) => {
                completeTabOpen(reader.addTab(tab), onEnterReaderMode)
              })
            }
          }}
        >
          {paneTabs.map((paneTab, paneIndex) => {
            const tab = reader.paneTabs[paneIndex]!
            const active = paneTab.id === selectedTabId

            return <PaneContainer active={active} key={paneTab.id} tab={tab} />
          })}
        </DropZone>
        {content && (
          <div className={clsx('absolute inset-0 z-10 min-h-0 overflow-hidden', backgroundClassNames.contentClassName)}>
            {content}
          </div>
        )}
      </div>
    </div>
  )
}

function getReaderTabLabel(tab: { book: BookPresentation }) {
  return getBookDisplayTitle(tab.book)
}

interface ReaderTabItemProps {
  dragging: boolean
  dropIndicator?: 'before' | 'after'
  focused: boolean
  index: number
  onEpubImportProgress?: (progress: BookImportProgress | undefined) => void
  onEpubImportResult?: (result: BookImportResult) => Set<string> | void | Promise<Set<string> | void>
  onHoverChange: React.Dispatch<React.SetStateAction<number | undefined>>
  onSelect: (index: number) => void
  selected: boolean
  showSeparator: boolean
  tab: BookTab
}

const ReaderTabItem = React.memo(function ReaderTabItem({
  dragging,
  dropIndicator,
  focused,
  index,
  onEpubImportProgress,
  onEpubImportResult,
  onHoverChange,
  onSelect,
  selected,
  showSeparator,
  tab,
}: ReaderTabItemProps) {
  const t = useTranslation()
  const [contextMenuOpen, setContextMenuOpen] = useState(false)
  const tabSnapshot = useSnapshot(tab)
  const label = getReaderTabLabel(tabSnapshot)
  const handleMouseEnter = useCallback(() => {
    onHoverChange(index)
  }, [index, onHoverChange])
  const handleMouseLeave = useCallback(() => {
    onHoverChange((current) => (current === index ? undefined : current))
  }, [index, onHoverChange])
  const handleClick = useCallback(() => {
    onSelect(index)
  }, [index, onSelect])
  const handleDelete = useCallback(() => {
    void reader.removeTab(index).catch(console.error)
  }, [index])
  const handleCloseOthers = useCallback(() => {
    const closingTabs = reader.tabs.filter((candidate) => candidate !== tab)
    void Promise.all(closingTabs.map((candidate) => reader.closeBookTab(candidate.book.id))).catch(console.error)
  }, [tab])
  const handleAddToLibrary = useCallback(() => {
    void handleFilePaths([tab.book.sourcePath], {
      onImportProgress: onEpubImportProgress,
      onImportResult: onEpubImportResult,
    }).catch(console.error)
  }, [onEpubImportProgress, onEpubImportResult, tab])

  return (
    <ContextMenu modal={false} onOpenChange={setContextMenuOpen}>
      <ContextMenuTrigger asChild>
        <Tab
          className={clsx(dragging && 'opacity-50')}
          data-flow-reader-tab-index={index}
          draggable={false}
          dropIndicator={dropIndicator}
          selected={selected}
          focused={focused}
          showSeparator={showSeparator}
          title={getReaderTabTooltip(tabSnapshot)}
          tooltipContent={getReaderTabTooltipContent(tabSnapshot)}
          tooltipDisabled={contextMenuOpen}
          onMouseEnter={handleMouseEnter}
          onMouseLeave={handleMouseLeave}
          onClick={handleClick}
          onDelete={handleDelete}
          Icon={getReaderTabIcon(tabSnapshot)}
        >
          {label}
        </Tab>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-max max-w-[calc(100vw-2rem)]">
        <ContextMenuItem onSelect={handleDelete}>{t('action.close')}</ContextMenuItem>
        <ContextMenuItem disabled={reader.tabs.length === 1} onSelect={handleCloseOthers}>
          {t('tabs.close_others')}
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => void reader.closeAllTabs().catch(console.error)}>
          {t('tabs.close_all')}
        </ContextMenuItem>
        {tabSnapshot.book.scope === 'external' && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={handleAddToLibrary}>{t('tabs.add_to_library')}</ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
})

function getReaderTabTooltip(tab: { book: BookPresentation }) {
  return getBookTooltip(tab.book)
}

function getReaderTabTooltipContent(tab: { book: BookPresentation }) {
  return <BookTooltipContent book={tab.book} />
}

type TemporaryBookOpenIconProps = React.ComponentProps<typeof BookOpenIcon> & {
  ref?: React.Ref<SVGSVGElement>
}

const TemporaryBookOpenIcon = function TemporaryBookOpenIcon({ ref, ...props }: TemporaryBookOpenIconProps) {
  return <BookOpenIcon {...props} ref={ref} strokeDasharray="1 2.5" />
} as typeof BookOpenIcon

function getReaderTabIcon(tab: { book: BookPresentation }) {
  return tab.book.scope === 'external' ? TemporaryBookOpenIcon : BookOpenIcon
}

interface PaneContainerProps {
  active: boolean
  tab: BookTab
}
const PaneContainer: React.FC<PaneContainerProps> = React.memo(function PaneContainer({ active, tab }) {
  return (
    <div
      aria-hidden={!active}
      data-flow-reader-pane
      className={clsx(
        'absolute inset-0 h-full overflow-hidden',
        active ? 'visible z-10 opacity-100' : 'pointer-events-none invisible z-0 opacity-0',
      )}
    >
      <BookPane active={active} tab={tab} />
    </div>
  )
})

interface BookPaneProps {
  active: boolean
  tab: BookTab
}

const BookPane: React.FC<BookPaneProps> = React.memo(function BookPane({ active, tab }) {
  const ref = useRef<HTMLDivElement>(null)
  const linkHighlightRef = useRef<HTMLDivElement>(null)
  const typography = useTypography(tab)
  const hideBackgroundImages = typography.backgroundImages === 'hide'
  const {
    primary,
    secondary,
    ready: fontsReady,
  } = useFontSelection(typography.fontFamily, typography.secondaryFontFamily, active)
  const pageAppearance = typography.pageAppearance
  const typographyStyleSignature = useMemo(() => createTypographyStyleSignature(typography), [typography])
  const settingsReady = useSettingsReady()
  const theme = useAppStore((state) => state.settings.theme)

  const { isScrolledDocument, rendition, rendered, turning, paginationVersion, viewVersion } = useSnapshot(tab)
  useLayoutEffect(() => {
    if (import.meta.env.DEV && rendered && !turning) revealRestoredBook(tab.book.id)
  }, [rendered, turning, tab])
  const currentSpread = isScrolledDocument ? RenditionSpread.None : (typography.spread ?? RenditionSpread.Auto)
  const typographyLayoutSignature = useMemo(
    () =>
      createTypographyLayoutSignature({
        ...typography,
        fontFamily: primary?.key ?? typography.fontFamily,
        secondaryFontFamily: secondary?.key ?? typography.secondaryFontFamily,
        spread: currentSpread,
      }),
    [currentSpread, primary?.key, secondary?.key, typography],
  )
  const frameWindows = useMemo(() => [...getBookTabFrameWindows(tab)], [tab, viewVersion])
  const activeFrameWindows = useMemo(() => (active ? frameWindows : []), [active, frameWindows])

  useLayoutEffect(() => {
    return () => {
      tab.setActive(false)
    }
  }, [tab])

  const viewMode = useViewModeValue()
  const setViewMode = useSetViewMode()
  const zenMode = useZenModeValue()
  const setZenMode = useSetZenMode()
  const setZenTypographyOverrides = useSetZenTypographyOverrides()
  const enterReaderMode = useCallback(() => {
    if (viewMode !== 'reader') setViewMode('reader')
  }, [setViewMode, viewMode])
  const [action, setAction] = useReaderActionState()
  const setSettingsOpen = useSetSettingsDialogOpen()

  const { closeImagePreview, imagePreview, externalLink, closeExternalLink, closeNotePopover } =
    useBookPaneFrameContent({
      active,
      activeFrameWindows,
      closeChapterFind: () => closeChapterFind(),
      containerRef: ref,
      frameWindows,
      hideEndnotes: typography.hideEndnotes,
      linkHighlightRef,
      linkHighlightEnabled: viewMode === 'reader',
      rendition,
      tab,
      zenMode,
    })
  const {
    close: closeChapterFind,
    inputRef: chapterFindInputRef,
    open: openChapterFind,
    setState: setChapterFind,
    state: chapterFind,
  } = useBookPaneChapterFind({
    active: active && viewMode === 'reader',
    activeFrameWindows,
    onOpen: closeNotePopover,
    rendition,
    tab,
    zenMode,
  })

  useEffect(() => {
    if (viewMode === 'library' && chapterFind.open) closeChapterFind()
  }, [chapterFind.open, closeChapterFind, viewMode])

  useEffect(() => {
    if (!zenMode) return

    closeChapterFind()
    closeNotePopover()
    if (tab.annotationRange) tab.annotationRange = undefined
    if (tab.annotationCfi) tab.annotationCfi = undefined
  }, [closeChapterFind, closeNotePopover, tab, zenMode])

  const handleReturnMouseButton = useCallback(
    (e: MouseEvent) => {
      if (e.button !== 3) return
      if (reader.focusedBookTab !== tab) return
      if (!tab.locationToReturn) return
      if (isEditableKeyboardTarget(e.target) || hasKeyboardCapturingLayer(e.target)) {
        return
      }

      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation?.()
      tab.returnToPreviousLocation()
    },
    [tab],
  )
  const handleReturnMouseButtonEvent = useEffectEvent(handleReturnMouseButton)

  useEffect(() => {
    if (!active) return

    const onMouseButton = (event: MouseEvent) => {
      handleReturnMouseButtonEvent(event)
    }

    document.addEventListener('mousedown', onMouseButton, true)
    document.addEventListener('auxclick', onMouseButton, true)

    return () => {
      document.removeEventListener('mousedown', onMouseButton, true)
      document.removeEventListener('auxclick', onMouseButton, true)
    }
  }, [active])
  useFrameEvent(activeFrameWindows, 'mousedown', handleReturnMouseButton, CAPTURE_EVENT_OPTIONS)
  useFrameEvent(activeFrameWindows, 'auxclick', handleReturnMouseButton, CAPTURE_EVENT_OPTIONS)

  const applyCustomStyle = useCallback(
    (contents?: Contents, view?: ReaderView) => {
      if (contents) {
        updateCustomStyle(contents, typography, { primary, secondary }, tab.bodyTextCache, view)
        return
      }

      rendition?.session.getViews().forEach((view) => {
        updateCustomStyle(view.contents, typography, { primary, secondary }, tab.bodyTextCache, view)
      })
    },
    [rendition, typography, primary, secondary, tab.bodyTextCache],
  )

  useBookRenditionLifecycle({
    active,
    settingsReady: settingsReady && fontsReady,
    tab,
    rendition,
    currentSpread,
    typographyLayoutSignature,
    typographyStyleSignature,
    applyCustomStyle,
    containerRef: ref,
  })

  useReaderPageGeometry({
    active,
    containerRef: ref,
    paginationVersion,
    rendered,
    rendition,
  })

  const { goToResult: goToFindResult } = useBookPaneChapterFindResults({
    active,
    paginationVersion,
    viewVersion,
    rendition,
    setState: setChapterFind,
    state: chapterFind,
    tab,
  })

  useLayoutEffect(() => {
    if (!rendition) return
    tab.updateReaderTextColors()
  }, [tab, rendition, theme])

  useLayoutEffect(() => {
    if (rendition) tab.updateReaderBackgroundImages()
  }, [tab, rendition, hideBackgroundImages])

  useBookPaneWheelNavigation({
    active,
    isScrolledDocument,
    rendered,
    rendition,
    tab,
  })

  const { dismiss } = useNotifications()
  const handleFrameKeyDown = useMemo(
    () =>
      createReaderKeyDownHandler(tab, viewMode, enterReaderMode, zenMode, setZenMode, setZenTypographyOverrides, {
        action,
        dismiss,
        setAction,
        setViewMode,
        setSettingsOpen,
      }),
    [
      action,
      dismiss,
      enterReaderMode,
      setAction,
      setZenMode,
      setZenTypographyOverrides,
      setSettingsOpen,
      setViewMode,
      tab,
      viewMode,
      zenMode,
    ],
  )
  useFrameEvent(activeFrameWindows, 'keydown', handleFrameKeyDown)

  return (
    <div className="relative flex h-full flex-col" data-flow-page-appearance={pageAppearance}>
      <ReaderImagePreview
        bookId={tab.id}
        openKey={!zenMode ? imagePreview?.key : undefined}
        src={!zenMode ? imagePreview?.src : undefined}
        onClose={closeImagePreview}
      />
      {!zenMode && <ReaderPaneHeader tab={tab} />}
      {!zenMode && chapterFind.open && active && viewMode === 'reader' && (
        <ChapterFindOverlay anchorRef={ref}>
          <ChapterFindBar
            find={chapterFind}
            inputRef={chapterFindInputRef}
            onChange={(query) =>
              setChapterFind((state) => ({
                ...state,
                query,
                results: [],
                searching: !!query.trim(),
                activeIndex: 0,
              }))
            }
            onClose={closeChapterFind}
            onNext={() => goToFindResult(chapterFind.activeIndex + 1)}
            onPrevious={() => goToFindResult(chapterFind.activeIndex - 1)}
          />
        </ChapterFindOverlay>
      )}
      <div
        ref={ref}
        data-flow-reader-content
        className="relative h-0 flex-1"
        // `color-scheme: dark` will make iframe background white
        style={{ colorScheme: 'auto' }}
      >
        {pageAppearance && <ReaderPageDecoration />}
        <div
          data-flow-reader-loading-cover
          className={clsx(
            'absolute inset-0',
            // do not cover `sash`
            'z-20',
            rendered && !turning && 'hidden',
            backgroundClassNames.contentClassName,
          )}
        />
        {!zenMode && active && <TextSelectionMenu tab={tab} onChapterFind={openChapterFind} />}
        <Annotations active={active} tab={tab} dark={theme?.scheme === 'dark'} />
        {active && externalLink && (
          <ExternalLinkPopover
            preview={externalLink}
            frames={activeFrameWindows}
            tab={tab}
            onClose={closeExternalLink}
          />
        )}
        {!zenMode && <ChapterFindHighlights active={active} find={chapterFind} tab={tab} />}
        {!zenMode && active && <ReaderEdgeNavigation tab={tab} />}
      </div>
      <ReaderPaneFooter tab={tab} />
      <div ref={linkHighlightRef} className="flow-link-target-layer" aria-hidden="true" />
    </div>
  )
})

const ReaderPageDecoration: React.FC = () => {
  return (
    <div aria-hidden="true" data-flow-reader-page-decoration className="pointer-events-none absolute inset-0 z-10">
      <div data-flow-reader-page-frame="start" />
      <div data-flow-reader-page-frame="end" />
      <div data-flow-reader-page-seam />
    </div>
  )
}

interface ReaderEdgeNavigationProps {
  tab: BookTab
}

const ReaderEdgeNavigation: React.FC<ReaderEdgeNavigationProps> = ({ tab }) => {
  const t = useTranslation()
  const items = [
    {
      label: t('reader.previous_chapter'),
      Icon: ChevronsUpIcon,
      onClick: () => void tab.prevSection(),
    },
    {
      label: t('reader.previous_page'),
      Icon: ChevronUpIcon,
      onClick: () => void tab.prev(),
    },
    {
      label: t('reader.next_page'),
      Icon: ChevronDownIcon,
      onClick: () => void tab.next(),
    },
    {
      label: t('reader.next_chapter'),
      Icon: ChevronsDownIcon,
      onClick: () => void tab.nextSection(),
    },
  ] as const

  return (
    <div
      data-flow-reader-edge-nav
      className="group absolute top-1/2 right-0 z-30 flex w-6 -translate-y-1/2"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div
        data-flow-reader-edge-nav-panel
        className="text-foreground ring-foreground/10 pointer-events-none flex w-full flex-col overflow-hidden rounded-l-lg bg-black/10 opacity-0 shadow-sm ring-1 shadow-black/10 backdrop-blur-md backdrop-saturate-150 ring-inset group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 dark:bg-white/10"
      >
        {items.map(({ label, Icon, onClick }) => (
          <button
            key={label}
            type="button"
            aria-label={label}
            className="text-muted-foreground hover:text-foreground focus-visible:ring-ring flex h-9 w-full cursor-pointer items-center justify-center border-0 bg-transparent outline-none hover:bg-(--flow-bg-control-hover) focus-visible:ring-2 focus-visible:ring-inset"
            onClick={onClick}
          >
            <Icon className="size-4.5" />
          </button>
        ))}
      </div>
    </div>
  )
}

interface ReaderPaneHeaderProps {
  tab: BookTab
}
const ReaderPaneHeader: React.FC<ReaderPaneHeaderProps> = ({ tab }) => {
  const { paginationSnapshot } = useSnapshot(tab)
  const navPath = paginationSnapshot?.headerPath ?? []

  return (
    <Bar data-flow-reader-header>
      <div className="scroll-h flex">
        {navPath.map((item, i) => (
          <span key={String(item.id ?? item.href ?? item.label)} className="flex shrink-0 items-center">
            {item.label}
            {i !== navPath.length - 1 && <ChevronRightIcon className="size-5" />}
          </span>
        ))}
      </div>
    </Bar>
  )
}

interface FooterProps {
  tab: BookTab
}
const ReaderPaneFooter: React.FC<FooterProps> = ({ tab }) => {
  const { locationsToReturn, paginationSnapshot } = useSnapshot(tab)
  const t = useTranslation()
  const locationToReturn = locationsToReturn[locationsToReturn.length - 1]
  const location = paginationSnapshot?.location
  const divisor = paginationSnapshot?.spreadDivisor ?? 1
  const spread = divisor > 1
  const percentage =
    typeof paginationSnapshot?.percentage === 'number' ? `${(paginationSnapshot.percentage * 100).toFixed(2)}%` : ''
  const startDisplayed = location?.start.displayed
  const endDisplayed = location?.end.displayed
  const rightFirst = paginationSnapshot?.spreadSlotOrder === 'right-first'
  const rightDisplayed =
    startDisplayed?.slot === 'right' ? startDisplayed : endDisplayed?.slot === 'right' ? endDisplayed : undefined
  const leftDisplayed =
    startDisplayed?.slot === 'left' ? startDisplayed : endDisplayed?.slot === 'left' ? endDisplayed : undefined
  const singleVisiblePageOnRight = spread && !!startDisplayed && startDisplayed.slot === 'right'
  const hasTwoVisiblePages =
    !!location &&
    (location.start.href !== location.end.href || location.start.displayed.page !== location.end.displayed.page)
  const returnStartShortcut = getShortcutChords('returnStart')[0]
  const returnPreviousShortcut = getShortcutChords('returnPrevious')[0]
  const dismissReturnShortcut = getShortcutChords('dismissReturn')[0]

  return (
    <div data-flow-reader-footer>
      {locationToReturn ? (
        <Bar>
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              className={clsx(returnActionClass, 'min-w-0')}
              aria-label={t('reader.return_to_start')}
              onClick={() => {
                tab.returnToFirstLocation()
              }}
            >
              <TruncatedLabel>{t('reader.return_to_start')}</TruncatedLabel>
              {returnStartShortcut && <ShortcutChord className="shrink-0" compact shortcut={returnStartShortcut} />}
            </button>
            <button
              type="button"
              className={clsx(returnActionClass, 'min-w-0')}
              aria-label={t('reader.return_to_previous')}
              onClick={() => {
                tab.returnToPreviousLocation()
              }}
            >
              <TruncatedLabel>{t('reader.return_to_previous')}</TruncatedLabel>
              {returnPreviousShortcut && (
                <ShortcutChord className="shrink-0" compact shortcut={returnPreviousShortcut} />
              )}
            </button>
          </div>
          <div className="shrink-0 text-center tabular-nums">
            {startDisplayed && formatFooterPage(startDisplayed, percentage)}
          </div>
          <button
            type="button"
            className={clsx(returnActionClass, 'min-w-0')}
            aria-label={t('reader.dismiss_return')}
            onClick={() => {
              tab.hidePrevLocation()
            }}
          >
            <TruncatedLabel>{t('reader.dismiss_return')}</TruncatedLabel>
            {dismissReturnShortcut && <ShortcutChord className="shrink-0" compact shortcut={dismissReturnShortcut} />}
          </button>
        </Bar>
      ) : spread ? (
        <div className="text-muted-foreground grid h-6 grid-cols-2 items-center px-2 text-center text-base">
          {rightFirst ? (
            <>
              <div>{leftDisplayed && formatFooterPage(leftDisplayed, percentage)}</div>
              <div>{rightDisplayed && formatFooterPage(rightDisplayed, leftDisplayed ? '' : percentage)}</div>
            </>
          ) : (
            <>
              <div>
                {!singleVisiblePageOnRight &&
                  startDisplayed &&
                  formatFooterPage(startDisplayed, hasTwoVisiblePages ? '' : percentage)}
              </div>
              <div>
                {singleVisiblePageOnRight
                  ? formatFooterPage(startDisplayed, percentage)
                  : hasTwoVisiblePages && endDisplayed && formatFooterPage(endDisplayed, percentage)}
              </div>
            </>
          )}
        </div>
      ) : (
        <div className="text-muted-foreground flex h-6 items-center justify-center px-2 text-base">
          {startDisplayed && formatFooterPage(startDisplayed, percentage)}
        </div>
      )}
    </div>
  )
}

const returnActionClass = 'inline-flex items-center gap-1.5 rounded px-1 hover:bg-muted hover:text-foreground'

function formatFooterPage(displayed: { page: number; total: number }, percentage?: string) {
  return `${displayed.page} · ${displayed.total}${percentage ? ` (${percentage})` : ''}`
}

interface LineProps extends ComponentProps<'div'> {}
const Bar: React.FC<LineProps> = ({ className, ...props }) => {
  return (
    <div
      className={clsx('text-muted-foreground flex h-6 items-center justify-between gap-2 px-2 text-base', className)}
      {...props}
    ></div>
  )
}
