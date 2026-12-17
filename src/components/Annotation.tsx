import { useEffect, useMemo, useRef } from 'react'
import { useSnapshot } from 'valtio'

import { searchInSection } from '@/models/reader/search'

import {
  annotationFoldColor,
  annotationFoldStyle,
  annotationHighlightOpacity,
  annotationOverlayColor,
} from '../annotation'
import type { BookTab } from '../models/reader'

const definitionPalette = [
  { light: '#dc2626', dark: '#ff4d4d' },
  { light: '#ea580c', dark: '#ff8a00' },
  { light: '#ca8a04', dark: '#fde047' },
  { light: '#16a34a', dark: '#8cff00' },
  { light: '#0891b2', dark: '#22d3ee' },
  { light: '#2563eb', dark: '#4d7cff' },
  { light: '#9333ea', dark: '#c084fc' },
  { light: '#111827', dark: '#f8fafc' },
]

const clickableMarkStyle = {
  cursor: 'pointer',
}

function definitionUnderlineStyle(index: number, dark: boolean) {
  const color = definitionPalette[index % definitionPalette.length]!

  return {
    ...clickableMarkStyle,
    'data-underline-style': 'wavy',
    'data-wave-amplitude': 2,
    'data-wave-gap': 0.5,
    'data-wave-period': 7,
    stroke: dark ? color.dark : color.light,
    'stroke-opacity': 1,
    'stroke-width': 2.2,
  }
}

interface FindMatchProps {
  active: boolean
  tab: BookTab
}
const FindMatches: React.FC<FindMatchProps> = ({ active, tab }) => {
  const { rendition, results, keyword, paginationSnapshot, visibleSectionIndexes, viewVersion } = useSnapshot(tab)
  const hasResults = Boolean(results?.length)
  const layoutVersion = paginationSnapshot?.layoutVersion

  useEffect(() => {
    const query = keyword.trim()
    if (!active || !query || !hasResults) return

    const matches = renderedSearchMatches(tab, query)
    rendition?.annotations.batch(() => {
      matches.forEach((m) => {
        try {
          rendition.annotations.highlight(m.cfi, { layer: 'search' }, undefined, undefined, {
            // tailwind yellow-500
            fill: 'rgba(234, 179, 8, 0.3)',
            'fill-opacity': 'unset',
          })
        } catch (_error) {
          // ignore matched text in `<title>`
        }
      })
    })

    return () => {
      rendition?.annotations.batch(() => {
        matches.forEach((m) => {
          try {
            rendition.annotations.remove(m.cfi, 'highlight', 'search')
          } catch (_error) {
            // ignore removed views
          }
        })
      })
    }
  }, [active, keyword, layoutVersion, rendition?.annotations, hasResults, tab, viewVersion, visibleSectionIndexes])

  return null
}

function renderedSearchMatches(tab: BookTab, keyword: string) {
  const views = tab.rendition?.session.getDisplayedViews() ?? []
  const seen = new Set<string>()
  const matches: Array<{ cfi: string }> = []

  views.forEach((view: any) => {
    try {
      const section = view.section as NonNullable<BookTab['section']>
      section.find(keyword, { includeExcerpt: false }).forEach((match) => {
        if (!match.cfi || seen.has(match.cfi)) return

        seen.add(match.cfi)
        matches.push(match)
      })
    } catch (_error) {
      // ignore matched text in unsupported nodes
    }
  })

  return matches
}

interface DefinitionItem {
  definition: string
  index: number
}

interface DefinitionMatch {
  cfi: string
  index: number
}

const DEFINITION_MATCH_CACHE_LIMIT = 64

function getCachedDefinitionMatches(cache: Map<string, DefinitionMatch[]>, key: string) {
  const matches = cache.get(key)
  if (!matches) return

  cache.delete(key)
  cache.set(key, matches)
  return matches
}

function setCachedDefinitionMatches(cache: Map<string, DefinitionMatch[]>, key: string, matches: DefinitionMatch[]) {
  cache.set(key, matches)

  while (cache.size > DEFINITION_MATCH_CACHE_LIMIT) {
    const oldestKey = cache.keys().next().value
    if (oldestKey === undefined) break
    cache.delete(oldestKey)
  }
}

