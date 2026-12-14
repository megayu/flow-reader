import type Section from './section'
import type { NavItem } from './navigation'
import type { RenditionOptions } from './rendition'
export interface BookOptions {
  requestMethod?: (
    url: string,
    type?: string,
    withCredentials?: boolean,
    headers?: Record<string, string>,
  ) => Promise<unknown>
  requestCredentials?: boolean
  requestHeaders?: Record<string, string>
  containerRootUrl?: string
  imageCandidates?: readonly string[]
  onSectionEvicted?: (index: number) => void
  canonical?: (path: string) => string
}

import Navigation from './navigation'
import Packaging from './packaging'
import Rendition from './rendition'
import Resources from './resources'
import Spine from './spine'
import SectionCache from './section-cache'
import { decodeHrefPathSegments, encodeHrefPathSegments } from './utils/href'
import Path from './utils/path'
import request from './utils/request'
import Url from './utils/url'

function normalizedNavigationHref(href: string) {
  if (!href) return

  return href.split('#')[0]
}

function splitHrefSuffix(href: string) {
  let hashIndex = href.indexOf('#')
  let queryIndex = href.indexOf('?')
  let suffixIndex =
    hashIndex === -1
      ? queryIndex
      : queryIndex === -1
        ? hashIndex
        : Math.min(hashIndex, queryIndex)

  return suffixIndex === -1
    ? { path: href, suffix: '' }
    : { path: href.slice(0, suffixIndex), suffix: href.slice(suffixIndex) }
}

function resolveNavigationHrefFromNavPath(
  href: string,
  navPath: Path,
  packagePath: Path,
) {
  if (!href || href.charAt(0) === '#') return href
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.indexOf('//') === 0) {
    return href
  }

  let { path, suffix } = splitHrefSuffix(href)
  if (!path) return href

  // Resolve against the actual nav location before returning to OPF-relative
  // spine hrefs; the nav document can live above the package directory.
  return packagePath.relative(navPath.resolve(path.replace(/\\/g, '/'))) + suffix
}

function addReadableSectionHref(index: Set<string>, href: string) {
  let normalized = normalizedNavigationHref(href)
  if (!normalized) return

  index.add(normalized)
  index.add(encodeURI(normalized))
  index.add(encodeHrefPathSegments(normalized))
  index.add(decodeHrefPathSegments(normalized))
}

function readableSectionHrefIndex(sections: Section[]) {
  let index = new Set<string>()

  sections.forEach((section) => {
    if (section && section.linear && section.resourceAvailable !== false) {
      addReadableSectionHref(index, section.href)
      section.hrefAliases.forEach((href) => {
        addReadableSectionHref(index, href)
      })
    }
  })

  return index
}

function navigationHrefMatchesReadableSection(
  readableHrefs: Set<string>,
  href: string,
) {
  let normalized = normalizedNavigationHref(href)
  if (!normalized) return false

  if (
    readableHrefs.has(normalized) ||
    readableHrefs.has(encodeURI(normalized)) ||
    readableHrefs.has(encodeHrefPathSegments(normalized)) ||
    readableHrefs.has(decodeHrefPathSegments(normalized))
  ) {
    return true
  }

  return false
}

function normalizeNavigationHrefsBySpine(
  items: NavItem[],
  readableHrefs: Set<string>,
  packagePath: Path,
  navPath?: Path,
) {
  if (!items || !navPath) return

  items.forEach((item) => {
    if (
      item.href &&
      !navigationHrefMatchesReadableSection(readableHrefs, item.href)
    ) {
      let resolved = resolveNavigationHrefFromNavPath(item.href, navPath, packagePath)
      if (navigationHrefMatchesReadableSection(readableHrefs, resolved)) {
        item.href = resolved
      }
    }

    normalizeNavigationHrefsBySpine(item.subitems, readableHrefs, packagePath, navPath)
  })
}

/** The native reader source exposes both packed and unpacked books as an OPF URL. */
class Book {
  readonly settings: BookOptions
  readonly opened: Promise<Book>
  readonly ready: Promise<Navigation>
  readonly spine = new Spine()
  readonly url: Url
  readonly path: Path
  readonly request: NonNullable<BookOptions['requestMethod']>
  declare navigation: Navigation
  declare resources: Resources
  declare rendition: Rendition | undefined
  declare package: Packaging
  private documents: SectionCache
  private closed = false
  isOpen = false

  constructor(url: string, options: BookOptions = {}) {
    this.settings = options
    this.request = options.requestMethod ?? request
    this.url = new Url(url)
    this.path = new Path(this.url.Path.toString())
    this.documents = new SectionCache(
      () => {
        const keep = new Set(this.rendition?.session.getViews().map((view) => view.section))
        const location = this.rendition?.location
        if (location) {
          for (const { index } of [location.start, location.end]) {
            const section = this.spine.get(index)
            if (section) keep.add(section)
          }
        }
        return keep
      },
      (foreground, now) => this.resources?.imageResources?.updateForeground(foreground, now),
      options.onSectionEvicted,
    )
    this.opened = this.open()
    // A broken TOC must not delay or reject a readable publication.
    this.ready = this.opened.then(() => this.loadNavigation())
    void this.ready.catch(() => {})
  }

