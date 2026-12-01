interface TextSearchUnit {
  kind: 'han' | 'word' | 'separator'
  text: string
}

export type TextSearchCandidate = string | readonly string[]

export type TextSearchIndex = readonly TextSearchCandidate[]
export type TextSearchQuery = readonly string[]
export interface TextSearchRange {
  start: number
  end: number
}

const hanCharacterPattern = /\p{Script=Han}/u
const wordCharacterPattern = /[\p{Letter}\p{Number}]/u
let textSearchSegmenter: Intl.Segmenter | undefined

export function hasSearchSymbol(value: string) {
  return /[\p{Punctuation}\p{Symbol}]/u.test(value)
}

export function createTextSearchUnits(value: string, preserveSeparators = false) {
  const units: TextSearchUnit[] = []
  let word = ''

  const finishWord = () => {
    if (!word) return
    units.push({ kind: 'word', text: word })
    word = ''
  }

  for (const character of value.normalize('NFKC').toLowerCase()) {
    if (hanCharacterPattern.test(character)) {
      finishWord()
      units.push({ kind: 'han', text: character })
      continue
    }

    if (wordCharacterPattern.test(character)) {
      word += character
      continue
    }

    finishWord()
    if (preserveSeparators) units.push({ kind: 'separator', text: character })
  }
  finishWord()

  return units
}

export function getTextSearchCharacterRanges(value: string, abbreviateWords = false, preserveSeparators = false) {
  const canonical = value.normalize('NFKC')
  const normalized = canonical.toLowerCase()
  let projection: TextSearchRange[] | undefined
  if (canonical !== value || normalized.length !== value.length) {
    projection = []
    const segments =
      typeof Intl.Segmenter === 'function'
        ? Array.from((textSearchSegmenter ??= new Intl.Segmenter()).segment(value), ({ segment }) => segment)
        : (value.match(/.\p{Mark}*/gsu) ?? [])
    let start = 0
    for (const segment of segments) {
      const range = { start, end: start + segment.length }
      const length = segment.normalize('NFKC').toLowerCase().length
      for (let i = 0; i < length; i++) projection.push(range)
      start = range.end
    }
  }

  let inWord = false
  let offset = 0
  const ranges: TextSearchRange[] = []
  for (const character of normalized) {
    const han = hanCharacterPattern.test(character)
    const word = !han && wordCharacterPattern.test(character)
    if (han || (word ? !abbreviateWords || !inWord : preserveSeparators)) {
      ranges.push(projection?.[offset] ?? { start: offset, end: offset + character.length })
    }
    inWord = word
    offset += character.length
  }
  return ranges
}

function literalSpelling(units: TextSearchUnit[]) {
  return {
    literal: units.map((unit) => unit.text).join(''),
    // Word initials must not match across intervening Han characters.
    wordInitials: units.map((unit) => (unit.kind === 'han' ? '\0' : Array.from(unit.text)[0])).join(''),
  }
}

export function createLiteralSearchField(value: string) {
  const units = createTextSearchUnits(value)
  const compact = literalSpelling(units)
  let withSeparators: typeof compact | undefined
  return {
    hasHan: units.some((unit) => unit.kind === 'han'),
    spelling(preserveSeparators: boolean) {
      if (!preserveSeparators) return compact
      return (withSeparators ??= literalSpelling(createTextSearchUnits(value, true)))
    },
  }
}

export function compactSearchText(value: string) {
  return value.replace(/[^\p{Letter}\p{Number}]/gu, '')
}

export function createTextSearchQuery(value: string): TextSearchQuery {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .trim()
    .split(/\s+/u)
    .map((word) => (hasSearchSymbol(word) ? word : compactSearchText(word)))
    .filter(Boolean)
}

export function matchesTextSearch(index: TextSearchIndex, query: string | TextSearchQuery) {
  const keywords = typeof query === 'string' ? createTextSearchQuery(query) : query

  return keywords.every((keyword) => {
    if (index.some((candidate) => typeof candidate === 'string' && candidate.includes(keyword))) return true
    if (index.every((candidate) => typeof candidate === 'string')) return false

    const find = createPolyphonicMatcher(keyword)
    return index.some((candidate) => typeof candidate !== 'string' && find(candidate) >= 0)
  })
}

export function createPolyphonicMatcher(keyword: string) {
  // Shift-And tracks all matching prefixes without expanding polyphonic combinations.
  const masks = new Map<string, bigint>()
  let bit = 1n
  let length = 0
  for (const character of keyword) {
    masks.set(character, (masks.get(character) ?? 0n) | bit)
    bit <<= 1n
    length++
  }
  const complete = bit >> 1n
  return (candidate: readonly string[]) => {
    let matched = 0n
    for (let index = 0; index < candidate.length; index++) {
      let mask = 0n
      for (const character of candidate[index]!) mask |= masks.get(character) ?? 0n
      matched = ((matched << 1n) | 1n) & mask
      if ((matched & complete) !== 0n) return index - length + 1
    }
    return -1
  }
}
