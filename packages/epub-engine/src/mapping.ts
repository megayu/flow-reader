import type { LayoutProperties } from './layout'
import type Contents from './contents'

import EpubCFI from './epubcfi'
import { nodeBounds } from './utils/core'

type PageMapping = {
  start: number
  end: number
  first: Node
  previous: Node
  result: { start: string; end: string }
}
type MappingState = { root: Node; key: string; current?: PageMapping }

/**
 * Map text locations to CFI ranges
 * @class
 * @param {Layout} layout Layout to apply
 * @param {string} [direction="ltr"] Text direction
 * @param {string} [axis="horizontal"] vertical or horizontal axis
 * @param {boolean} [dev] toggle developer highlighting
 */
class Mapping {
  declare layout: LayoutProperties
  declare horizontal: boolean
  declare direction: string
  declare _dev: boolean
  styleSignature = ''
  private history = new WeakMap<Contents, MappingState>()

  invalidate() {
    this.history = new WeakMap()
  }

  constructor(
    layout: LayoutProperties,
    direction?: string,
    axis?: string,
    dev = false,
  ) {
    this.layout = layout
    this.horizontal = axis === 'horizontal' ? true : false
    this.direction = direction || 'ltr'
    this._dev = dev
  }

  /**
   * Find CFI pairs for a page
   * @param {Contents} contents Contents from view
   * @param {string} cfiBase string of the base for a cfi
   * @param {number} start position to start at
   * @param {number} end position to end at
   */
  page(contents: Contents, cfiBase: string, start: number, end: number) {
    var root = contents && contents.document ? contents.document.body : false
    var result

    if (!root) {
      return
    }

    const key = [
      cfiBase, this.layout.width, this.layout.height, this.layout.pageWidth,
      this.layout.columnWidth, this.layout.gap, this.horizontal, this.direction,
      this.styleSignature, contents.mappingRevision,
    ].join(':')
    let state = this.history.get(contents)
    if (!state || state.root !== root || state.key !== key) {
      state = { root, key }
      this.history.set(contents, state)
    }
    const current = state.current
    if (current?.start === start && current.end === end) {
      result = { ...current.result }
    } else {
      const rtl = this.horizontal && this.direction === 'rtl'
      const later = current && (rtl
        ? current.start <= start && current.end <= end
        : current.start >= start && current.end >= end)
      const earlier = current && (rtl
        ? current.start >= start && current.end >= end
        : current.start <= start && current.end <= end)
      const resume = later
        ? { first: this.findBackwardResume(root, current.first, start, end), previous: root }
        : earlier ? current : undefined
      const ranges = this.findRanges(root, start, end, resume)
      const first = ranges.start!.startContainer
      result = this.rangePairToCfiPair(cfiBase, ranges)
      state.current = { start, end, first, previous: ranges.previous, result: { ...result } }
    }

    if (this._dev === true) {
      let doc = contents.document
      let startRange = new EpubCFI(result.start).toRange(doc)
      let endRange = new EpubCFI(result.end).toRange(doc)

      let selection = doc.defaultView!.getSelection()!
      let r = doc.createRange()
      selection.removeAllRanges()
      r.setStart(startRange!.startContainer, startRange!.startOffset)
      r.setEnd(endRange!.endContainer, endRange!.endOffset)
      selection.addRange(r)
    }

    return result
  }

  /**
   * Walk a node, preforming a function on each node it finds
   * @private
   * @param {Node} root Node to walkToNode
   * @param {function} func walk function
   * @return {*} returns the result of the walk function
   */
  walk(root: Node, func: (node: Text) => Node | undefined, from?: Node, reverse = false) {
    // IE11 has strange issue, if root is text node IE throws exception on
    // calling treeWalker.nextNode(), saying
    // Unexpected call to method or property access instead of returning null value
    if (root && root.nodeType === Node.TEXT_NODE) {
      return
    }
    // safeFilter is required so that it can work in IE as filter is a function for IE
    // and for other browser filter is an object.
    var filter = {
      acceptNode: function (node: Node) {
        if ((node as Text).data.trim().length > 0) {
          return NodeFilter.FILTER_ACCEPT
        } else {
          return NodeFilter.FILTER_REJECT
        }
      },
    }
    var safeFilter = filter.acceptNode as typeof filter.acceptNode & {
      acceptNode: (node: Node) => number
    }
    safeFilter.acceptNode = filter.acceptNode

    var treeWalker = (
      root.ownerDocument!.createTreeWalker as (
        root: Node,
        mask: number,
        filter: NodeFilter,
        expand: boolean,
      ) => TreeWalker
    )(root, NodeFilter.SHOW_TEXT, safeFilter, false)
    var node
    var result
    if (from?.nodeType === Node.TEXT_NODE && root.contains(from)) {
      treeWalker.currentNode = from
      result = func(from as Text)
      if (result) return result
    }
    while ((node = reverse ? treeWalker.previousNode() : treeWalker.nextNode())) {
      result = func(node as Text)
      if (result) break
    }

    return result
  }

  findBackwardResume(root: Node, from: Node, start: number, end: number) {
    return this.walk(root, (node) => {
      const bounds = nodeBounds(node)
      const before = this.horizontal && this.direction === 'rtl'
        ? bounds.left >= end
        : this.horizontal ? bounds.right <= start : bounds.bottom <= start
      return before ? node : undefined
    }, from, true) || root
  }

