export interface EpubCFIStep {
  id?: string | null
  tagName?: string
  type: 'element' | 'text'
  index: number
}
export interface EpubCFITerminal {
  offset: number | null
  assertion?: string | null
}
export interface EpubCFIComponent {
  steps: (EpubCFIStep | undefined)[]
  terminal: EpubCFITerminal | null
}
type CfiState = {
  spinePos?: number
  range: boolean
  base: Partial<EpubCFIComponent>
  path: Partial<EpubCFIComponent>
  start: EpubCFIComponent | null
  end: EpubCFIComponent | null
}
type CfiInput = string | Range | Node | EpubCFI
type CfiSteps = EpubCFIComponent['steps']

import { extend, type, isNumber } from './utils/core'

// An element ID inside brackets can contain the same delimiters as the CFI.
function splitCfi(value: string, delimiter: string) {
  if (!value.includes('[')) return value.split(delimiter)

  const parts: string[] = []
  let start = 0
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '[') {
      const end = value.indexOf(']', i + 1)
      if (end < 0) break
      i = end
    } else if (value[i] === delimiter) {
      parts.push(value.slice(start, i))
      start = i + 1
    }
  }
  parts.push(value.slice(start))
  return parts
}

function bracketAssertion(value: string) {
  var start = value.indexOf('[')
  if (start === -1) return

  var end = value.lastIndexOf(']')
  if (end <= start + 1) return

  return value.slice(start + 1, end)
}

const ELEMENT_NODE = 1
const TEXT_NODE = 3
const CDATA_NODE = 4
const generated = new WeakSet<Node>()
const decoratedParents = new WeakSet<Node>()

function stepNumber(step: EpubCFIStep) {
  return 2 * step.index + (step.type === 'element' ? 2 : 1)
}

function ignored(node: Node, ignoreClass?: string) {
  return !!ignoreClass && node.nodeType === ELEMENT_NODE && (node as Element).classList.contains(ignoreClass)
}

function* unwrappedChildren(parent: Node, ignoreClass?: string): Generator<Node> {
  for (const child of parent.childNodes) {
    if (generated.has(child)) continue
    if (ignored(child, ignoreClass)) yield* unwrappedChildren(child, ignoreClass)
    else yield child
  }
}

function needsFiltering(parent: Node, ignoreClass?: string) {
  return !!ignoreClass || decoratedParents.has(parent)
}

function sourceChildren(parent: Element, ignoreClass?: string) {
  return needsFiltering(parent, ignoreClass) ? unwrappedChildren(parent, ignoreClass) : parent.childNodes
}

function elementAt(parent: Element, index: number, ignoreClass?: string) {
  if (!needsFiltering(parent, ignoreClass)) return parent.children[index]
  for (const child of unwrappedChildren(parent, ignoreClass)) {
    if (child.nodeType === ELEMENT_NODE && index-- === 0) return child as Element
  }
}

function isCharacterData(node: Node): node is CharacterData {
  return node.nodeType === TEXT_NODE || node.nodeType === CDATA_NODE
}

export type ChildPosition = { index: number; offset: number }

// Only source elements advance the CFI index. Text fragments between them
// share one odd step and accumulate UTF-16 offsets, even across comments.
function childPosition(
  parent: Element,
  target: Node | null,
  ignoreClass?: string,
  cache?: WeakMap<Node, ChildPosition>,
): ChildPosition {
  while (target && generated.has(target)) target = target.nextSibling
  const cached = target && cache?.get(target)
  if (cached) return cached

  let index = 0
  let offset = 0
  for (const child of sourceChildren(parent, ignoreClass)) {
    if (!cache && child === target) return { index, offset }
    cache?.set(child, { index, offset })
    if (child.nodeType === ELEMENT_NODE) {
      index++
      offset = 0
    } else if (isCharacterData(child)) {
      offset += child.length
    }
  }
  return (target && cache?.get(target)) || { index, offset }
}

