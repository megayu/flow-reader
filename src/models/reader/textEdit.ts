import type { BookRecord, BookTextReplaceTarget } from '../../storage/types'

export function normalizeTextReplacement(
  book: Pick<BookRecord, 'managed' | 'sourceFormat'>,
  target: Pick<BookTextReplaceTarget, 'paragraphIndex'>,
  value: string,
) {
  // XML 1.0 excludes these code points. Unicode mode keeps valid surrogate pairs intact.
  const text = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff\ufffe\uffff]/gu, '')
  if (!book.managed || book.sourceFormat !== 'txt' || target.paragraphIndex === undefined) return text

  let start = 0
  let end = text.length
  while (text[start] === '\r' || text[start] === '\n') start++
  while (end > start && (text[end - 1] === '\r' || text[end - 1] === '\n')) end--
  return text.slice(start, end)
}