  findRanges(root: Node, start: number, end: number, earlier?: Pick<PageMapping, 'first' | 'previous'>) {
    let startNode: Node | undefined
    let endNode: Node | undefined
    let startPrevious = earlier?.previous || root
    let endPrevious = earlier?.first || root
    const horizontal = this.horizontal
    const rtl = horizontal && this.direction === 'rtl'

    this.walk(root, (node) => {
      const bounds = nodeBounds(node)
      if (!startNode) {
        const matches = rtl
          ? (bounds.right <= end && bounds.right >= start) || bounds.left < end
          : horizontal
            ? (bounds.left >= start && bounds.left <= end) || bounds.right > start
            : (bounds.top >= start && bounds.top <= end) || bounds.bottom > start
        if (matches) startNode = node
        else startPrevious = node
      }

      const leading = Math.round(rtl || horizontal ? bounds.left : bounds.top)
      const trailing = Math.round(rtl || horizontal ? bounds.right : bounds.bottom)
      if (rtl ? trailing < start : leading > end) {
        endNode = endPrevious
      } else if (rtl ? leading < start : trailing > end) {
        endNode = node
      } else {
        endPrevious = node
      }
      return endNode
    }, earlier?.first)

    const first = startNode || startPrevious
    const last = endNode || endPrevious
    return {
      start: this.findTextRange(first, start, end, 'start'),
      end: this.findTextRange(last, start, end, 'end'),
      previous: startPrevious,
    }
  }

  private findTextRange(node: Node, start: number, end: number, edge: 'start' | 'end') {
    const range = node.ownerDocument!.createRange()
    const text = node.nodeType === Node.TEXT_NODE ? node.textContent || '' : ''
    const firstEnd = text.indexOf(' ')
    if (firstEnd === -1) {
      range.selectNodeContents(node)
      if (text.length < 2) return range
      // One unbroken text node may span many pages. Locate the boundary in
      // original UTF-16 offsets, using a non-collapsed range on both engines.
      const rtl = this.horizontal && this.direction === 'rtl'
      const boundary = (edge === 'start') !== rtl ? start : end
      const bounds = range.getBoundingClientRect()
      const min = this.horizontal ? bounds.left : bounds.top
      const max = this.horizontal ? bounds.right : bounds.bottom
      if (min >= boundary || max <= boundary) return range
      let lo = 0
      let hi = text.length
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2)
        range.setStart(node, mid)
        range.setEnd(node, mid + 1)
        const box = range.getBoundingClientRect()
        const center = this.horizontal ? (box.left + box.right) / 2 : (box.top + box.bottom) / 2
        if (rtl ? center > boundary : center < boundary) lo = mid + 1
        else hi = mid
      }
      range.setStart(node, lo)
      range.collapse(true)
      return range
    }

    // Keep the original CFI boundaries: after the first range, resume at the next delimiter.
    let next = text.indexOf(' ', firstEnd + 1)
    let from = 0
    let to = firstEnd
    let fallbackStart = 0
    let fallbackEnd = firstEnd
    const ltr = this.horizontal && this.direction === 'ltr'
    const rtl = this.horizontal && this.direction === 'rtl'

    while (true) {
      range.setStart(node, from)
      range.setEnd(node, to)
      if (from === 0 && next === -1) return range

      const rect = range.getBoundingClientRect()
      const leading = ltr ? rect.left : rtl ? rect.right : rect.top
      if (edge === 'start') {
        if (rtl ? leading <= end : leading >= start) return range
        if (next === -1) break
      } else {
        if (from > 0 && (rtl ? leading < start : leading > end)) break
        const trailing = ltr ? rect.right : rtl ? rect.left : rect.bottom
        if (next === -1 || (rtl ? trailing < start : trailing > end)) return range
        fallbackStart = from
        fallbackEnd = to
      }

      from = next + 1
      next = text.indexOf(' ', from)
      to = next === -1 ? text.length : next
    }

    // Use the first span for a missed start and the previous span for an overshot end.
    range.setStart(node, fallbackStart)
    range.setEnd(node, fallbackEnd)
    return range
  }

  /**
   * Turn a pair of ranges into a pair of CFIs
   * @private
   * @param {string} cfiBase base string for an EpubCFI
   * @param {object} rangePair { start: Range, end: Range }
   * @return {object} { start: "epubcfi(...)", end: "epubcfi(...)" }
   */
  rangePairToCfiPair(
    cfiBase: string,
    rangePair: { start: Range | undefined; end: Range | undefined },
  ) {
    var startRange = rangePair.start
    var endRange = rangePair.end

    startRange!.collapse(true)
    endRange!.collapse(false)

    let startCfi = new EpubCFI(startRange, cfiBase).toString()
    let endCfi = new EpubCFI(endRange, cfiBase).toString()

    return {
      start: startCfi,
      end: endCfi,
    }
  }

  /**
   * Set the axis for mapping
   * @param {string} axis horizontal | vertical
   * @return {boolean} is it horizontal?
   */
  axis(axis?: string) {
    if (axis) {
      this.horizontal = axis === 'horizontal' ? true : false
    }
    return this.horizontal
  }
}

export default Mapping
