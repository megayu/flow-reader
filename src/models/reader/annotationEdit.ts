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

function editedCrossNodeText(cfi: EpubCFI, edit: TextEdit, span: ReturnType<typeof changedSpan>, inserted: string) {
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

export function annotationEdits(candidates: ReadonlySet<string>, edit: TextEdit) {
  const selection = parseRange(edit.selectionCfi)
  if (!selection || selection.spinePos !== edit.sectionIndex) return
  // A selection ending at the next paragraph break still edits only the start text node.
  const path = nodePath(selection, 'start')
  const span = changedSpan(edit)
  const { startOffset, endOffset, replacement } = span
  const delta = edit.newText.length - edit.oldText.length
  const text = edit.target.textNodeText
  const updated = text.slice(0, startOffset) + replacement + text.slice(endOffset)
  const removed = new Set<string>()
  const excerpts = new Map<string, string>()
  const sourceByDestination = new Map<string, string | null>()
  for (const value of candidates) {
    const cfi = parseRange(value)
    if (!cfi || cfi.spinePos !== edit.sectionIndex) continue
    const startPath = nodePath(cfi, 'start')
    const endPath = nodePath(cfi, 'end')
    if (startPath === endPath && startPath !== path) continue
    const start = startPath === path ? cfi.start!.terminal : null
    const end = endPath === path ? cfi.end!.terminal : null
    const from = start?.offset
    const to = end?.offset
    const overlaps = (from == null || from < endOffset) && (to == null || to > startOffset)
    const crossesStart = from != null && from > edit.target.startOffset && (to == null || to > edit.target.endOffset)
    const crossesEnd = to != null && to < edit.target.endOffset && (from == null || from < edit.target.startOffset)
    let nextFrom = from
    let nextTo = to
    if (from != null && from >= startOffset) {
      nextFrom = from >= endOffset ? from + delta : startOffset + (crossesStart ? span.startInside(from) : 0)
    }
    if (to != null && to > startOffset) {
      nextTo = to >= endOffset ? to + delta : startOffset + (crossesEnd ? span.endInside(to) : replacement.length)
    }
    let excerpt: string | undefined
    if (overlaps && nextFrom != null && nextTo != null) {
      excerpt = updated.slice(nextFrom, nextTo).trim()
    } else if (overlaps && startPath !== endPath) {
      const left = nextFrom == null ? 0 : Math.max(0, nextFrom - startOffset)
      const right = nextTo == null ? replacement.length : nextTo - startOffset
      excerpt = editedCrossNodeText(cfi, edit, span, replacement.slice(left, right))
    }
    // Word selection can include a trailing space beyond the deleted word.
    if (excerpt === '') {
      removed.add(value)
      continue
    }
    if (excerpt) excerpts.set(value, excerpt)
    if (nextFrom === from && nextTo === to) continue
    if (start && nextFrom != null) start.offset = nextFrom
    if (end && nextTo != null) end.offset = nextTo
    const next = cfi.toString()
    // CFIs identify notes. A shared destination must stay unavailable to all contenders.
    sourceByDestination.set(next, sourceByDestination.has(next) ? null : value)
  }

  // Start at each free CFI and follow the positions vacated by accepted moves.
  // Each source has one destination, so these chains cannot overlap.
  const shifts = new Map<string, string>()
  for (const destination of sourceByDestination.keys()) {
    if (candidates.has(destination) && !removed.has(destination)) continue
    let next = destination
    let source = sourceByDestination.get(next)
    while (source) {
      shifts.set(source, next)
      next = source
      source = sourceByDestination.get(next)
    }
  }
  if (shifts.size || removed.size || excerpts.size) return { shifts, removed, excerpts }
}
