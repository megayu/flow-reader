import clsx from 'clsx'
import { FoldVerticalIcon, ListOrderedIcon, LocateFixedIcon, SearchIcon, UnfoldVerticalIcon } from 'lucide-react'
import { memo, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useSnapshot } from 'valtio'

import { compareBookDisplayTitle, getBookDisplayTitle, getBookTooltip } from '@/book'
import { useLibrary } from '@/hooks/useLibrary'
import { LIST_ITEM_SIZE, useListSize } from '@/hooks/useList'
import { useTranslation } from '@/hooks/useTranslation'
import { LibraryFilterInput } from '@/library/LibraryFilterInput'
import {
  type BookTab,
  completeTabOpen,
  getBookTabFrameWindows,
  type INavItem,
  reader,
  useReaderSnapshot,
} from '@/models/reader'
import { sameHref } from '@/noteLinks'
import { isReaderShortcutTargetBlocked } from '@/reader/shortcuts'
import { getTocDescendantCounts } from '@/reader/tocCounts'
import { flattenToc, getTocStickyRows, tocItemIdentity, tocStickyRowLimit } from '@/reader/tocLayout'
import { getShortcutChords } from '@/shortcuts'
import { useAppStore, useSetViewMode, useShowLibraryInTocValue } from '@/state'
import { backgroundClassNames } from '@/styles/theme'

import { AppTooltip } from '../AppTooltip'
import { readerPageTooltipContentStyle } from '../appTooltipStyles'
import { BookTooltipContent } from '../BookTooltipContent'
import { Pane, PaneView, type PaneViewProps } from '../base/PaneView'
import { StateLayer } from '../base/StateLayer'
import { IconButton } from '../IconButton'
import { EMPTY_ROW_LABEL, Row } from '../Row'
import { CAPTURE_EVENT_OPTIONS, useFrameEvent } from '../reader/useFrameEvent'

import { TocSearchResults } from './TocSearchResults'

export const TocView: React.FC<PaneViewProps> = (props) => {
  const active = props.active ?? true
  const showLibrary = useShowLibraryInTocValue()
  const [keyword, setKeyword] = useState<string | undefined>(undefined)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const closeSearch = useCallback(() => setKeyword(undefined), [])

  useLayoutEffect(
    () =>
      useAppStore.subscribe((next, previous) => {
        if (next.tocSearchRequest === previous.tocSearchRequest) return
        setKeyword((current) => current ?? '')
        searchInputRef.current?.focus()
      }),
    [],
  )

  return (
    <PaneView {...props}>
      {active && (
        <>
          {showLibrary && <LibraryPane />}
          <TocPane
            keyword={keyword}
            setKeyword={setKeyword}
            onCloseSearch={closeSearch}
            searchInputRef={searchInputRef}
          />
        </>
      )}
    </PaneView>
  )
}

