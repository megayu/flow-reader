import { pinyin, polyphonic } from 'pinyin-pro'

import {
  compactSearchText,
  createPolyphonicMatcher,
  createTextSearchUnits,
  getTextSearchCharacterRanges,
  hasSearchSymbol,
  type TextSearchCandidate,
  type TextSearchIndex,
} from './textSearch'

interface SearchSpelling {
  characters: TextSearchCandidate
  abbreviateWords: boolean
}

function createTextSearchCandidates(value: string, preserveSeparators: boolean) {
  const units = createTextSearchUnits(value, preserveSeparators)
  if (!units.length) return []

  const hanText = units
    .filter((unit) => unit.kind === 'han')
    .map((unit) => unit.text)
    .join('')
  const hanInitials = hanText
    ? pinyin(hanText, {
        pattern: 'first',
        toneType: 'none',
        type: 'array',
      })
    : []
  let hanIndex = 0
  const literal = units.map((unit) => unit.text).join('')
  const hybrid = units.map((unit) => (unit.kind === 'han' ? hanInitials[hanIndex++] || unit.text : unit.text)).join('')
  hanIndex = 0
  const initials = units
    .map((unit) => (unit.kind === 'han' ? hanInitials[hanIndex++] || unit.text : Array.from(unit.text)[0]))
    .join('')

  const candidates: SearchSpelling[] = [
    { characters: literal, abbreviateWords: false },
    { characters: hybrid, abbreviateWords: false },
    { characters: initials, abbreviateWords: true },
  ]
  if (!hanText) return candidates
  const alternatives = polyphonic(hanText, { pattern: 'first', toneType: 'none', type: 'array' }).map((options) =>
    [...new Set(options)].join(''),
  )
  if (alternatives.some((options) => options.length > 1)) {
    for (const abbreviateWords of [false, true]) {
      hanIndex = 0
      const characters = units.flatMap((unit) => {
        if (unit.kind === 'han') return [alternatives[hanIndex++] || unit.text]
        const letters = Array.from(unit.text)
        return abbreviateWords ? letters.slice(0, 1) : letters
      })
      candidates.push({ characters, abbreviateWords })
      if (hybrid === initials) break
    }
  }
  return candidates
}

export function createTextSearchIndex(values: readonly string[]): TextSearchIndex {
  const index = new Set<TextSearchCandidate>()
  for (const value of values) {
    const preserveSeparators = hasSearchSymbol(value.normalize('NFKC'))
    for (const { characters } of createTextSearchCandidates(value, preserveSeparators)) {
      index.add(characters)
      if (preserveSeparators) {
        // Derive the loose spelling from the same readings, including polyphonic alternatives.
        index.add(typeof characters === 'string' ? compactSearchText(characters) : characters.filter(compactSearchText))
      }
    }
  }
  return [...index]
}

export function findPinyinTextSearchMatch(value: string, keyword: string) {
  const preserveSeparators = hasSearchSymbol(keyword)
  const candidates = createTextSearchCandidates(value, preserveSeparators)
  const findPolyphonic = createPolyphonicMatcher(keyword)
  const length = Array.from(keyword).length
  for (const { characters, abbreviateWords } of candidates) {
    let start: number
    if (typeof characters === 'string') {
      const offset = characters.indexOf(keyword)
      if (offset < 0) continue
      start = Array.from(characters.slice(0, offset)).length
    } else {
      start = findPolyphonic(characters)
      if (start < 0) continue
    }
    const ranges = getTextSearchCharacterRanges(value, abbreviateWords, preserveSeparators)
    const first = ranges[start]
    const last = ranges[start + length - 1]
    if (first && last) return { start: first.start, end: last.end }
  }
}
