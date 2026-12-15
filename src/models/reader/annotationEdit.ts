import { EpubCFI } from '@flow/epub-engine'

import type { BookTextReplaceTarget } from '../../storage/types'

export interface TextEdit {
  target: BookTextReplaceTarget
  sectionIndex: number
  selectionCfi: string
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

export function shiftedAnnotationCfis(candidates: ReadonlySet<string>, edit: TextEdit) {
  const selection = parseRange(edit.selectionCfi)
  if (!selection || selection.spinePos !== edit.sectionIndex) return
  // A selection ending at the next paragraph break still edits only the start text node.
  const path = nodePath(selection, 'start')
  const { startOffset, endOffset } = edit.target
  const delta = edit.newText.length - edit.oldText.length
  const shifts = new Map<string, string>()
  const destinations = new Map<string, string>()
  for (const value of candidates) {
    const cfi = parseRange(value)
    if (!cfi || cfi.spinePos !== edit.sectionIndex) continue
    const start = nodePath(cfi, 'start') === path ? cfi.start!.terminal : null
    const end = nodePath(cfi, 'end') === path ? cfi.end!.terminal : null
    const from = start?.offset
    const to = end?.offset
    // An endpoint inside the replaced text has no unambiguous new position.
    if (from != null && from > startOffset && from < endOffset) continue
    if (to != null && to > startOffset && to < endOffset) continue
    if (start && from != null && from >= endOffset) start.offset = from + delta
    if (end && to != null && to >= endOffset) end.offset = to + delta
    if (start?.offset === from && end?.offset === to) continue
    if (start && end && start.offset === end.offset) continue
    const next = cfi.toString()
    // CFIs are also note identifiers. Deletion can bring two ranges to the same destination.
    if (candidates.has(next)) continue
    const other = destinations.get(next)
    if (other) {
      shifts.delete(other)
      continue
    }
    destinations.set(next, value)
    shifts.set(value, next)
  }
  return shifts
}