const LibraryPane = memo(function LibraryPane() {
  const books = useLibrary()
  const { focusedBookTab, tabs } = useReaderSnapshot()
  const setViewMode = useSetViewMode()
  const sortedBooks = useMemo(() => books?.slice().sort(compareBookDisplayTitle) ?? [], [books])
  const { outerRef, items, scrollbar, scrollToItem, totalSize } = useListSize(sortedBooks.length)
  const openedBookIds = useMemo(() => new Set(tabs.map((tab) => tab.book.id)), [tabs])
  const currentBookId = focusedBookTab?.book.id
  const currentIndex = useMemo(
    () => sortedBooks.findIndex((book) => book.id === currentBookId),
    [currentBookId, sortedBooks],
  )
  const t = useTranslation()

  useEffect(() => {
    if (!currentBookId || currentIndex < 0) return

    scrollToItem({ index: currentIndex, align: 'auto' })
  }, [currentBookId, currentIndex, scrollToItem])

  return (
    <Pane
      ref={outerRef}
      headline={t('library.title')}
      minSize={120}
      overlayScroll
      preferredSize={220}
      scrollbar={{ ...scrollbar, scrollRef: outerRef }}
      stateKey="libraryToc"
    >
      <div className="relative" style={{ height: totalSize }}>
        {items.map(({ index, start, size }) => {
          const book = sortedBooks[index]
          if (!book) return null

          const displayTitle = getBookDisplayTitle(book)
          const tooltip = getBookTooltip(book)
          const opened = openedBookIds.has(book.id)
          const active = book.id === currentBookId

          const bookButton = (
            <button
              type="button"
              className={clsx(
                'group/library-row focus:ring-ring relative flex w-full items-center truncate py-0 pr-3 pl-5 text-left leading-none outline-none focus:ring-1 focus:ring-inset',
                opened && !active && 'text-foreground/85 bg-(--flow-bg-control)',
                active && clsx(backgroundClassNames.rowActiveClassName, 'text-foreground'),
              )}
              style={{
                height: LIST_ITEM_SIZE,
              }}
              aria-label={tooltip}
              aria-current={active ? 'true' : undefined}
              draggable
              onClick={() => {
                completeTabOpen(reader.openBookFromLibrary(book.id), () => setViewMode('reader'))
              }}
              onDragStart={(e) => {
                e.dataTransfer.setData('text/plain', book.id)
              }}
            >
              <StateLayer
                className={clsx(
                  'transition-colors',
                  active
                    ? 'group-hover/library-row:bg-(--flow-bg-active-hover)'
                    : 'group-hover/library-row:bg-(--flow-bg-control-hover)',
                )}
              />
              {(opened || active) && (
                <span
                  className={clsx(
                    'absolute inset-y-1 left-1 w-0.5 rounded-full',
                    active ? 'w-1 bg-(--flow-accent)' : 'bg-(--flow-accent-border)',
                  )}
                />
              )}
              <span className="relative z-10 flex h-full min-w-0 flex-1 items-center">
                <span className="block min-w-0 truncate" style={{ lineHeight: `${LIST_ITEM_SIZE}px` }}>
                  {displayTitle}
                </span>
              </span>
            </button>
          )

          return (
            <div
              key={book.id}
              className="absolute top-0 right-0 left-0"
              style={{
                height: size,
                transform: `translateY(${start}px)`,
              }}
            >
              <AppTooltip
                content={<BookTooltipContent book={book} />}
                contentStyle={readerPageTooltipContentStyle}
                label={tooltip}
              >
                {bookButton}
              </AppTooltip>
            </div>
          )
        })}
      </div>
    </Pane>
  )
})

interface TocPaneProps {
  keyword: string | undefined
  searchInputRef: RefObject<HTMLInputElement | null>
  setKeyword: (keyword: string) => void
  onCloseSearch: () => void
}

const TocPane: React.FC<TocPaneProps> = (props) => {
  const focusedBookTab = useFocusedBookTabReference()

  if (!focusedBookTab) return <EmptyTocPane />

  return <BookTocPane {...props} tab={focusedBookTab} />
}

function useFocusedBookTabReference() {
  const readerSnapshot = useSnapshot(reader)
  const selectedTabId = readerSnapshot.tabs[readerSnapshot.selectedIndex]?.id

  void selectedTabId
  return reader.focusedBookTab
}

const EmptyTocPane: React.FC = () => {
  const t = useTranslation()

  return <Pane headline={t('toc.title')} overlayScroll stateKey="readerToc" />
}

interface BookTocPaneProps extends TocPaneProps {
  tab: BookTab
}

