import { cleanBookText } from '../book'
import { bookCollator } from '../collation'
import type { BookRecord, LibraryTagRecord, ReadingStatus } from '../storage'

export interface LibraryAuthorOption {
  name: string
  pinned: boolean
}

export interface LibraryTagOption {
  id: string
  name: string
  pinned: boolean
}

export function getBookAuthor(book: BookRecord) {
  return cleanBookText(book.metadata.creator)
}

export function cleanLibraryTagName(value: string) {
  return cleanBookText(value)
}

export function sameLibraryTagName(a: string, b: string) {
  return cleanLibraryTagName(a).toLocaleLowerCase() === cleanLibraryTagName(b).toLocaleLowerCase()
}

export function orderLibraryTags(tags: LibraryTagRecord[], pinnedTags: string[] = []) {
  const sortedTags = [...tags].sort((a, b) => bookCollator.compare(a.name, b.name))
  if (!pinnedTags.length) return sortedTags

  const tagById = new Map(sortedTags.map((tag) => [tag.id, tag]))
  const pinned = uniqueStringValues(pinnedTags).filter((tagId) => tagById.has(tagId))
  const pinnedSet = new Set(pinned)

  return [...pinned.map((tagId) => tagById.get(tagId)!), ...sortedTags.filter((tag) => !pinnedSet.has(tag.id))]
}

export function matchesLibraryStatusFilter(book: BookRecord, statusFilters: ReadingStatus[]) {
  if (!statusFilters.length) return true

  return !!book.readingStatus && statusFilters.includes(book.readingStatus)
}

export function filterBooksByLibraryFilters(
  books: BookRecord[],
  statusFilters: ReadingStatus[],
  authorFilters: string[],
  tagFilters: string[] = [],
) {
  if (!statusFilters.length && !authorFilters.length && !tagFilters.length) return books

  const authors = new Set(authorFilters)
  const tags = new Set(tagFilters)

  return books.filter((book) => {
    if (!matchesLibraryStatusFilter(book, statusFilters)) return false
    if (authors.size && !authors.has(getBookAuthor(book))) return false
    if (!tags.size) return true

    return (book.tagIds ?? []).some((tagId) => tags.has(tagId))
  })
}

export function getLibraryAuthorOptions(
  books: BookRecord[],
  statusFilters: ReadingStatus[],
  pinnedAuthors: string[] = [],
): LibraryAuthorOption[] {
  const authorNames = new Set<string>()

  books.forEach((book) => {
    if (!matchesLibraryStatusFilter(book, statusFilters)) return

    const author = getBookAuthor(book)
    if (author) authorNames.add(author)
  })

  const sortedAuthors = Array.from(authorNames).sort((a, b) => bookCollator.compare(a, b))
  if (!pinnedAuthors.length) return sortedAuthors.map((name) => ({ name, pinned: false }))

  const pinned = uniqueStringValues(pinnedAuthors).filter((author) => authorNames.has(author))
  const pinnedSet = new Set(pinned)

  const options = pinned.map((name) => ({ name, pinned: true }))
  for (const name of sortedAuthors) {
    if (!pinnedSet.has(name)) options.push({ name, pinned: false })
  }
  return options
}

export function pruneLibraryAuthorFilters(authorFilters: string[], authorOptions: LibraryAuthorOption[]) {
  if (!authorFilters.length) return []
  const availableAuthors = new Set(authorOptions.map((option) => option.name))

  return uniqueStringValues(authorFilters).filter((author) => availableAuthors.has(author))
}

export function getLibraryTagOptions(
  books: BookRecord[],
  statusFilters: ReadingStatus[],
  tags: LibraryTagRecord[],
  pinnedTags: string[] = [],
): LibraryTagOption[] {
  const pinnedSet = new Set(uniqueStringValues(pinnedTags))
  const toOption = (tag: LibraryTagRecord) => ({ id: tag.id, name: tag.name, pinned: pinnedSet.has(tag.id) })
  if (!statusFilters.length) return orderLibraryTags(tags, pinnedTags).map(toOption)

  const availableTags = new Set<LibraryTagRecord>()
  const tagById = new Map(tags.map((tag) => [tag.id, tag]))

  for (const book of books) {
    if (!matchesLibraryStatusFilter(book, statusFilters)) continue
    for (const id of book.tagIds ?? []) {
      const tag = tagById.get(id)
      if (tag) availableTags.add(tag)
    }
  }

  return orderLibraryTags([...availableTags], pinnedTags).map(toOption)
}

export function pruneLibraryTagFilters(tagFilters: string[], tagOptions: LibraryTagOption[]) {
  if (!tagFilters.length) return []
  const availableTags = new Set(tagOptions.map((option) => option.id))

  return uniqueStringValues(tagFilters).filter((tagId) => availableTags.has(tagId))
}

export function toggleFilterValue<T extends string>(filters: readonly T[], value: NoInfer<T>): T[] {
  return filters.includes(value) ? filters.filter((item) => item !== value) : [...filters, value]
}

export function areStringListsEqual(a: string[], b: string[]) {
  return a.length === b.length && a.every((item, index) => item === b[index])
}

export function uniqueStringValues(values: string[]) {
  const seen = new Set<string>()
  const result: string[] = []

  values.forEach((value) => {
    const normalized = cleanBookText(value)
    if (!normalized || seen.has(normalized)) return

    seen.add(normalized)
    result.push(normalized)
  })

  return result
}
