/// <reference types="vite/client" />
import {
  repairUndeclaredXlinkNamespace,
  repairXhtmlTags,
  repairXmlEntities,
} from './xhtml-repair'

export type LegacyWindow = Window & typeof globalThis

export class Deferred<T> {
  declare resolve: (value: T | PromiseLike<T>) => void
  declare reject: (reason?: unknown) => void
  readonly promise = new Promise<T>((resolve, reject) => {
    this.resolve = resolve
    this.reject = reject
  })
}

type QueryRoot = Document | Element

const ELEMENT_NODE = 1

function looksLikeNcxMarkup(markup: string, mime: DOMParserSupportedType) {
  return (
    mime === 'text/xml' &&
    typeof markup === 'string' &&
    /<\s*ncx(?:\s|>)/i.test(markup) &&
    /<\s*navMap(?:\s|>)/i.test(markup)
  )
}

function sanitizeNcxNavLabelText(markup: string) {
  return markup.replace(
    /(<\s*text\b[^>]*>)([\s\S]*?)(<\s*\/\s*text\s*>)/gi,
    function (_match: string, open: string, text: string, close: string) {
      return open + text.replace(/</g, '&lt;') + close
    },
  )
}

function isParserErrorDocument(doc: Document) {
  var root = doc && doc.documentElement
  if (!root) return false

  var isParserError = function (node: Element | null) {
    return (
      node &&
      String(node.localName || node.nodeName).toLowerCase() === 'parsererror'
    )
  }
  if (isParserError(root)) return true

  return isParserError(root.firstElementChild)
}

/**
 * Generates a UUID
 * based on: http://stackoverflow.com/questions/105034/how-to-create-a-guid-uuid-in-javascript
 * @returns {string} uuid
 * @memberof Core
 */
export function uuid() {
  var d = new Date().getTime()
  var uuid = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(
    /[xy]/g,
    function (c) {
      var r = ((d + Math.random() * 16) % 16) | 0
      d = Math.floor(d / 16)
      return (c == 'x' ? r : (r & 0x7) | 0x8).toString(16)
    },
  )
  return uuid
}

/**
 * @param {any} n
 * @returns {boolean}
 * @memberof Core
 */
export function isNumber(n: string | number | null | undefined) {
  return !isNaN(parseFloat(n as string)) && isFinite(n as number)
}

/**
 * Get a prefixed css property
 * @param {string} unprefixed
 * @returns {string}
 * @memberof Core
 */
export function prefixed(unprefixed: string) {
  var vendors = ['Webkit', 'webkit', 'Moz', 'O', 'ms']
  var prefixes = ['-webkit-', '-webkit-', '-moz-', '-o-', '-ms-']
  var lower = unprefixed.toLowerCase()
  var length = vendors.length

  if (
    typeof document === 'undefined' ||
    typeof (document.body.style as unknown as Record<string, string>)[lower] !=
      'undefined'
  ) {
    return unprefixed
  }

  for (var i = 0; i < length; i++) {
    if (
      typeof (document.body.style as unknown as Record<string, string>)[
        prefixes[i]! + lower
      ] != 'undefined'
    ) {
      return prefixes[i] + lower
    }
  }

  return unprefixed
}

/**
 * Apply defaults to an object
 * @param {object} obj
 * @returns {object}
 * @memberof Core
 */
export function defaults<T extends object>(obj: T, ...sources: Partial<T>[]): T {
  for (const source of sources) {
    for (const prop in source) {
      if (obj[prop] === undefined) obj[prop] = source[prop]!
    }
  }
  return obj
}

/**
 * Extend properties of an object
 * @param {object} target
 * @returns {object}
 * @memberof Core
 */
export function extend<T extends object, S extends object>(
  target: T,
  source: S,
): T & S
export function extend<T extends object, S extends object, U extends object>(
  target: T,
  source: S,
  other: U,
): T & S & U
export function extend<T extends object, S extends object>(
  target: T,
  source: S | undefined,
): T & Partial<S>
export function extend(target: object, ...sources: (object | undefined)[]) {
  sources.forEach(function (source) {
    if (!source) return
    Object.getOwnPropertyNames(source).forEach(function (propName) {
      Object.defineProperty(
        target,
        propName,
        Object.getOwnPropertyDescriptor(source, propName)!,
      )
    })
  })
  return target
}

/**
 * Find the bounds of an element
 * taking padding and margin into account
 * @param {element} el
 * @returns {{ width: Number, height: Number}}
 * @memberof Core
 */
