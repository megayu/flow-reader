import type { PackagingMetadataObject } from '@flow/epub-engine/packaging'

import type { Annotation } from '../annotation'
import type { BookTypographyOverrides } from '../reader/configuration'

export interface CoverRecord {
  id: string
  cover: string | null
}

export interface TextImportEncodingOption {
  id: string
  label: string
}

export interface TextImportChapterPreview {
  title: string
  level: number
  role: 'group' | 'chapter'
}

export interface TextImportPreview {
  path: string
  filename: string
  title: string
  creator?: string
  encoding: string
  encodingLabel: string
  confidence: 'high' | 'medium' | 'low' | 'failed'
  status: 'ready' | 'needsReview' | 'error' | 'skipped'
  selected: boolean
  message?: string | null
  sample: string
  chapters: TextImportChapterPreview[]
}

export interface TextImportSelection {
  path: string
  encoding?: string
  title?: string
  creator?: string
}

export type BookSourceFormat = 'epub' | 'txt'
export type BookExportFormat = 'epub' | 'txt'
export type ImportSourceStorage = 'managed' | 'referenced'
export type BookSourceStatus = 'available' | 'missing' | 'unreadable'
export interface ReadingMetricsSection {
  readonly href: string
  readonly start: number
  readonly end: number
}

export interface ReadingMetrics {
  readonly version: number
  readonly totalLength: number
  readonly sections: readonly ReadingMetricsSection[]
}

export interface BookReaderSource {
  mode: 'opf'
  url: string
  rootUrl?: string
  readingMetrics?: ReadingMetrics
  imageCandidates?: string[]
}

export interface BookReaderPreparation {
  source: BookReaderSource
  updatedBook?: BookRecord
}

export interface BookTextReplaceTarget {
  sectionHref: string
  textNodeIndex: number
  textNodeText: string
  startOffset: number
  endOffset: number
  paragraphIndex?: number
  headingPartIndex?: number
}

export interface BookTextReplaceResult {
  book: BookRecord
  sectionHref: string
  changed: boolean
}

export interface ReadingSpreadPageRecord {
  sectionIndex: number
  pageIndex: number
}

export const READING_SPREAD_VERSION = 1 as const

export interface ReadingSpreadRecord extends ReadingSpreadPageRecord {
  version: typeof READING_SPREAD_VERSION
  anchor: 'left' | 'right'
  exact?: boolean
  left?: ReadingSpreadPageRecord
  right?: ReadingSpreadPageRecord
  endsAtSectionEnd?: boolean
  layoutStyleSignature?: string
}

export type ReadingStatus = 'toRead' | 'reading' | 'read'

export interface LibraryTagRecord {
  id: string
  name: string
  createdAt: number
  updatedAt?: number
}

export interface LibraryPins {
  authors: string[]
  tagIds: string[]
}

export interface BookRecord {
  id: string
  name: string
  size: number
  scope: 'library' | 'external'
  readingStatus?: ReadingStatus | null
  sourceFormat: BookSourceFormat
  generatedCover: boolean
  contentEditedAt?: number
  wordCount?: number
  metadata: PackagingMetadataObject
  createdAt: number
  updatedAt?: number
  lastReadAt?: number
  cfi?: string
  percentage?: number
  tagIds?: string[]
  definitions: string[]
  annotations: Annotation[]
  configuration?: {
    showTocChapterCount?: boolean
    typography?: BookTypographyOverrides
    spread?: ReadingSpreadRecord
  }
  sourceHash: string
  sourceRevision: number
  revision: number
  latestExportRevision?: number
  latestExportHash?: string
  archive?: true
  editable: boolean
  managed?: true
  sourcePath: string
}

export type BookModeSwitchResolution = 'overwrite' | 'adopt'
export type BookModeSwitchConflict = 'changed' | 'missing'

export interface BookModeSwitchResult {
  book?: BookRecord
  conflict?: BookModeSwitchConflict
}

export interface BookStateSnapshot {
  annotations: Annotation[]
  definitions: string[]
  cfi?: string
  percentage?: number
  configuration?: BookRecord['configuration']
}

export interface BookStateCheckpointInput {
  id: string
  state: BookStateSnapshot
  stateUpdatedAt?: number
  lastReadAt?: number
}

export interface BookSourceStatusRecord {
  id: string
  status: BookSourceStatus
}

export interface BookImportFailure {
  path: string
  filename: string
  error: string
}

export interface BookImportResult {
  imported: number
  folderTagsFailed?: boolean
  librarySaveFailed?: boolean
  books: BookRecord[]
  failures: BookImportFailure[]
  skipped: string[]
}

export interface BookImportProgress {
  total: number
  completed: number
  imported: number
  failed: number
  skipped: number
  book?: BookRecord | null
  addedToLibrary?: boolean
  cover?: CoverRecord | null
}

export interface FolderImportCandidate {
  path: string
  format: BookSourceFormat
  rootDirectory: string | null
  intermediateDirectories: string[]
  directDirectory: string | null
}

export interface FolderImportTagAssignment {
  bookId: string
  tagNames: string[]
}

export interface FolderImportTagResult {
  books: BookRecord[]
  tags: LibraryTagRecord[]
}

export interface BookCacheClearProgress {
  total: number
  completed: number
}

export interface BookSearchResult {
  id: string
  excerpt: string
  description?: string | null
  sectionIndex: number
  offsets: readonly number[]
  expanded: boolean
}

export type ImageFilterReason = 'decorative' | 'duplicate' | 'icon' | 'inlineGlyph' | 'titleArt'

export interface BookImageIndexEntry {
  src: string
  index: number
  hiddenByDefault: boolean
  reason?: ImageFilterReason | null
}

export interface BookImageIndexSection {
  index: number
  href: string
  images: BookImageIndexEntry[]
}

export interface BookImageIndexCache {
  version: number
  sourceRevision: number
  revision: number
  sections: BookImageIndexSection[]
}