  private async open() {
    const xml = await this.load(this.url.Path.toString(), 'opf')
    if (this.closed) throw new Error('Book closed')
    this.package = new Packaging(xml as Document)
    this.spine.unpack(
      this.package,
      (path, absolute) => this.resolve(path, absolute)!,
      this.canonical.bind(this),
    )
    this.resources = new Resources(this.package.manifest, {
      request: this.request,
      rootUrl: this.packageRootUrl(),
      containerRootUrl: this.settings.containerRootUrl,
      imageCandidates: this.settings.imageCandidates,
    })
    const load = this.load.bind(this)
    for (const section of this.spine.spineItems) {
      section.request = load
      section.onDocumentAccess = this.documents.touch
      section.imageResources = this.resources.imageResources
    }
    this.spine.hooks.content.register(
      this.resources.resolveSectionResourceUrls.bind(this.resources),
    )
    this.isOpen = true
    return this
  }

  load(path: string, type?: string) {
    return this.request(this.resolve(path)!, type, this.settings.requestCredentials, this.settings.requestHeaders)
  }

  /**
   * Resolve a path to it's absolute position in the Book
   * @param  {string} path
   * @param  {boolean} [absolute] force resolving the full URL
   * @return {string}          the resolved path string
   */
  resolve(path: string, absolute?: boolean) {
    if (!path) {
      return
    }
    var resolved = path
    var isAbsolute = path.indexOf('://') > -1

    if (isAbsolute) {
      return path
    }

    if (this.path) {
      resolved = this.path.resolve(path)
    }

    if (absolute != false && this.url) {
      resolved = this.url.resolve(resolved)
    }

    return resolved
  }

  /**
   * Get a canonical link to a path
   * @param  {string} path
   * @return {string} the canonical path string
   */
  canonical(path: string) {
    var url = path

    if (!path) {
      return ''
    }

    if (this.settings.canonical) {
      url = this.settings.canonical(path)
    } else {
      url = this.resolve(path, true)!
    }

    return url
  }

  private async loadNavigation() {
    const path = this.package.navPath || this.package.ncxPath
    const doc = path ? await this.load(path, 'xml') as Document : undefined
    if (this.closed) throw new Error('Book closed')
    this.navigation = new Navigation(doc)
    this.filterNavigationBySpine(this.package)
    return this.navigation
  }

  /**
   * Remove navigation entries that do not point at readable spine sections.
   * @private
   */
  filterNavigationBySpine(packaging: Packaging) {
    if (!this.navigation || !this.navigation.filter || !this.spine) {
      return
    }

    let readableHrefs = readableSectionHrefIndex(this.spine.spineItems)
    let navPath = packaging && (packaging.navPath || packaging.ncxPath)

    normalizeNavigationHrefsBySpine(
      this.navigation.toc,
      readableHrefs,
      this.path,
      navPath ? new Path(this.path.resolve(navPath)) : undefined,
    )

    this.navigation.filter((item) => {
      if (!item.href) {
        return true
      }

      return navigationHrefMatchesReadableSection(readableHrefs, item.href)
    })
  }

  /**
   * Gets a Section of the Book from the Spine
   * Alias for `book.spine.get`
   * @param {string} target
   * @return {Section}
   */
  section(target?: string | number) {
    return this.spine.get(target)
  }

  /**
   * Create and attach the book's rendering session.
   * @param  {Element} element reader container
   * @param  {object} [options]
   * @return {Promise<Rendition>}
   */
  async renderTo(element: HTMLElement, options?: RenditionOptions) {
    this.rendition?.destroy()
    const rendition = new Rendition(this, options)
    this.rendition = rendition
    await rendition.attachTo(element)
    return rendition
  }

  updateResourceActivity(foreground: boolean, now: number) {
    this.documents.updateActivity(foreground, now)
  }

  /** Stop background tasks and image acquisitions as soon as a tab begins closing. */
  beginClose() {
    this.documents.destroy()
    this.resources?.imageResources?.destroy()
  }

  destroy() {
    if (this.closed) return
    this.closed = true
    this.documents.destroy()
    this.isOpen = false
    this.rendition?.destroy()
    this.rendition = undefined
    this.spine.destroy()
    this.resources?.destroy()
    this.package?.destroy()
  }

  packageRootUrl() {
    if (!this.path || !this.url) {
      return
    }

    if (this.path.isAbsolute(this.path.directory)) {
      return ensureDirectoryUrl(this.url.resolve('.'))
    }

    return ensureDirectoryUrl(this.url.resolve(this.path.directory || '.'))
  }
}

export default Book

function ensureDirectoryUrl(url: string) {
  if (!url || url.charAt(url.length - 1) === '/') {
    return url
  }

  return url + '/'
}
