import type { Annotation } from '../../annotation'

interface SemanticAnnotation {
  cfi: string
  spineIndex: number
  spineHref: string
  spineTitle?: string
  color: Annotation['color']
  notes?: string
  text: string
}

export function normalizedAnnotationNotes(annotation: Annotation | undefined) {
  return annotation?.notes?.trim() ? annotation.notes : undefined
}

function semanticAnnotation(annotation: Annotation): SemanticAnnotation {
  const notes = normalizedAnnotationNotes(annotation)
  return {
    cfi: annotation.cfi,
    spineIndex: annotation.spine.index,
    spineHref: annotation.spine.href,
    spineTitle: annotation.spine.title,
    color: annotation.color,
    notes,
    text: annotation.text,
  }
}

function sameAnnotation(left: SemanticAnnotation | undefined, right: SemanticAnnotation | undefined) {
  if (!left || !right) return left === right
  return (
    left.cfi === right.cfi &&
    left.spineIndex === right.spineIndex &&
    left.spineHref === right.spineHref &&
    left.spineTitle === right.spineTitle &&
    left.color === right.color &&
    left.notes === right.notes &&
    left.text === right.text
  )
}

export function sameSemanticAnnotation(left: Annotation | undefined, right: Annotation | undefined) {
  return sameAnnotation(left ? semanticAnnotation(left) : undefined, right ? semanticAnnotation(right) : undefined)
}

export class AnnotationChanges {
  private readonly baseline = new Map<string, SemanticAnnotation>()
  private readonly changedIds = new Set<string>()
  private readonly bySection = new Map<number, Set<string>>()

  constructor(annotations: readonly Annotation[]) {
    for (const annotation of annotations) {
      this.baseline.set(annotation.cfi, semanticAnnotation(annotation))
      this.index(annotation)
    }
  }

  private index({ cfi, spine }: Annotation) {
    const entries = this.bySection.get(spine.index)
    if (entries) entries.add(cfi)
    else this.bySection.set(spine.index, new Set([cfi]))
  }

  sectionCfis(sectionIndex: number): ReadonlySet<string> | undefined {
    return this.bySection.get(sectionIndex)
  }

  // The index follows live edits, including changes made while a checkpoint is in flight.
  recordChange(before: Annotation | undefined, after: Annotation | undefined) {
    if (before && before.cfi !== after?.cfi) {
      const entries = this.bySection.get(before.spine.index)
      entries?.delete(before.cfi)
      if (!entries?.size) this.bySection.delete(before.spine.index)
      this.record(before.cfi, undefined)
    }
    if (after) {
      if (!before || before.cfi !== after.cfi) this.index(after)
      this.record(after.cfi, after)
    }
  }

  get size() {
    return this.changedIds.size
  }

  record(id: string, annotation: Annotation | undefined) {
    const current = annotation ? semanticAnnotation(annotation) : undefined
    if (sameAnnotation(this.baseline.get(id), current)) {
      this.changedIds.delete(id)
    } else {
      this.changedIds.add(id)
    }
  }

  replaceBaseline(captured: readonly Annotation[], current: readonly Annotation[]) {
    this.baseline.clear()
    for (const annotation of captured) this.baseline.set(annotation.cfi, semanticAnnotation(annotation))
    this.changedIds.clear()

    const currentIds = new Set<string>()
    for (const annotation of current) {
      currentIds.add(annotation.cfi)
      this.record(annotation.cfi, annotation)
    }
    for (const id of this.baseline.keys()) {
      if (!currentIds.has(id)) this.changedIds.add(id)
    }
  }
}