export function bounds(el: Element) {
  const style = window.getComputedStyle(el)
  return sumBoxEdges(style, parseFloat(style.width) || 0, parseFloat(style.height) || 0)
}

/**
 * Find the bounds of an element
 * taking padding, margin and borders into account
 * @param {element} el
 * @returns {{ width: Number, height: Number}}
 * @memberof Core
 */
export function borders(el: Element) {
  return sumBoxEdges(window.getComputedStyle(el), 0, 0)
}

function sumBoxEdges(style: CSSStyleDeclaration, width: number, height: number) {
  const widthProps = [
    'paddingRight',
    'paddingLeft',
    'marginRight',
    'marginLeft',
    'borderRightWidth',
    'borderLeftWidth',
  ] as const
  const heightProps = [
    'paddingTop',
    'paddingBottom',
    'marginTop',
    'marginBottom',
    'borderTopWidth',
    'borderBottomWidth',
  ] as const

  widthProps.forEach(function (prop) {
    width +=
      parseFloat(style[prop]) || 0
  })

  heightProps.forEach(function (prop) {
    height +=
      parseFloat(style[prop]) || 0
  })

  return {
    height,
    width,
  }
}

/**
 * Find the bounds of any node
 * allows for getting bounds of text nodes by wrapping them in a range
 * @param {node} node
 * @returns {BoundingClientRect}
 * @memberof Core
 */
export function nodeBounds(node: Node) {
  let elPos
  let doc = node.ownerDocument!
  if (node.nodeType == Node.TEXT_NODE) {
    let elRange = doc.createRange()
    elRange.selectNodeContents(node)
    elPos = elRange.getBoundingClientRect()
  } else {
    elPos = (node as Element).getBoundingClientRect()
  }
  return elPos
}

/**
 * Find the equivalent of getBoundingClientRect of a browser window
 * @returns {{ width: Number, height: Number, top: Number, left: Number, right: Number, bottom: Number }}
 * @memberof Core
 */
export function windowBounds() {
  var width = window.innerWidth
  var height = window.innerHeight

  return {
    top: 0,
    left: 0,
    right: width,
    bottom: height,
    width: width,
    height: height,
  }
}

/**
 * Gets the index of a node in its parent
 * @param {Node} node
 * @param {string} typeId
 * @return {number} index
 * @memberof Core
 */
export function indexOfNode(node: Node, typeId: number) {
  var parent = node.parentNode!
  var children = parent.childNodes
  var sib
  var index = -1
  for (var i = 0; i < children.length; i++) {
    sib = children[i]!
    if (sib.nodeType === typeId) {
      index++
    }
    if (sib == node) break
  }

  return index
}

/**
 * Gets the index of an element node in its parent
 * @param {element} elementNode
 * @returns {number} index
 * @memberof Core
 */
export function indexOfElementNode(elementNode: Element) {
  return indexOfNode(elementNode, ELEMENT_NODE)
}

/**
 * Check if extension is xml
 * @param {string} ext
 * @returns {boolean}
 * @memberof Core
 */
export function isXml(ext: string) {
  return ['xml', 'opf', 'ncx'].indexOf(ext) > -1
}

/**
 * Get type of an object
 * @param {object} obj
 * @returns {string} type
 * @memberof Core
 */
export function type(obj: unknown) {
  return Object.prototype.toString.call(obj).slice(8, -1)
}

/**
 * Parse xml (or html) markup
 * @param {string} markup
 * @param {string} mime
 * @returns {document} document
 * @memberof Core
 */
export function parse(markup: string, mime: DOMParserSupportedType) {
  var doc

  // Remove byte order mark before parsing
  // https://www.w3.org/International/questions/qa-byte-order-mark
  if (markup.charCodeAt(0) === 0xfeff) {
    markup = markup.slice(1)
  }

  if (looksLikeNcxMarkup(markup, mime)) {
    markup = sanitizeNcxNavLabelText(markup)
  }

  doc = new DOMParser().parseFromString(markup, mime)

  // Keep valid XHTML untouched and accept a repair only after strict re-parsing.
  if (mime === 'application/xhtml+xml' && isParserErrorDocument(doc)) {
    const entityRepairedMarkup = repairXmlEntities(markup)
    const tagRepairedMarkup = repairXhtmlTags(entityRepairedMarkup)
    const repairedMarkup = repairUndeclaredXlinkNamespace(tagRepairedMarkup)
    if (repairedMarkup !== markup) {
      var repairedDoc = new DOMParser().parseFromString(repairedMarkup, mime)
      if (!isParserErrorDocument(repairedDoc)) {
        if (import.meta.env.DEV) {
          console.warn('[Flow Reader] Repaired malformed XHTML', {
            entities: entityRepairedMarkup !== markup,
            tagRepairs: tagRepairedMarkup !== entityRepairedMarkup,
            undeclaredXlinkNamespace: repairedMarkup !== tagRepairedMarkup,
          })
        }
        return repairedDoc
      }
    }
  }

  return doc
}

