import { useLayoutEffect, useMemo } from 'react'
import Highlighter from 'react-highlight-words'

import { useListSize } from '@/hooks/useList'
import { useTranslation } from '@/hooks/useTranslation'
import type { INavItem } from '@/models/reader'
import { tocItemIdentity } from '@/reader/tocLayout'
import { createTocTitleSearch, getTocTitleHighlights, type TocTitleSearch } from '@/reader/tocTitleSearch'
import { useTextSearchMatches } from '@/search/useTextSearch'

import { OverlayScroll } from '../base/PaneView'

import { SearchResultRow } from './SearchResultRow'

interface TocSearchEntry {
  index: number
  item: INavItem
  heading: TocTitleSearch
  parent?: TocSearchEntry
}

function indexToc(toc: readonly INavItem[] = []) {
  const rows: TocSearchEntry[] = []
  const stack: { item: INavItem; parent?: TocSearchEntry }[] = toc.map((item) => ({ item })).reverse()
  while (stack.length) {
    const { item, parent } = stack.pop()!
    const row = { index: rows.length, item, heading: createTocTitleSearch(item.label.trim()), parent }
    rows.push(row)
    const children = item.subitems ?? []
    for (let index = children.length - 1; index >= 0; index--) {
      stack.push({ item: children[index]!, parent: row })
    }
  }
  return rows
}

function searchValues({ heading }: TocSearchEntry) {
  return heading.values
}

function getParentPath(entry: TocSearchEntry) {
  const parents: string[] = []
  for (let parent = entry.parent; parent; parent = parent.parent) parents.push(parent.item.label)
  return parents.reverse().join(' / ').trim()
}

interface TocSearchResultsProps {
  toc: readonly INavItem[] | undefined
  bookRevision: number
  keyword: string
  currentKey: string | undefined
  onActivate: (item: INavItem) => void
}

export function TocSearchResults({ toc, bookRevision, keyword, currentKey, onActivate }: TocSearchResultsProps) {
  const t = useTranslation()
  const rows = useMemo(() => {
    // Editing a TXT heading updates its label in place and advances the book revision.
    void bookRevision
    return indexToc(toc)
  }, [toc, bookRevision])
  const { matches, query, findPinyinMatch } = useTextSearchMatches(rows, keyword, searchValues)
  const count = query.length ? matches.length : 0
  const { outerRef, items, scrollbar, totalSize } = useListSize(count)

  useLayoutEffect(() => {
    if (outerRef.current && keyword) outerRef.current.scrollTop = 0
  }, [keyword, outerRef])

  return (
    <>
      <div className="text-muted-foreground px-3 py-2 text-base">{t('toc.search_results', count)}</div>
      <OverlayScroll
        ref={outerRef}
        className="text-muted-foreground text-base"
        containerClassName="min-h-0 flex-1"
        reserveScrollbarWidth
        scrollbar={{ ...scrollbar, scrollRef: outerRef }}
      >
        <div className="relative" style={{ height: totalSize }}>
          {items.map(({ index, start, size }) => {
            const entry = matches[index]
            if (!entry) return null
            const { heading, item } = entry
            const active = tocItemIdentity(item) === currentKey
            const children = item.href?.trim() ? undefined : item.subitems
            const activate = () => onActivate(item)

            return (
              <div
                key={entry.index}
                className="absolute top-0 right-0 left-0"
                style={{ height: size, transform: `translateY(${start}px)` }}
              >
                <SearchResultRow
                  as="button"
                  className="w-full"
                  active={active}
                  aria-current={active ? 'true' : undefined}
                  label={heading.label}
                  description={getParentPath(entry)}
                  subitems={children}
                  expanded={item.expanded}
                  onClick={activate}
                  toggle={activate}
                >
                  {heading.label && (
                    <Highlighter
                      highlightClassName="match-highlight"
                      searchWords={[]}
                      textToHighlight={heading.label}
                      findChunks={() =>
                        getTocTitleHighlights(heading, query, findPinyinMatch).map((range) => ({
                          ...range,
                          searchIndex: 0,
                        }))
                      }
                    />
                  )}
                </SearchResultRow>
              </div>
            )
          })}
        </div>
      </OverlayScroll>
    </>
  )
}
