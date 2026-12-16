import { EpubCFI } from '@flow/epub-engine'

import type { BookStateSnapshot } from './types'

export interface EpubSplit {
  index: number
  id?: string | null
  starts: number[][]
  hrefs: string[]
}

function lastMatching<T>(items: T[], matches: (item: T) => boolean) {
  let low = 0
  let high = items.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (matches(items[mid]!)) low = mid + 1
    else high = mid
  }
  return low - 1
}

type Steps = NonNullable<EpubCFI['path']['steps']>

export type EpubRanges = Record<number, [number[], number[]][]>

function elements(steps: Steps) {
  return steps.flatMap((step) => (step?.type === 'element' ? [step.index] : []))
}

function parsePosition(value: string) {
  const position = new EpubCFI(value)
  const base = position.base.steps?.[1]
  if (
    base?.type !== 'element' ||
    base.index < 0 ||
    position.path.steps?.[0]?.type !== 'element' ||
    position.toString() !== value
  )
    throw new Error('Invalid EPUB location')
  return { position, base }
}

// Without an addressable position, keep the original spine and pagination.
export function protectedRanges({
  cfi,
  annotations,
  configuration,
}: Pick<BookStateSnapshot, 'cfi' | 'annotations' | 'configuration'>) {
  if (!cfi && configuration?.spread) return null
  const ranges: EpubRanges = {}
  function protect(value: string) {
    const { path, start, end, spinePos } = parsePosition(value).position
    const parent = elements(path.steps!.slice(1))
    const section = (ranges[spinePos] ??= [])
    // A text endpoint directly under the shared ancestor protects the entire ancestor.
    if (start?.steps[0]?.type === 'element' && end?.steps[0]?.type === 'element') {
      section.push([parent.concat(elements(start.steps)), parent.concat(elements(end.steps))])
    } else {
      section.push([parent, parent])
    }
  }
  try {
    if (cfi) protect(cfi)
    for (const note of annotations) protect(note.cfi)
    return ranges
  } catch {
    return null
  }
}

// Cuts count element children under <body>. Text indices count text siblings
// separately, so direct text in a container spanning a cut is ambiguous.
function locate(starts: number[][], steps: Steps) {
  return lastMatching(starts, (start) => {
    for (const [depth, index] of start.entries()) {
      const step = steps[depth]
      if (!step) return false
      if (step.type !== 'element') throw new Error('Ambiguous split location')
      if (step.index !== index) return step.index > index
    }
    return true
  })
}

function rebase(cfi: EpubCFI, starts: number[][]) {
  const path = cfi.path.steps!
  const common = path.slice(1)
  const start = common.concat(cfi.start?.steps ?? [])
  const part = locate(starts, start)
  const end = cfi.end && common.concat(cfi.end.steps)
  if (end && locate(starts, end) !== part) throw new Error('Highlight crosses split')

  // Reopened ancestors become first children. After paths diverge, descendants
  // keep their original indices. Range endpoints share the common path objects.
  const cut = starts[part]!
  function shift(steps: Steps, from: number) {
    for (let i = from; i < cut.length; i++) {
      const step = steps[i]!
      step.index -= cut[i]!
      if (step.index !== 0) return
    }
  }
  shift(start, 0)
  if (end && common.length < cut.length && common.every((step) => step?.index === 0)) shift(end, common.length)
  return part
}

export function remapEpubPositions({ cfi, annotations }: BookStateSnapshot, splits: EpubSplit[]) {
  let extra = 0
  const sections = splits.map((split) => {
    const offset = extra
    extra += split.starts.length - 1
    return { ...split, offset }
  })

  function move(value: string) {
    const { position, base } = parsePosition(value)
    const split = sections[lastMatching(sections, (item) => item.index <= base.index)]
    if (!split) return { cfi: value, index: base.index }
    if (base.index !== split.index) {
      base.index += split.offset + split.starts.length - 1
      return { cfi: position.toString(), index: base.index }
    }
    if (base.id && base.id !== split.id) throw new Error('Stale spine')
    const part = rebase(position, split.starts)
    base.index += split.offset + part
    base.id = null
    return { cfi: position.toString(), index: base.index, href: split.hrefs[part] }
  }

  try {
    const notes = annotations.map((note) => {
      const next = move(note.cfi)
      const spine = { ...note.spine, index: next.index, href: next.href ?? note.spine.href }
      return [next.cfi, spine] as const
    })
    if (new Set(notes.map(([value]) => value)).size !== notes.length) return null
    return { cfi: cfi && move(cfi).cfi, annotations: notes }
  } catch {
    // A range spanning two files cannot be represented by a single EPUB CFI.
    return null
  }
}