const BookTocPane: React.FC<BookTocPaneProps> = ({ keyword, onCloseSearch, searchInputRef, setKeyword, tab }) => {
  const t = useTranslation()
  const tabSnapshot = useSnapshot(tab)
  const toc = tab.nav?.toc as INavItem[] | undefined
  const showChapterCount = tabSnapshot.book.configuration?.showTocChapterCount !== false
  const chapterCounts = showChapterCount && toc ? getTocDescendantCounts(toc) : undefined
  const tocVersion = tabSnapshot.tocVersion
  const rows = useMemo(() => {
    void tocVersion
    return flattenToc(toc)
  }, [toc, tocVersion])
  const { outerRef, items, scrollbar, scrollToItem, totalSize } = useListSize(rows.length)
  const stickyRows = getTocStickyRows(rows, scrollbar.scrollTop, scrollbar.viewportHeight, LIST_ITEM_SIZE)
  const stickyIndices = new Set(stickyRows.map(({ index }) => index))
  const lastSticky = stickyRows.at(-1)
  const stickyHeight = lastSticky ? lastSticky.top + LIST_ITEM_SIZE : 0
  const expanded = toc?.some((r) => r.expanded)
  const currentNavItem = tabSnapshot.currentNavItem
  const currentKey = tocItemIdentity(currentNavItem)
  const currentIndex = useMemo(
    () => rows.findIndex(({ item }) => tocItemIdentity(item) === currentKey),
    [currentKey, rows],
  )
  const lastScrolledKey = useRef<string | undefined>(undefined)
  const explicitNavigation = useRef<{ tab: BookTab; pending: boolean; settledKey?: string } | undefined>(undefined)
  const showingResults = keyword !== undefined && keyword.trim() !== ''
  const scrollToTocItem = useCallback(
    (index: number, align: 'auto' | 'start' = 'auto') => {
      const depth = rows[index]?.depth ?? 1
      const limit = tocStickyRowLimit(outerRef.current?.clientHeight ?? 0, LIST_ITEM_SIZE)
      scrollToItem({ index, align, paddingTop: Math.min(depth - 1, limit) * LIST_ITEM_SIZE })
    },
    [outerRef, rows, scrollToItem],
  )
  const activateStickyRow = useCallback(
    (item: INavItem, navigate: () => Promise<unknown>) => {
      const index = rows.findIndex((row) => row.item === item)
      if (index < 0) return
      scrollToTocItem(index, 'start')
      const request: NonNullable<typeof explicitNavigation.current> = { tab, pending: true }
      explicitNavigation.current = request
      void navigate().finally(() => {
        if (explicitNavigation.current !== request) return
        request.pending = false
        request.settledKey = tocItemIdentity(tab.currentNavItem)
      })
    },
    [rows, scrollToTocItem, tab],
  )
  const collapseStickyRow = useCallback(
    (item: INavItem) => {
      const index = rows.findIndex((row) => row.item === item)
      if (index < 0) return
      scrollToTocItem(index, 'start')
      explicitNavigation.current = undefined
      // Keep the parent's scroll anchor while the current chapter remains in the tree.
      const key = tocItemIdentity(tab.currentNavItem)
      lastScrolledKey.current = key ? `${tab.id}:${key}` : undefined
      tab.toggleNavItem(item)
    },
    [rows, scrollToTocItem, tab],
  )

  useEffect(() => {
    if (showingResults) return
    if (!currentKey || currentIndex < 0) {
      lastScrolledKey.current = undefined
      return
    }

    const scrollKey = `${tab.id}:${currentKey}`
    const navigation = explicitNavigation.current
    if (navigation?.tab === tab && (navigation.pending || navigation.settledKey === currentKey)) {
      lastScrolledKey.current = scrollKey
      if (!navigation.pending) explicitNavigation.current = undefined
      return
    }
    explicitNavigation.current = undefined
    if (lastScrolledKey.current === scrollKey) return

    lastScrolledKey.current = scrollKey
    scrollToTocItem(currentIndex)
  }, [currentIndex, currentKey, scrollToTocItem, showingResults, tab])

  return (
    <Pane
      headline={t('toc.title')}
      headerEditor={
        keyword !== undefined ? (
          <TocSearchInput
            inputRef={searchInputRef}
            tab={tab}
            keyword={keyword}
            onChange={setKeyword}
            onClose={onCloseSearch}
          />
        ) : undefined
      }
      alternateBody={
        showingResults ? (
          <TocSearchResults
            key={tabSnapshot.id}
            toc={toc}
            bookRevision={tabSnapshot.book.revision}
            keyword={keyword}
            currentKey={currentKey}
            onActivate={(item) => activateTocItem(tab, item, () => tab.toggleNavItem(item))}
          />
        ) : undefined
      }
      minSize={160}
      overlayScroll
      scrollbar={{ ...scrollbar, scrollRef: outerRef }}
      stateKey="readerToc"
      actions={[
        {
          id: 'search',
          content: (
            <IconButton
              Icon={SearchIcon}
              title={t('toc.search')}
              shortcut={getShortcutChords('tocSearch')[0]}
              onClick={() => useAppStore.getState().openTocSearch()}
            />
          ),
        },
        {
          id: 'toggle-chapter-count',
          content: (
            <IconButton
              Icon={ListOrderedIcon}
              title={t(showChapterCount ? 'toc.hide_chapter_count' : 'toc.show_chapter_count')}
              aria-pressed={showChapterCount}
              className={showChapterCount ? 'bg-(--flow-bg-control-active) text-(--flow-text)' : undefined}
              onClick={() => {
                tab.updateConfiguration({
                  ...tab.book.configuration,
                  showTocChapterCount: !showChapterCount,
                })
              }}
            />
          ),
        },
        {
          id: 'locate-current',
          title: t('action.locate_current'),
          Icon: LocateFixedIcon,
          handle() {
            const tab = reader.focusedBookTab
            const navItem = tab?.currentNavItem
            if (!navItem) return

            const tocVersion = tab.tocVersion
            tab.expandNavPath(navItem)
            explicitNavigation.current = undefined
            lastScrolledKey.current = undefined

            if (!currentKey || tab.tocVersion !== tocVersion || currentIndex < 0) return

            window.requestAnimationFrame(() => {
              lastScrolledKey.current = `${tab.id}:${currentKey}`
              scrollToTocItem(currentIndex)
            })
          },
        },
        {
          id: expanded ? 'collapse-all' : 'expand-all',
          title: t(expanded ? 'action.collapse_all' : 'action.expand_all'),
          Icon: expanded ? FoldVerticalIcon : UnfoldVerticalIcon,
          handle() {
            reader.focusedBookTab?.setNavExpanded(!expanded)
          },
        },
      ]}
      ref={outerRef}
    >
      <div className="sticky top-0 z-10 h-0">
        <div className="relative overflow-hidden shadow-[0_1px_0_var(--flow-border)]" style={{ height: stickyHeight }}>
          {stickyRows.map(({ index, top }, slot) => {
            const row = rows[index]!
            return (
              <div
                key={index}
                className="absolute right-0 left-0 bg-(--flow-bg-sidebar)"
                style={{ top, zIndex: stickyRows.length - slot }}
              >
                <div className="bg-foreground/[0.035]">
                  <TocRow
                    active={tocItemIdentity(row.item) === currentKey}
                    activeClassName={backgroundClassNames.rowActiveClassName}
                    depth={row.depth}
                    chapterCount={chapterCounts?.get(row.item)}
                    item={row.item}
                    itemExpanded={!!row.item.expanded}
                    itemLabel={row.item.label}
                    tab={tab}
                    emptyLabel={EMPTY_ROW_LABEL}
                    onActivate={activateStickyRow}
                    onToggle={collapseStickyRow}
                  />
                </div>
              </div>
            )
          })}
        </div>
      </div>
      <div className="relative" style={{ height: totalSize }}>
        {items.map(({ index, start, size }, slotIndex) => {
          const row = rows[index]
          const item = row?.item
          const identity = tocItemIdentity(item)
          const active = identity === currentKey

          return (
            <div
              key={`toc-slot:${slotIndex}`}
              className="absolute top-0 right-0 left-0"
              style={{
                height: size,
                transform: `translateY(${start}px)`,
                visibility: stickyIndices.has(index) ? 'hidden' : undefined,
              }}
            >
              <TocRow
                active={active}
                activeClassName={backgroundClassNames.rowActiveClassName}
                depth={row?.depth ?? 1}
                chapterCount={item ? chapterCounts?.get(item) : undefined}
                item={item}
                itemExpanded={!!item?.expanded}
                itemLabel={item?.label ?? ''}
                tab={tab}
                emptyLabel={EMPTY_ROW_LABEL}
              />
            </div>
          )
        })}
      </div>
    </Pane>
  )
}

