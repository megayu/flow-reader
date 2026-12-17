import { EpubCFI } from '@flow/epub-engine'

import type { Annotation } from '../../annotation'
import { db } from '../../storage/client'
import type { BookRecord, BookStateCheckpointInput } from '../../storage/types'

import { AnnotationChanges, normalizedAnnotationNotes, sameSemanticAnnotation } from './annotationChanges'
import { annotationEdits, type TextEdit } from './annotationEdit'

export const ANNOTATION_CHECKPOINT_NET_LIMIT = 20

export interface BookPersistenceHost {
  getBook: () => BookRecord
  applyBookUpdate: (book: BookRecord, changes: Partial<BookRecord>) => void
  waitForPosition: () => Promise<void>
}

interface CheckpointOptions {
  close?: boolean
  force?: boolean
}

function sameDefinitions(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function sameConfiguration(left: BookRecord['configuration'], right: BookRecord['configuration']) {
  return JSON.stringify(left) === JSON.stringify(right)
}

function cloneConfiguration(configuration: BookRecord['configuration']) {
  if (!configuration) return undefined
  return {
    ...configuration,
    ...(configuration.typography ? { typography: { ...configuration.typography } } : {}),
    ...(configuration.spread ? { spread: { ...configuration.spread } } : {}),
  }
}

function cloneAnnotations(annotations: readonly Annotation[]) {
  return annotations.map((annotation) => ({
    ...annotation,
    spine: { ...annotation.spine },
  }))
}

export class BookPersistenceController {
  private annotationChanges = new AnnotationChanges([])
  private revision = 0
  private committedRevision = 0
  private checkpointTail: Promise<void> = Promise.resolve()
  private thresholdCheckpointQueued = false

  initialize(book: BookRecord) {
    this.annotationChanges = new AnnotationChanges(book.annotations)
  }

  private apply(host: BookPersistenceHost, changes: Partial<BookRecord>) {
    const book = { ...host.getBook(), ...changes }
    host.applyBookUpdate(book, changes)
  }

  private advanceState(host: BookPersistenceHost, changes: Partial<BookRecord>, eventTime = Date.now()) {
    this.revision += 1
    this.apply(host, { ...changes, updatedAt: eventTime })
    db.books.updateCachedFields(host.getBook().id, { updatedAt: eventTime })
  }

  recordOpened(host: BookPersistenceHost) {
    this.revision += 1
    const lastReadAt = Date.now()
    this.apply(host, { lastReadAt })
    db.books.updateCachedFields(host.getBook().id, { lastReadAt })
  }

  recordPosition(host: BookPersistenceHost, changes: Partial<BookRecord>) {
    const current = host.getBook()
    const nextConfiguration = changes.configuration ?? current.configuration
    if (
      changes.cfi === current.cfi &&
      changes.percentage === current.percentage &&
      sameConfiguration(nextConfiguration, current.configuration)
    ) {
      return
    }

    this.revision += 1
    const lastReadAt = Date.now()
    this.apply(host, { ...changes, lastReadAt })
    db.books.updateCachedFields(host.getBook().id, {
      cfi: changes.cfi,
      percentage: changes.percentage,
      lastReadAt,
    })
  }

  recordDefinitions(host: BookPersistenceHost, definitions: string[]) {
    if (sameDefinitions(host.getBook().definitions, definitions)) return
    this.advanceState(host, { definitions })
  }

  recordConfiguration(host: BookPersistenceHost, configuration: BookRecord['configuration']) {
    if (sameConfiguration(host.getBook().configuration, configuration)) return
    this.advanceState(host, { configuration })
  }

  recordAnnotation(
    host: BookPersistenceHost,
    before: Annotation | undefined,
    after: Annotation | undefined,
    annotations: Annotation[],
  ) {
    if (sameSemanticAnnotation(before, after)) {
      return Promise.resolve()
    }

    this.advanceState(host, { annotations })
    this.annotationChanges.recordChange(before, after)

    if (normalizedAnnotationNotes(before) || normalizedAnnotationNotes(after)) {
      return this.checkpoint(host)
    }

    this.maybeCheckpointAnnotationThreshold(host)
    return Promise.resolve()
  }

  shiftAnnotations(host: BookPersistenceHost, edit: TextEdit) {
    const candidates = this.annotationChanges.sectionCfis(edit.sectionIndex)
    if (!candidates?.size) return false
    const edits = annotationEdits(candidates, edit)
    if (!edits) return false
    const { shifts, removed, excerpts } = edits

    // Remove old keys before indexing notes that reuse them.
    const groups = new Map<string, Annotation[]>()
    for (const before of host.getBook().annotations) {
      if (removed.has(before.cfi) || shifts.has(before.cfi)) this.annotationChanges.recordChange(before, undefined)
      if (removed.has(before.cfi)) continue
      const cfi = shifts.get(before.cfi) ?? before.cfi
      const group = groups.get(cfi)
      if (group) group.push(before)
      else groups.set(cfi, [before])
    }

    const updated: Annotation[] = []
    let changed = removed.size > 0
    for (const [cfi, group] of groups) {
      if (group.length > 1) {
        const order = new EpubCFI()
        group.sort((a, b) => order.compare(a.cfi, b.cfi))
      }
      const before = group[0]!
      const text = excerpts.get(before.cfi) ?? before.text
      if (group.length === 1 && cfi === before.cfi && text === before.text) {
        updated.push(before)
        continue
      }
      const after = { ...before, cfi, text }
      if (group.length > 1) after.notes = group.map(normalizedAnnotationNotes).filter(Boolean).join('\n') || undefined
      this.annotationChanges.recordChange(undefined, after)
      updated.push(after)
      changed = true
    }
    if (!changed) return false
    this.revision += 1
    this.apply(host, { annotations: updated })
    return true
  }

  private maybeCheckpointAnnotationThreshold(host: BookPersistenceHost) {
    if (this.annotationChanges.size < ANNOTATION_CHECKPOINT_NET_LIMIT || this.thresholdCheckpointQueued) {
      return
    }

    this.thresholdCheckpointQueued = true
    void this.checkpoint(host).then(
      () => {
        this.thresholdCheckpointQueued = false
        this.maybeCheckpointAnnotationThreshold(host)
      },
      (error) => {
        this.thresholdCheckpointQueued = false
        console.error(error)
      },
    )
  }

  private createCheckpoint(book: BookRecord): BookStateCheckpointInput {
    return {
      id: book.id,
      state: {
        annotations: cloneAnnotations(book.annotations),
        definitions: [...book.definitions],
        cfi: book.cfi,
        percentage: book.percentage,
        configuration: cloneConfiguration(book.configuration),
      },
      stateUpdatedAt: book.updatedAt,
      lastReadAt: book.lastReadAt,
    }
  }

  private async executeCheckpoint(host: BookPersistenceHost, force: boolean, close: boolean) {
    if (!force && !close && this.revision === this.committedRevision) return

    const capturedRevision = this.revision
    const checkpoint = this.createCheckpoint(host.getBook())
    await db.books.persistState(checkpoint, close)

    this.committedRevision = Math.max(this.committedRevision, capturedRevision)
    this.annotationChanges.replaceBaseline(checkpoint.state.annotations, host.getBook().annotations)
  }

  checkpoint(host: BookPersistenceHost, { close = false, force = false }: CheckpointOptions = {}) {
    const checkpoint = this.checkpointTail.then(() => this.executeCheckpoint(host, force, close))
    this.checkpointTail = checkpoint.catch(() => undefined)
    return checkpoint.then(() => {
      this.maybeCheckpointAnnotationThreshold(host)
    })
  }

  checkpointContentEdit(host: BookPersistenceHost) {
    this.revision += 1
    return this.checkpoint(host, { force: true })
  }

  async flushForClose(host: BookPersistenceHost, onStateCaptured?: () => void) {
    await host.waitForPosition()
    onStateCaptured?.()
    await this.checkpoint(host, { close: true })
  }

  async persistCurrentState(host: BookPersistenceHost) {
    await host.waitForPosition()
    await this.checkpoint(host, { force: true })
  }

  async captureForAppClose(host: BookPersistenceHost) {
    await host.waitForPosition()
    await this.checkpointTail
    if (this.revision === this.committedRevision) return
    return this.createCheckpoint(host.getBook())
  }
}