// A text step can span several DOM fragments or be empty. An empty step
// resolves to a child boundary without inserting a text node into the book.
function textPoint(parent: Element, index: number, offset: number, edge: 'start' | 'end', ignoreClass?: string) {
  let boundary: Node | null = null
  let previous: CharacterData | undefined
  for (const child of sourceChildren(parent, ignoreClass)) {
    if (child.nodeType === ELEMENT_NODE) {
      if (index === 0) {
        boundary = child
        break
      }
      index--
    } else if (index === 0 && isCharacterData(child)) {
      // At a shared offset, start in the following fragment and end in the preceding one.
      if (offset < child.length || (edge === 'end' && offset === child.length)) return { node: child, offset }
      offset -= child.length
      previous = child
    }
  }
  if (index !== 0 || offset !== 0) return
  if (previous) return { node: previous, offset: previous.length }
  const children = parent.childNodes
  return { node: parent, offset: boundary ? Array.prototype.indexOf.call(children, boundary) : children.length }
}

function endpoint(cfi: EpubCFI, edge: 'start' | 'end') {
  const relative = cfi.range ? cfi[edge] : null
  const path = cfi.path.steps!
  return {
    steps: relative ? path.concat(relative.steps) : path,
    terminal: (relative ?? cfi.path).terminal ?? null,
  }
}

class EpubCFI {
  // Register after insertion. Authored elements with identical markup remain addressable.
  static markGenerated(node: Node) {
    generated.add(node)
    if (node.parentNode) decoratedParents.add(node.parentNode)
  }

  static isGenerated(node: Node) {
    return generated.has(node)
  }

  declare str: string
  declare base: Partial<EpubCFIComponent>
  declare spinePos: number
  declare range: boolean
  declare path: Partial<EpubCFIComponent>
  declare start: EpubCFIComponent | null
  declare end: EpubCFIComponent | null

  constructor(
    cfiFrom?: CfiInput,
    base?: string | Partial<EpubCFIComponent>,
    ignoreClass?: string,
    private readonly positions?: WeakMap<Node, ChildPosition>,
  ) {
    this.str = ''

    this.base = {}
    this.range = false

    this.path = {}
    this.start = null
    this.end = null

    if (typeof base === 'string') {
      this.base = this.parseComponent(base)
    } else if (typeof base === 'object' && base!.steps) {
      this.base = base
    }
    this.spinePos = this.base.steps?.[1]?.index ?? 0

    const type = this.checkType(cfiFrom)

    if (type === 'string') {
      this.str = cfiFrom as string
      return extend(this, this.parse(cfiFrom as string))
    } else if (type === 'range') {
      return extend(
        this,
        this.fromRange(cfiFrom as Range, this.base, ignoreClass),
      )
    } else if (type === 'node') {
      return extend(
        this,
        this.fromNode(cfiFrom as Node, this.base, ignoreClass),
      )
    } else if (type === 'EpubCFI' && (cfiFrom as EpubCFI).path) {
      return cfiFrom as EpubCFI
    } else if (!cfiFrom) {
      return this
    } else {
      throw new TypeError('not a valid argument for EpubCFI')
    }
  }

  /**
   * Check the type of constructor input
   * @private
   */
  checkType(cfi: CfiInput | undefined) {
    if (this.isCfiString(cfi)) {
      return 'string'
    } else if (
      cfi &&
      typeof cfi === 'object' &&
      (type(cfi) === 'Range' ||
        typeof (cfi as Range).startContainer != 'undefined')
    ) {
      return 'range'
    } else if (
      cfi &&
      typeof cfi === 'object' &&
      typeof (cfi as Node).nodeType != 'undefined'
    ) {
      return 'node'
    } else if (cfi && typeof cfi === 'object' && cfi instanceof EpubCFI) {
      return 'EpubCFI'
    } else {
      return false
    }
  }