interface TocSearchInputProps {
  inputRef: RefObject<HTMLInputElement | null>
  keyword: string
  tab: BookTab
  onChange: (keyword: string) => void
  onClose: () => void
}

function TocSearchInput({ inputRef, keyword, tab, onChange, onClose }: TocSearchInputProps) {
  const t = useTranslation()
  const { viewVersion } = useSnapshot(tab)
  const frames = useMemo(() => {
    void viewVersion
    return getBookTabFrameWindows(tab)
  }, [tab, viewVersion])
  const cancelSearch = useCallback(
    (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.isComposing ||
        event.defaultPrevented ||
        isReaderShortcutTargetBlocked(event)
      ) {
        return
      }
      event.preventDefault()
      event.stopImmediatePropagation()
      onClose()
    },
    [onClose],
  )
  useLayoutEffect(() => {
    document.addEventListener('keydown', cancelSearch, true)
    return () => document.removeEventListener('keydown', cancelSearch, true)
  }, [cancelSearch])
  useFrameEvent(frames, 'keydown', cancelSearch, CAPTURE_EVENT_OPTIONS)

  return (
    <LibraryFilterInput
      Icon={SearchIcon}
      autoFocus
      inputRef={inputRef}
      aria-label={t('toc.search')}
      placeholder={t('toc.search')}
      value={keyword}
      escapeBehavior="exit"
      focusBehavior="native"
      onExitEditing={onClose}
      onValueChange={onChange}
      clearLabel={t('action.close')}
      onClear={onClose}
    />
  )
}