/**
 * querySelector polyfill
 * @param {element} el
 * @param {string} sel selector string
 * @returns {element} element
 * @memberof Core
 */
export function qs(el: QueryRoot, sel: string) {
  var elements
  if (!el) {
    throw new Error('No Element Provided')
  }

  if (typeof el.querySelector != 'undefined') {
    return el.querySelector(sel)
  } else {
    elements = el.getElementsByTagName(sel)
    if (elements.length) {
      return elements[0]
    }
  }
}

/**
 * querySelectorAll polyfill
 * @param {element} el
 * @param {string} sel selector string
 * @returns {element[]} elements
 * @memberof Core
 */
export function qsa(el: QueryRoot, sel: string) {
  if (typeof el.querySelector != 'undefined') {
    return el.querySelectorAll(sel)
  } else {
    return el.getElementsByTagName(sel)
  }
}

/**
 * querySelector by property
 * @param {element} el
 * @param {string} sel selector string
 * @param {object[]} props
 * @returns {element[]} elements
 * @memberof Core
 */
export function qsp(el: QueryRoot, sel: string, props: Record<string, string>) {
  var q, filtered: Element[] | undefined
  if (typeof el.querySelector != 'undefined') {
    sel += '['
    for (var prop in props) {
      sel += prop + "~='" + props[prop] + "'"
    }
    sel += ']'
    return el.querySelector(sel)
  } else {
    q = el.getElementsByTagName(sel)
    filtered = Array.prototype.slice.call(q, 0).filter(function (el: Element) {
      for (var prop in props) {
        if (el.getAttribute(prop) === props[prop]) {
          return true
        }
      }
      return false
    })

    if (filtered) {
      return filtered[0]
    }
  }
}

/**
 * querySelector with filter by epub type
 * @param {element} html
 * @param {string} element element type to find
 * @param {string} type epub type to find
 * @returns {element[]} elements
 * @memberof Core
 */
export function querySelectorByType(
  html: QueryRoot,
  element: string,
  type: string,
) {
  var query: Element | ArrayLike<Element> | null | undefined
  if (typeof html.querySelector != 'undefined') {
    query = html.querySelector(`${element}[*|type="${type}"]`)
  }
  // Handle IE not supporting namespaced epub:type in querySelector
  if (!query || (query as ArrayLike<Element>).length === 0) {
    query = qsa(html, element)
    for (var i = 0; i < query.length; i++) {
      if (
        query[i]!.getAttributeNS('http://www.idpf.org/2007/ops', 'type') ===
          type ||
        query[i]!.getAttribute('epub:type') === type
      ) {
        return query[i]
      }
    }
  } else {
    return query as Element
  }
}

/**
 * Find direct descendents of an element
 * @param {element} el
 * @returns {element[]} children
 * @memberof Core
 */
export function findChildren(el: Node) {
  var result: Element[] = []
  var childNodes = el.childNodes
  for (var i = 0; i < childNodes.length; i++) {
    let node = childNodes[i]!
    if (node.nodeType === 1) {
      result.push(node as Element)
    }
  }
  return result
}

/**
 * Find all direct descendents of a specific type
 * @param {element} el
 * @param {string} nodeName
 * @param {boolean} [single]
 * @returns {element[]} children
 * @memberof Core
 */
export function filterChildren(
  el: Node,
  nodeName: string,
  single: true,
): Element | undefined
export function filterChildren(
  el: Node,
  nodeName: string,
  single?: false,
): Element[]
export function filterChildren(el: Node, nodeName: string, single?: boolean) {
  var result: Element[] = []
  var childNodes = el.childNodes
  for (var i = 0; i < childNodes.length; i++) {
    let node = childNodes[i]!
    if (node.nodeType === 1 && node.nodeName.toLowerCase() === nodeName) {
      if (single) {
        return node as Element
      } else {
        result.push(node as Element)
      }
    }
  }
  if (!single) {
    return result
  }
}