  /**
   * Parse a cfi string to a CFI object representation
   * @param {string} cfiStr
   * @returns {object} cfi
   */
  parse(cfiStr: string) {
    var cfi: CfiState = {
      spinePos: -1,
      range: false,
      base: {},
      path: {},
      start: null,
      end: null,
    }
    var baseComponent, pathComponent, range

    if (typeof cfiStr !== 'string') {
      return { spinePos: -1 }
    }

    if (cfiStr.indexOf('epubcfi(') === 0 && cfiStr[cfiStr.length - 1] === ')') {
      cfiStr = cfiStr.slice(8, cfiStr.length - 1)
    }

    baseComponent = this.getChapterComponent(cfiStr)

    if (!baseComponent) {
      return { spinePos: -1 }
    }

    cfi.base = this.parseComponent(baseComponent)

    pathComponent = this.getPathComponent(cfiStr)
    cfi.path = this.parseComponent(pathComponent!)

    range = this.getRange(cfiStr)

    if (range) {
      cfi.range = true
      cfi.start = this.parseComponent(range[0]!)
      cfi.end = this.parseComponent(range[1]!)
    }

    cfi.spinePos = cfi.base.steps![1]!.index

    return cfi
  }

  parseComponent(componentStr: string) {
    var component: EpubCFIComponent = {
      steps: [],
      terminal: {
        offset: null,
        assertion: null,
      },
    }
    var parts = splitCfi(componentStr, ':')
    var steps = splitCfi(parts[0]!, '/')
    var terminal

    if (parts.length > 1) {
      terminal = parts[1]
      component.terminal = this.parseTerminal(terminal!)
    }

    if (steps[0] === '') {
      steps.shift() // Ignore the first slash
    }

    component.steps = steps.map(
      function (this: EpubCFI, step: string) {
        return this.parseStep(step)
      }.bind(this),
    )

    return component
  }

  parseStep(stepStr: string) {
    var type: 'element' | 'text', num, index, id

    id = bracketAssertion(stepStr)

    num = parseInt(stepStr)

    if (isNaN(num)) {
      return
    }

    if (num % 2 === 0) {
      type = 'element'
      index = num / 2 - 1
    } else {
      type = 'text'
      index = (num - 1) / 2
    }

    return {
      type: type,
      index: index,
      id: id || null,
    }
  }

  // Keep the assertion for serialization. Only the offset is used to locate text.
  parseTerminal(termialStr: string) {
    var characterOffset, textLocationAssertion
    var assertion = bracketAssertion(termialStr)

    if (assertion) {
      characterOffset = parseInt(termialStr.split('[')[0]!)
      textLocationAssertion = assertion
    } else {
      characterOffset = parseInt(termialStr)
    }

    if (!isNumber(characterOffset)) {
      characterOffset = null
    }

    return {
      offset: characterOffset,
      assertion: textLocationAssertion,
    }
  }

  getChapterComponent(cfiStr: string) {
    var indirection = splitCfi(cfiStr, '!')

    return indirection[0]
  }

  getPathComponent(cfiStr: string) {
    var indirection = splitCfi(cfiStr, '!')

    if (indirection[1]) {
      let ranges = splitCfi(indirection[1], ',')
      return ranges[0]
    }
  }

  getRange(cfiStr: string): [string | undefined, string | undefined] | false {
    var ranges = splitCfi(cfiStr, ',')

    if (ranges.length === 3) {
      return [ranges[1], ranges[2]]
    }

    return false
  }

  joinSteps(steps: CfiSteps | undefined) {
    if (!steps) {
      return ''
    }

    return steps
      .map(function (part) {
        let segment = String(stepNumber(part!))

        if (part!.id) {
          segment += '[' + part!.id + ']'
        }

        return segment
      })
      .join('/')
  }