interface TocRowProps {
  active: boolean
  activeClassName: string
  depth: number
  chapterCount?: number
  item?: INavItem
  itemExpanded: boolean
  itemLabel: string
  tab: BookTab
  emptyLabel: string
  onActivate?: (item: INavItem, navigate: () => Promise<unknown>) => void
  onToggle?: (item: INavItem) => void
}
const TocRow: React.FC<TocRowProps> = memo(
  ({
    active,
    activeClassName,
    depth,
    chapterCount,
    item,
    itemExpanded,
    itemLabel,
    tab,
    emptyLabel,
    onActivate,
    onToggle,
  }) => {
    if (!item) return null
    const { subitems } = item
    const title = itemLabel.trim()
    const toggleItem = () => {
      if (onToggle) {
        onToggle(item)
        return
      }
      tab.toggleNavItem(item)
    }

    return (
      <Row
        as="button"
        active={active}
        activeClassName={activeClassName}
        aria-label={title}
        className="w-full appearance-none border-0 bg-transparent p-0"
        depth={depth}
        emptyLabel={emptyLabel}
        expanded={itemExpanded}
        label={title}
        badge={!!chapterCount}
        badgeCount={chapterCount}
        onClick={() => activateTocItem(tab, item, toggleItem, onActivate)}
        subitems={subitems}
        title={title || undefined}
        toggle={toggleItem}
        tooltipContentStyle={readerPageTooltipContentStyle}
      />
    )
  },
)
TocRow.displayName = 'TocRow'

function activateTocItem(
  tab: BookTab,
  item: INavItem,
  toggle: () => void,
  onActivate?: (item: INavItem, navigate: () => Promise<unknown>) => void,
) {
  const href = item.href ?? ''
  const [, id] = href.split('#')
  const section = href.trim() ? tab.sections?.find((section) => sameHref(section.href, href)) : undefined
  if (!section) {
    if (item.subitems?.length) toggle()
    return
  }

  const navigate = () =>
    id
      ? tab.displayFromSelector(`#${id}`, section, { alignTargetAsSpreadStart: true })
      : tab.displaySectionStart(section, true)
  if (onActivate) onActivate(item, navigate)
  else void navigate()
}
