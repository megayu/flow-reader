import { EpubCFI } from '@flow/epub-engine'

import type { BookTextReplaceTarget } from '../../storage/types'

export interface TextEdit {
  target: BookTextReplaceTarget
  sectionIndex: number
  selectionCfi: string
  textNode?: Text
  oldText: string
  newText: string
}

function parseRange(value: string) {
  try {
    const cfi = new EpubCFI(value)
    if (cfi.start && cfi.end && cfi.toString() === value) return cfi
  } catch {
    // An unreadable saved range must not prevent the remaining edits.
  }
}

function nodePath(cfi: EpubCFI, endpoint: 'start' | 'end') {
  return cfi.joinSteps([...(cfi.path.steps ?? []), ...cfi[endpoint]!.steps])
}

function characterOffsets(text: string) {
  const offsets = [0]
  for (const char of text) offsets.push(offsets.at(-1)! + char.length)
  return offsets
}

function changedSpan({ target, oldText, newText }: TextEdit) {
  // Ignore unchanged edges of the selection. Count code points, but keep CFI offsets in UTF-16.
  const before = characterOffsets(oldText)
  const after = characterOffsets(newText)
  const same = (i: number, j: number) => oldText.codePointAt(before[i]!) === newText.codePointAt(after[j]!)
  let left = 0
  let right = before.length - 1
  let newRight = after.length - 1
  while (left < right && same(left, left)) left++
  while (right > left && newRight > left && same(right - 1, newRight - 1)) {
    right--
    newRight--
  }

  const indices: number[] = []
  if (before.length !== oldText.length + 1) {
    for (const [index, offset] of before.entries()) indices[offset] = index
  }
  const indexOf = (offset: number) => indices[offset - target.startOffset] ?? offset - target.startOffset
  const prefix = before[left]!
  return {
    startOffset: target.startOffset + prefix,
    endOffset: target.startOffset + before[right]!,
    replacement: newText.slice(prefix, after[newRight]),
    startInside: (from: number) => after[Math.max(left, newRight - (right - indexOf(from)))]! - prefix,
    endInside: (to: number) => after[Math.min(newRight, indexOf(to))]! - prefix,
  }
}

function editedRangeText(cfi: EpubCFI, edit: TextEdit, span: ReturnType<typeof changedSpan>, inserted: string) {
  const { textNode, target } = edit
  if (!textNode || textNode.data !== target.textNodeText) return
  try {
    const range = cfi.toRange(textNode.ownerDocument)
    if (!range?.intersectsNode(textNode)) return
    const prefix = range.cloneRange()
    prefix.setEnd(textNode, span.startOffset)
    range.setStart(textNode, span.endOffset)
    return (prefix.toString() + inserted + range.toString()).trim()
  } catch {
    // Keep the saved excerpt if the original frame can no longer resolve the range.
  }
}

// One save replaces a single span between the common prefix and suffix.
// Highlights follow positions, so repeated words do not get matched individually.
export function annotationEdits(candidates: ReadonlySet<string>, edit: TextEdit) {
  const selection = parseRange(edit.selectionCfi)
  if (!selection || selection.spinePos !== edit.sectionIndex) return
  // A selection ending at the next paragraph break still edits only the start text node.
  const path = nodePath(selection, 'start')
  // A CFI offset includes earlier fragments in the same text step. Subtract
  // their length to work in DOM offsets, then add it back to shifted endpoints.
  const origin = (selection.start!.terminal!.offset ?? edit.target.startOffset) - edit.target.startOffset
  const span = changedSpan(edit)
  const { startOffset, endOffset, replacement } = span
  const delta = edit.newText.length - edit.oldText.length
  const text = edit.target.textNodeText
  const updated = text.slice(0, startOffset) + replacement + text.slice(endOffset)
  const removed = new Set<string>()
  const excerpts = new Map<string, string>()
  const shifts = new Map<string, string>()
  for (const value of candidates) {
    const cfi = parseRange(value)
    if (!cfi || cfi.spinePos !== edit.sectionIndex) continue
    const startPath = nodePath(cfi, 'start')
    const endPath = nodePath(cfi, 'end')
    if (startPath === endPath && startPath !== path) continue
    const start = startPath === path ? cfi.start!.terminal : null
    const end = endPath === path ? cfi.end!.terminal : null
    const from = start?.offset == null ? null : start.offset - origin
    const to = end?.offset == null ? null : end.offset - origin
    const overlaps = (from == null || from < endOffset) && (to == null || to > startOffset)
    // A partial overlap keeps as many code points as fit from the shared edge.
    // A highlight strictly inside takes the whole replacement. Inserting at
    // either endpoint leaves the inserted text outside that highlight.
    const anchoredRight = from != null && from > startOffset && (to == null || to >= endOffset)
    const anchoredLeft = to != null && to < endOffset && (from == null || from <= startOffset)
    let nextFrom = from
    let nextTo = to
    if (from != null && from >= startOffset) {
      nextFrom = from >= endOffset ? from + delta : startOffset + (anchoredRight ? span.startInside(from) : 0)
    }
    if (to != null && to > startOffset) {
      nextTo = to >= endOffset ? to + delta : startOffset + (anchoredLeft ? span.endInside(to) : replacement.length)
    }
    let excerpt: string | undefined
    if (overlaps && nextFrom != null && nextFrom >= 0 && nextTo != null && nextTo <= updated.length) {
      excerpt = updated.slice(nextFrom, nextTo).trim()
    } else if (overlaps) {
      const left = nextFrom == null ? 0 : Math.max(0, nextFrom - startOffset)
      const right = nextTo == null ? replacement.length : nextTo - startOffset
      excerpt = editedRangeText(cfi, edit, span, replacement.slice(left, right))
    }
    // Discard empty or whitespace-only highlights with their notes. Persistence
    // merges coincident ranges, keeping the first color and all notes in reading order.
    if (excerpt === '') {
      removed.add(value)
      continue
    }
    if (excerpt) excerpts.set(value, excerpt)
    if (nextFrom === from && nextTo === to) continue
    if (start && nextFrom != null) start.offset = origin + nextFrom
    if (end && nextTo != null) end.offset = origin + nextTo
    shifts.set(value, cfi.toString())
  }
  if (shifts.size || removed.size || excerpts.size) return { shifts, removed, excerpts }
}