  segmentString(segment: Partial<EpubCFIComponent>) {
    var segmentString = '/'

    segmentString += this.joinSteps(segment.steps)

    if (segment.terminal && segment.terminal.offset != null) {
      segmentString += ':' + segment.terminal.offset
    }

    if (segment.terminal && segment.terminal.assertion != null) {
      segmentString += '[' + segment.terminal.assertion + ']'
    }

    return segmentString
  }

  /**
   * Convert CFI to a epubcfi(...) string
   * @returns {string} epubcfi
   */
  toString() {
    var cfiString = 'epubcfi('

    cfiString += this.segmentString(this.base)

    cfiString += '!'
    cfiString += this.segmentString(this.path)

    if (this.range && this.start) {
      cfiString += ','
      cfiString += this.segmentString(this.start)
    }

    if (this.range && this.end) {
      cfiString += ','
      cfiString += this.segmentString(this.end)
    }

    cfiString += ')'

    return cfiString
  }

  // Ranges sort by their start position, regardless of the end.
  compare(cfiOne: string | EpubCFI, cfiTwo: string | EpubCFI) {
    const a = typeof cfiOne === 'string' ? new EpubCFI(cfiOne) : cfiOne
    const b = typeof cfiTwo === 'string' ? new EpubCFI(cfiTwo) : cfiTwo
    if (a.spinePos !== b.spinePos) return a.spinePos < b.spinePos ? -1 : 1

    const first = endpoint(a, 'start')
    const second = endpoint(b, 'start')
    const limit = Math.min(first.steps.length, second.steps.length)
    for (let i = 0; i < limit; i++) {
      const left = stepNumber(first.steps[i]!)
      const right = stepNumber(second.steps[i]!)
      if (left !== right) return left < right ? -1 : 1
    }
    if (first.steps.length !== second.steps.length) return first.steps.length < second.steps.length ? -1 : 1
    const left = first.terminal?.offset ?? 0
    const right = second.terminal?.offset ?? 0
    return left === right ? 0 : left < right ? -1 : 1
  }

  pathTo(node: Node, offset: number | null, ignoreClass?: string): EpubCFIComponent {
    const steps: EpubCFIStep[] = []
    // Reader-added labels (※) occupy no CFI space. Selecting just the label
    // restores a collapsed range at its insertion point. A leading label can
    // remain in the saved excerpt even when the highlight starts on source text.
    while (generated.has(node) && node.parentElement) {
      offset = Array.prototype.indexOf.call(node.parentElement.childNodes, node)
      node = node.parentElement
    }
    // Element offsets count child nodes. Text offsets count UTF-16 code units.
    if (node.nodeType !== ELEMENT_NODE || offset != null) {
      const boundary = node.nodeType === ELEMENT_NODE
      const target = boundary ? node.childNodes[offset!] ?? null : node
      let parent = boundary ? (node as Element) : node.parentElement!
      while (ignored(parent, ignoreClass)) parent = parent.parentElement!
      const position = childPosition(parent, target, ignoreClass, this.positions)
      steps.push({ type: 'text', index: position.index })
      if (offset != null) offset = position.offset + (boundary ? 0 : offset)
      node = parent
    }
    while (node.parentElement) {
      const element = node as Element
      node = node.parentElement
      if (ignored(element, ignoreClass)) continue
      while (ignored(node, ignoreClass)) node = node.parentElement!
      const index = this.positions || needsFiltering(node, ignoreClass)
        ? childPosition(node as Element, element, ignoreClass, this.positions).index
        : Array.prototype.indexOf.call((node as Element).children, element)
      steps.push({ type: 'element', index, id: element.id, tagName: element.tagName })
    }
    return { steps: steps.reverse(), terminal: { offset, assertion: null } }
  }

