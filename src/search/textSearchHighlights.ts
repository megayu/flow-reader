import {
  createLiteralSearchField,
  getTextSearchCharacterRanges,
  hasSearchSymbol,
  type TextSearchRange,
} from './textSearch'

export type FindPinyinMatch = (value: string, keyword: string) => TextSearchRange | undefined

function literalRanges(value: string, candidate: string, keyword: string, abbreviateWords: boolean) {
  const matches: TextSearchRange[] = []
  let offset = candidate.indexOf(keyword)
  if (offset < 0) return matches

  // indexOf returns UTF-16 offsets. The source map has one entry per Unicode code point.
  const sourceRanges = getTextSearchCharacterRanges(value, abbreviateWords, hasSearchSymbol(keyword))
  const length = Array.from(keyword).length
  let characterIndex = Array.from(candidate.slice(0, offset)).length
  while (true) {
    const first = sourceRanges[characterIndex]
    const last = sourceRanges[characterIndex + length - 1]
    if (first && last) matches.push({ start: first.start, end: last.end })

    const next = candidate.indexOf(keyword, offset + keyword.length)
    if (next < 0) return matches
    characterIndex += Array.from(candidate.slice(offset, next)).length
    offset = next
  }
}

export function findTextSearchHighlights(value: string, query: readonly string[], findPinyinMatch?: FindPinyinMatch) {
  const field = createLiteralSearchField(value)
  return query.flatMap((keyword) => {
    if (!keyword) return []
    const spelling = field.spelling(hasSearchSymbol(keyword))
    const literal = literalRanges(value, spelling.literal, keyword, false)
    if (literal.length) return literal

    const initials = literalRanges(value, spelling.wordInitials, keyword, true)
    if (initials.length) return initials

    const pinyin = field.hasHan && /[a-z]/u.test(keyword) && findPinyinMatch?.(value, keyword)
    return pinyin ? [pinyin] : []
  })
}
