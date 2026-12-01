import { useEffect, useMemo, useState } from 'react'

import {
  createLiteralSearchField,
  createTextSearchQuery,
  hasSearchSymbol,
  matchesTextSearch,
  type TextSearchIndex,
} from './textSearch'

type PinyinSearch = typeof import('./pinyinTextSearch')

export function getSearchName(item: { name: string }) {
  return item.name
}

function searchField(value: string) {
  const field = createLiteralSearchField(value)
  let pinyinIndex: TextSearchIndex | undefined
  return {
    ...field,
    matchesPinyin(word: string, pinyin: PinyinSearch) {
      if (!field.hasHan) return false
      pinyinIndex ??= pinyin.createTextSearchIndex([value])
      return matchesTextSearch(pinyinIndex, [word])
    },
  }
}

export function useTextSearch<T>(
  items: readonly T[],
  input: string,
  valuesFor: (item: T) => string | readonly string[],
) {
  return useTextSearchMatches(items, input, valuesFor).matches
}

export function useTextSearchMatches<T>(
  items: readonly T[],
  input: string,
  valuesFor: (item: T) => string | readonly string[],
) {
  const query = useMemo(() => createTextSearchQuery(input), [input])
  const active = query.length > 0
  const rows = useMemo(() => {
    if (!active) return undefined
    return items.map((item) => {
      const values = valuesFor(item)
      return { item, fields: (typeof values === 'string' ? [values] : values).map(searchField) }
    })
  }, [active, items, valuesFor])
  const [pinyin, setPinyin] = useState<PinyinSearch>()
  const { matches, needsPinyin } = useMemo(() => {
    if (!rows) return { matches: items, needsPinyin: false }
    const matches: T[] = []
    let needsPinyin = false
    const symbolWords = new Set(query.filter(hasSearchSymbol))
    for (const { item, fields } of rows) {
      const missing = query.filter(
        (word) =>
          !fields.some((field) => {
            const { literal, wordInitials } = field.spelling(symbolWords.has(word))
            return literal.includes(word) || wordInitials.includes(word)
          }),
      )
      if (missing.length) {
        if (!missing.every((word) => /[a-z]/.test(word)) || !fields.some((f) => f.hasHan)) continue
        if (!pinyin) {
          needsPinyin = true
          continue
        }
        if (!missing.every((word) => fields.some((field) => field.matchesPinyin(word, pinyin)))) continue
      }
      matches.push(item)
    }
    return { matches, needsPinyin }
  }, [items, pinyin, query, rows])

  useEffect(() => {
    if (!needsPinyin) return
    let current = true
    void import('./pinyinTextSearch')
      .then((module) => {
        if (current) setPinyin(module)
      })
      .catch(console.error)
    return () => {
      current = false
    }
  }, [needsPinyin, query])

  return { matches, query, findPinyinMatch: pinyin?.findPinyinTextSearchMatch }
}