  /**
   * Create a CFI object from a Range
   * @param {Range} range
   * @param {string | object} base
   * @param {string} [ignoreClass]
   * @returns {object} cfi
   */
  fromRange(
    range: Range,
    base?: string | Partial<EpubCFIComponent>,
    ignoreClass?: string,
  ) {
    var cfi: CfiState = {
      range: false,
      base: {},
      path: {},
      start: null,
      end: null,
    }

    var start = range.startContainer
    var end = range.endContainer

    var startOffset = range.startOffset
    var endOffset = range.endOffset

    if (typeof base === 'string') {
      cfi.base = this.parseComponent(base)
      cfi.spinePos = cfi.base.steps![1]!.index
    } else if (typeof base === 'object') {
      cfi.base = base
    }

    if (range.collapsed) {
      cfi.path = this.pathTo(start, startOffset, ignoreClass)
    } else {
      cfi.range = true
      cfi.start = this.pathTo(start, startOffset, ignoreClass)
      cfi.end = this.pathTo(end, endOffset, ignoreClass)

      // Keep a terminal step on both endpoints even within the same text.
      const first = cfi.start.steps
      const last = cfi.end.steps
      let shared = 0
      const limit = Math.min(first.length, last.length) - 1
      while (shared < limit && stepNumber(first[shared]!) === stepNumber(last[shared]!)) shared++
      cfi.path = { steps: first.slice(0, shared), terminal: null }
      cfi.start.steps = first.slice(shared)
      cfi.end.steps = last.slice(shared)
    }

    return cfi
  }

  /**
   * Create a CFI object from a Node
   * @param {Node} anchor
   * @param {string | object} base
   * @param {string} [ignoreClass]
   * @returns {object} cfi
   */
  fromNode(
    anchor: Node,
    base?: string | Partial<EpubCFIComponent>,
    ignoreClass?: string,
  ) {
    var cfi: CfiState = {
      range: false,
      base: {},
      path: {},
      start: null,
      end: null,
    }

    if (typeof base === 'string') {
      cfi.base = this.parseComponent(base)
      cfi.spinePos = cfi.base.steps![1]!.index
    } else if (typeof base === 'object') {
      cfi.base = base
    }

    cfi.path = this.pathTo(anchor, null, ignoreClass)

    return cfi
  }

  toRange(doc: Document = document, ignoreClass?: string) {
    const point = (edge: 'start' | 'end') => {
      const { steps, terminal } = endpoint(this, edge)
      const offset = terminal?.offset ?? 0
      let parent: Element = doc.documentElement
      for (const step of steps) {
        if (!step) return
        if (step.type === 'text') return textPoint(parent, step.index, offset, edge, ignoreClass)
        const element = elementAt(parent, step.index, ignoreClass)
        if (!element || (step.id && element.id !== step.id)) return
        parent = element
      }
      return { node: parent, offset }
    }

    const start = point('start')
    if (!start) return null
    const range = doc.createRange()
    range.setStart(start.node, start.offset)
    if (this.range) {
      const end = point('end')
      if (!end) return null
      range.setEnd(end.node, end.offset)
    }
    return range
  }

  /**
   * Check if a string is wrapped with "epubcfi()"
   * @param {string} str
   * @returns {boolean}
   */
  isCfiString(str: unknown) {
    if (
      typeof str === 'string' &&
      str.indexOf('epubcfi(') === 0 &&
      str[str.length - 1] === ')'
    ) {
      return true
    }

    return false
  }

  generateChapterComponent(_spineNodeIndex: number, _pos: number, id?: string) {
    var pos = parseInt(_pos as unknown as string),
      spineNodeIndex = (_spineNodeIndex + 1) * 2,
      cfi = '/' + spineNodeIndex + '/'

    cfi += (pos + 1) * 2

    if (id) {
      cfi += '[' + id + ']'
    }

    return cfi
  }

  /**
   * Collapse a CFI Range to a single CFI Position
   * @param {boolean} [toStart=false]
   */
  collapse(toStart?: boolean) {
    if (!this.range) {
      return
    }

    this.path = endpoint(this, toStart ? 'start' : 'end')
    this.range = false
  }
}

export default EpubCFI