interface DefinitionsProps {
  active: boolean
  definitions: readonly string[]
  tab: BookTab
  dark: boolean
}
const Definitions: React.FC<DefinitionsProps> = ({ active, definitions, tab, dark }) => {
  const { book, rendition, rendered, visibleSectionIndexes, paginationSnapshot, viewVersion, overlayVersion } =
    useSnapshot(tab)
  const matchCacheRef = useRef<Map<string, DefinitionMatch[]> | undefined>(undefined)
  const matchCacheScopeRef = useRef<string | undefined>(undefined)
  matchCacheRef.current ??= new Map()
  const { definitionItems, definitionKey } = useMemo(() => {
    const definitionItems = definitions.reduce<DefinitionItem[]>((items, definition, index) => {
      const normalized = definition.trim()
      if (normalized) items.push({ definition: normalized, index })
      return items
    }, [])

    return {
      definitionItems,
      definitionKey: definitionItems.map((item) => item.definition).join('\u0000'),
    }
  }, [definitions])
  const matchCacheScope = `${book.id}:${book.revision}:${definitionKey}`
  const layoutVersion = paginationSnapshot?.layoutVersion

  useEffect(() => {
    if (matchCacheScopeRef.current === matchCacheScope) return

    matchCacheScopeRef.current = matchCacheScope
    matchCacheRef.current?.clear()
  }, [matchCacheScope])

  useEffect(() => {
    const annotations = rendition?.annotations
    let cancelled = false
    const drawnCfis: string[] = []
    const currentSections = tab.visibleSections.filter((section) => visibleSectionIndexes.includes(section.index))

    if (!active || !rendered || !annotations || !currentSections.length || !definitionItems.length) {
      return
    }

    void (async () => {
      const matchesBySection = await Promise.all(
        currentSections.map(async (currentSection) => {
          const cacheKey = `${currentSection.index}:${definitionKey}`
          let sectionMatches = matchCacheRef.current
            ? getCachedDefinitionMatches(matchCacheRef.current, cacheKey)
            : undefined

          if (!sectionMatches) {
            await tab.ensureSectionInfo(currentSection)
            if (cancelled) return [] as DefinitionMatch[]

            sectionMatches = definitionItems.flatMap(({ definition, index }) => {
              return searchInSection(currentSection, definition).map(({ cfi }) => ({ cfi, index }))
            })
            if (matchCacheRef.current) {
              setCachedDefinitionMatches(matchCacheRef.current, cacheKey, sectionMatches)
            }
          }

          return sectionMatches
        }),
      )

      if (cancelled) return

      const matches = matchesBySection.flat()

      annotations.batch(() => {
        matches.forEach((match) => {
          const styles = definitionUnderlineStyle(match.index, dark)

          try {
            annotations.underline(
              match.cfi,
              undefined,
              (event?: Event) => {
                event?.preventDefault()
                event?.stopPropagation()
                tab.setAnnotationRange(match.cfi, event?.currentTarget)
              },
              'flow-definition-underline',
              styles,
            )
            drawnCfis.push(match.cfi)
          } catch (_error) {
            // ignore matched text in `<title>`
          }
        })
      })
    })().catch((error) => {
      if (!cancelled) console.error(error)
    })

    return () => {
      cancelled = true
      annotations.batch(() => {
        drawnCfis.forEach((cfi) => {
          try {
            annotations.remove(cfi, 'underline')
          } catch (_error) {
            // ignore removed views
          }
        })
      })
    }
  }, [
    active,
    dark,
    definitionItems,
    definitionKey,
    overlayVersion,
    layoutVersion,
    rendered,
    rendition?.annotations,
    tab,
    visibleSectionIndexes,
    viewVersion,
  ])

  return null
}

interface AnnotationsProps {
  active: boolean
  dark: boolean
  tab: BookTab
}
export const Annotations: React.FC<AnnotationsProps> = ({ active, dark, tab }) => {
  const { overlayState, visibleSectionIndexes, viewVersion, overlayVersion, rendition, paginationSnapshot } =
    useSnapshot(tab)
  const layoutVersion = paginationSnapshot?.layoutVersion

  useEffect(() => {
    const annotations = rendition?.annotations
    if (!active || !annotations) return
    const visibleSectionIndexSet = new Set(visibleSectionIndexes)
    const visibleAnnotations = overlayState.annotations.filter((annotation) =>
      visibleSectionIndexSet.has(annotation.spine.index),
    )
    if (!visibleAnnotations.length) return

    annotations.batch(() => {
      for (const annotation of visibleAnnotations) {
        const foldColor = annotation.notes?.trim() ? annotationFoldColor(annotation.color, dark) : ''
        try {
          annotations.highlight(
            annotation.cfi,
            undefined,
            (event?: Event) => {
              event?.preventDefault()
              event?.stopPropagation()
              tab.setAnnotationRange(annotation.cfi, event?.currentTarget)
            },
            undefined,
            {
              ...clickableMarkStyle,
              ...annotationFoldStyle,
              'data-overlap-group': 'flow-annotations',
              'data-overlap-opacity': `var(--flow-annotation-highlight-opacity, ${annotationHighlightOpacity.defaultValue / 100})`,
              'data-note-fold-color': foldColor,
              fill: annotationOverlayColor(annotation.color),
              'fill-opacity': 1,
              'mix-blend-mode': 'normal',
            },
          )
        } catch (_error) {
          // Ignore annotations whose range no longer resolves in the visible view.
        }
      }
    })

    return () => {
      annotations.batch(() => {
        for (const annotation of visibleAnnotations) {
          annotations.remove(annotation.cfi, 'highlight')
        }
      })
    }
  }, [
    active,
    dark,
    overlayState.annotations,
    layoutVersion,
    visibleSectionIndexes,
    viewVersion,
    overlayVersion,
    rendition?.annotations,
    tab,
  ])

  return (
    <>
      <FindMatches active={active} tab={tab} />
      <Definitions active={active} definitions={overlayState.definitions} tab={tab} dark={dark} />
    </>
  )
}
