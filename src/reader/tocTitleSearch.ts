import type { TextSearchRange } from '@/search/textSearch'
import { type FindPinyinMatch, findTextSearchHighlights } from '@/search/textSearchHighlights'

// The three fixed Chinese TXT heading rules, with the leading number captured for search.
const numberedHeading =
  /^(?<prefix>\s*第\s*)(?<number>[0-9一二三四五六七八九十零〇百千万两壹贰叁肆伍陆柒捌玖拾佰仟]+)\s*[章回节卷部集篇]/u
const extraHeading = /^(?<prefix>\s*番外\s*)(?<number>[0-9一二三四五六七八九十零〇百千万两壹贰叁肆伍陆柒捌玖拾佰仟]+)/u
const chineseDigits = new Map(
  ['零〇', '一壹', '二两贰', '三叁', '四肆', '五伍', '六陆', '七柒', '八捌', '九玖'].flatMap((characters, value) =>
    Array.from(characters, (character) => [character, String(value)] as const),
  ),
)
const chineseUnits = new Map([
  ['十', 10],
  ['拾', 10],
  ['百', 100],
  ['佰', 100],
  ['千', 1000],
  ['仟', 1000],
  ['万', 10000],
])

function getLeadingZeros(digits: string) {
  return /^0+/u.exec(digits)?.[0] ?? ''
}

function toArabicNumber(digits: string) {
  if (/^\d+$/u.test(digits)) return digits

  const leadingZeros = getLeadingZeros(digits)
  let total = 0
  let section = 0
  let pending: number | undefined
  for (const character of digits.slice(leadingZeros.length)) {
    const unit = chineseUnits.get(character)
    if (!unit) {
      pending = (pending ?? 0) * 10 + Number(character)
      continue
    }
    if (unit === 10000) {
      total += (section + (pending ?? (section ? 0 : 1))) * unit
      section = 0
    } else {
      // In 零十二 the zero marks a skipped place and 十 supplies the implicit one.
      const multiplier = unit === 10 && pending === 0 ? 1 : (pending ?? 1)
      section += multiplier * unit
    }
    pending = undefined
  }
  const result = total + section + (pending ?? 0)
  if (Number.isSafeInteger(result)) return leadingZeros + result
}

interface ConvertedHeadingNumber {
  start: number
  source: string
  digits: string
}

export interface TocTitleSearch {
  label: string
  values: readonly string[]
  converted?: ConvertedHeadingNumber
}

export function createTocTitleSearch(label: string): TocTitleSearch {
  const match = numberedHeading.exec(label) ?? extraHeading.exec(label)
  if (!match?.groups) return { label, values: [label] }
  const suffix = label.slice(match[0].length)
  if (suffix && (suffix.length < 2 || !/^\s/u.test(suffix) || suffix.trimStart().includes('\n'))) {
    return { label, values: [label] }
  }

  const { prefix, number: originalNumber } = match.groups
  const source = Array.from(originalNumber!, (character) => chineseDigits.get(character) ?? character).join('')
  const number = toArabicNumber(source)
  if (!number || number === originalNumber) return { label, values: [label] }

  const start = prefix!.length
  const end = start + originalNumber!.length
  return {
    label,
    values: [label, label.slice(0, start) + number + label.slice(end)],
    converted: { start, source, digits: number },
  }
}

function getConvertedDigitRanges(source: string, digits: string): TextSearchRange[] {
  if (source === digits) return Array.from(digits, (_, start) => ({ start, end: start + 1 }))

  const positions = new Array<number | undefined>(digits.length).fill(undefined)
  const leadingZeros = getLeadingZeros(source).length
  for (let index = 0; index < leadingZeros; index++) positions[index] = index

  let place = 0
  let sectionPlace = 0
  // Walk from the ones place towards the left. 万 shifts the preceding section by four places.
  for (let index = source.length - 1; index >= leadingZeros; index--) {
    const unit = chineseUnits.get(source[index]!)
    let digit = source[index]
    if (unit === 10000) {
      sectionPlace = 4
      place = sectionPlace
      digit = index === leadingZeros ? '1' : undefined
    } else if (unit) {
      place = sectionPlace + Math.log10(unit)
      const previous = source[index - 1]
      const implicitOne =
        index === leadingZeros || (previous && chineseUnits.has(previous)) || (unit === 10 && previous === '0')
      digit = implicitOne ? '1' : undefined
    }

    const position = digits.length - 1 - place
    if (digit && position >= leadingZeros && digit === digits[position]) positions[position] = index
    if (digit !== undefined) place++
  }

  const ranges: TextSearchRange[] = []
  let previousOffset = -1
  positions.push(source.length) // Close any trailing gap, e.g. the two zeroes in 三百.
  for (const [digitIndex, offset] of positions.entries()) {
    if (offset === undefined || offset <= previousOffset) continue
    if (ranges.length < digitIndex) {
      // A written 零 covers consecutive missing zeroes. Otherwise use the intervening place unit.
      const start = source[offset] === '0' ? offset : Math.min(previousOffset + 1, source.length - 1)
      const end = Math.max(start + 1, offset)
      while (ranges.length < digitIndex) ranges.push({ start, end })
    }
    if (offset < source.length) ranges.push({ start: offset, end: offset + 1 })
    previousOffset = offset
  }
  return ranges
}

function toOriginalTitleRanges(matches: TextSearchRange[], { start, source, digits }: ConvertedHeadingNumber) {
  const digitRanges = getConvertedDigitRanges(source, digits)
  function originalOffset(index: number, edge: 'start' | 'end') {
    const digit = digitRanges[index - start]
    if (digit) return start + digit[edge]
    const shift = index < start ? 0 : source.length - digits.length
    return index + shift + (edge === 'end' ? 1 : 0)
  }
  // Ranges are half-open: map the first and last matched characters.
  return matches.map(({ start, end }) => ({
    start: originalOffset(start, 'start'),
    end: originalOffset(end - 1, 'end'),
  }))
}

export function getTocTitleHighlights(
  heading: TocTitleSearch,
  query: readonly string[],
  findPinyinMatch?: FindPinyinMatch,
) {
  const ranges = heading.values.flatMap((value) => {
    const matches = findTextSearchHighlights(value, query, findPinyinMatch)
    if (value === heading.label || !heading.converted || !matches.length) return matches
    return toOriginalTitleRanges(matches, heading.converted)
  })

  const merged: TextSearchRange[] = []
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1)
    if (last && range.start < last.end) last.end = Math.max(last.end, range.end)
    else merged.push(range)
  }
  return merged
}
