import type { BookRecord, BookTextReplaceTarget } from '../../storage/types'

export function normalizeTextReplacement(
  book: Pick<BookRecord, 'managed' | 'sourceFormat'>,
  target: Pick<BookTextReplaceTarget, 'paragraphIndex'>,
  text: string,
) {
  if (!book.managed || book.sourceFormat !== 'txt' || target.paragraphIndex === undefined) return text

  let start = 0
  let end = text.length
  while (text[start] === '\r' || text[start] === '\n') start++
  while (end > start && (text[end - 1] === '\r' || text[end - 1] === '\n')) end--
  return text.slice(start, end)
}
