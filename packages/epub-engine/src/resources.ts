import type Section from './section'
import type { SectionRequest } from './section'
import type { PackagingManifestObject } from './packaging'

export interface ResourceOptions {
  request?: SectionRequest
  rootUrl?: string
  containerRootUrl?: string
  imageCandidates?: readonly string[]
}
type SeenUrls = Record<string, boolean>
type UrlResolver = (src: string) => string

import path from './utils/posix-path'
import { createBlobUrl, revokeBlobUrl } from './utils/core'
import { resolveDirectFallback } from './utils/fallback'
import { decodeHrefPathSegments, encodeHrefPathSegments, stripHrefSuffix } from './utils/href'
import Url from './utils/url'
import { ImageResourceScope } from './image-resources'

class Resources {
  readonly imageResources?: ImageResourceScope
  readonly settings: ResourceOptions
  private ownedBlobUrls?: Set<string> = new Set()
  private pendingCss = new Map<string, Promise<string>>()
  private resolvedCssUrls: Record<string, string> = Object.create(null)
  private directImageFallbacks?: Record<string, string>
  private fallbackUrlIndexes: Record<string, Record<string, string>> = Object.create(null)

  constructor(manifest: PackagingManifestObject, options: ResourceOptions = {}) {
    this.settings = options
    if (options.imageCandidates?.length) {
      this.imageResources = new ImageResourceScope(options.imageCandidates)
    }
    for (const item of Object.values(manifest)) {
      if (!item.fallback) continue
      const fallback = resolveDirectFallback(manifest, item, isSupportedImageMediaType)
      if (fallback && fallback !== item && item.href && fallback.href) {
        this.directImageFallbacks ??= Object.create(null)
        this.directImageFallbacks![item.href] = fallback.href
      }
    }
  }

  createOwnedBlobUrl(content: BlobPart, mime: string) {
    if (!this.ownedBlobUrls) return ''
    var url = createBlobUrl(content, mime)
    if (url) {
      this.ownedBlobUrls.add(url)
    }
    return url
  }

  resolveSectionResourceUrls(doc: Document, section: Section) {
    if (!doc || !section || !section.url) {
      return Promise.resolve(undefined)
    }

    var sectionUrl = new Url(section.url)
    var packageRootUrl = resolvePackageRootUrl(
      this.settings.rootUrl,
      section,
      sectionUrl,
    )
    var containerRootUrl = resolveContainerRootUrl(
      this.settings.containerRootUrl,
      packageRootUrl,
    )

    if (packageRootUrl && section.href) {
      sectionUrl = new Url(packageRootUrl.resolve(stripUrlPath(section.href)))
    }

    var stylesheetTasks: Promise<void>[] = []
    var resolveResourceUrl = this.directImageFallbacks
      ? (src: string) => {
          return this.resolveResourceFallback(
            src,
            sectionUrl,
            packageRootUrl,
            containerRootUrl,
          )
        }
      : undefined

    eachElement(doc, (element) => {
      var tagName = getTagName(element)

      resolveElementAttribute(
        element,
        sectionUrl,
        containerRootUrl,
        'src',
        resolveResourceUrl,
      )
      resolveElementAttribute(
        element,
        sectionUrl,
        containerRootUrl,
        'poster',
        resolveResourceUrl,
      )
      resolveElementAttribute(
        element,
        sectionUrl,
        containerRootUrl,
        'data',
        resolveResourceUrl,
      )
      resolveElementAttribute(
        element,
        sectionUrl,
        containerRootUrl,
        'xlink:href',
        resolveResourceUrl,
      )
      resolveSrcsetAttribute(
        element,
        sectionUrl,
        containerRootUrl,
        resolveResourceUrl,
      )
      resolveStyleAttribute(element, sectionUrl, containerRootUrl)

      if (tagName === 'image') {
        resolveElementAttribute(
          element,
          sectionUrl,
          containerRootUrl,
          'href',
          resolveResourceUrl,
        )
      }

      if (tagName === 'link') {
        var href = element.getAttribute('href')
        if (isBlockedResourceUrl(href)) {
          removeElement(element)
          return
        }

        if (!shouldResolveUrl(href)) {
          return
        }

        if (isStylesheetLink(element)) {
          stylesheetTasks.push(
            this.createResolvedCssUrl(href!, sectionUrl, containerRootUrl).then(
              (url) => {
                element.setAttribute('href', url)
              },
            ),
          )
        } else {
          element.setAttribute(
            'href',
            resolveLocalUrl(href!, sectionUrl, containerRootUrl),
          )
        }
      }
    })

    return Promise.all(stylesheetTasks).then(() => {
      return resolveInlineStyleElements.call(
        this,
        doc,
        sectionUrl,
        containerRootUrl,
      )
    })
  }

  resolveResourceFallback(
    src: string,
    baseUrl: Url,
    packageRootUrl: Url | undefined,
    containerRootUrl?: Url,
  ) {
    var absolute = resolveLocalUrl(src, baseUrl, containerRootUrl)

    if (!packageRootUrl || !shouldResolveUrl(src)) {
      return absolute
    }

    var root = packageRootUrl.toString()
    var index = this.fallbackUrlIndexes[root]

    if (!index) {
      index = Object.create(null)
      Object.keys(this.directImageFallbacks!).forEach((href) => {
        var fallbackHref = this.directImageFallbacks![href]!
        var primary = packageRootUrl.resolve(stripUrlPath(href))
        var fallback = packageRootUrl.resolve(stripUrlPath(fallbackHref))

        resourceUrlVariants(primary).forEach((variant) => {
          index![variant] = fallback
        })
      })
      this.fallbackUrlIndexes[root] = index!
    }

    var suffix = getUrlSuffix(absolute)
    var path = stripHrefSuffix(absolute)
    var fallback

    resourceUrlVariants(path).some((variant) => {
      fallback = index![variant]
      return Boolean(fallback)
    })

    return fallback ? fallback + suffix : absolute
  }

  createResolvedCssUrl(
    href: string,
    sectionUrl: Url,
    rootUrl?: Url,
  ): Promise<string> {
    var absolute = resolveLocalUrl(href, sectionUrl, rootUrl)

    return this.createResolvedCssUrlFromAbsolute(absolute, rootUrl)
  }

  createResolvedCssUrlFromAbsolute(
    absolute: string,
    rootUrl?: Url,
    seen?: SeenUrls,
  ): Promise<string> {
    if (!this.ownedBlobUrls) return Promise.resolve('')
    if (this.resolvedCssUrls[absolute]) {
      return Promise.resolve(this.resolvedCssUrls[absolute])
    }

    // Nested imports must never wait on a root that may in turn import them.
    if (seen?.[absolute]) return Promise.resolve('data:text/css,')
    const pending = this.pendingCss.get(absolute)
    if (!seen && pending) return pending
    const task = this.resolveStylesheet(absolute, rootUrl, seen ?? Object.create(null))
      .catch(() => 'data:text/css,')
    if (seen) return task
    this.pendingCss.set(absolute, task)
    return task.finally(() => this.pendingCss.delete(absolute))
  }

  private async resolveStylesheet(absolute: string, rootUrl: Url | undefined, seen: SeenUrls) {
    seen[absolute] = true
    const text = await this.settings.request!(absolute, 'text') as string
    const cssUrl = new Url(absolute)
    const imported = await resolveCssImports.call(this, text, cssUrl, rootUrl, seen)
    if (!this.ownedBlobUrls) return ''
    return this.resolvedCssUrls[absolute] ??=
      this.createOwnedBlobUrl(resolveCssUrls(imported, cssUrl, rootUrl), 'text/css')
  }

  destroy() {
    this.imageResources?.destroy()
    if (this.ownedBlobUrls) {
      this.ownedBlobUrls.forEach((url) => {
        try {
          revokeBlobUrl(url)
        } catch (error) {
          // Ignore URLs already released by the browser.
        }
      })
      this.ownedBlobUrls.clear()
    }

    this.pendingCss.clear()
    this.ownedBlobUrls = undefined
    this.resolvedCssUrls = Object.create(null)
    this.directImageFallbacks = undefined
    this.fallbackUrlIndexes = Object.create(null)
  }
}

const ABSOLUTE_URL_RE = /^[a-z][a-z0-9+.-]*:/i
const BLOCKED_RESOURCE_URL_RE = /^(?:file|res):/i
const CSS_IMPORT_RE =
  /@import\s+(?:url\(\s*)?(['"]?)([^'")\s;]+)\1\s*\)?([^;]*);/gi
const CSS_URL_RE = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi
const EMPTY_RESOURCE_URL = 'data:,'
const SUPPORTED_IMAGE_MEDIA_TYPES = [
  'image/avif',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/svg+xml',
  'image/webp',
]

function isSupportedImageMediaType(mediaType: string | undefined) {
  return SUPPORTED_IMAGE_MEDIA_TYPES.includes(
    typeof mediaType === 'string' ? mediaType.toLowerCase() : '',
  )
}

function stripUrlPath(src: string) {
  return decodeUrlPath(stripHrefSuffix(src))
}

function getUrlSuffix(src: string) {
  return src.slice(stripHrefSuffix(src).length)
}

function decodeUrlPath(src: string) {
  try {
    return decodeURI(src)
  } catch {
    return src
  }
}

function addResourceUrlVariant(result: string[], seen: SeenUrls, url: string) {
  if (!url || seen[url]) {
    return
  }

  seen[url] = true
  result.push(url)
}

function resourceUrlVariants(url: string) {
  var variants: string[] = []
  var seen: SeenUrls = Object.create(null)
  var path = stripHrefSuffix(url)
  var suffix = getUrlSuffix(url)
  var decoded = decodeHrefPathSegments(path)
  var encoded = encodeHrefPathSegments(decoded)

  addResourceUrlVariant(variants, seen, url)
  addResourceUrlVariant(variants, seen, decoded + suffix)
  addResourceUrlVariant(variants, seen, encoded + suffix)

  return variants
}

function shouldResolveUrl(src: string | null | undefined) {
  var value = src && src.trim()

  return (
    value &&
    value.charAt(0) !== '#' &&
    value.indexOf('//') !== 0 &&
    !isBlockedResourceUrl(value) &&
    !ABSOLUTE_URL_RE.test(value)
  )
}

function isBlockedResourceUrl(src: string | null | undefined) {
  var value = src && src.trim()

  return !!value && BLOCKED_RESOURCE_URL_RE.test(value)
}

function resolvePackageRootUrl(
  rootUrl: string | undefined,
  section: Section,
  sectionUrl: Url,
) {
  var configured = rootUrl && new Url(ensureDirectoryUrl(rootUrl))
  return configured || derivePackageRootUrl(section, sectionUrl)
}

function resolveContainerRootUrl(
  containerRootUrl: string | undefined,
  packageRootUrl: Url | undefined,
) {
  return containerRootUrl
    ? new Url(ensureDirectoryUrl(containerRootUrl))
    : packageRootUrl
}

function derivePackageRootUrl(section: Section, sectionUrl: Url) {
  if (!section || !section.href || !sectionUrl) {
    return
  }

  var sectionHref = stripUrlPath(section.href).replace(/\\/g, '/')
  var segments = sectionHref.split('/').filter(Boolean)
  var parentSteps = Math.max(0, segments.length - 1)
  var relativeRoot = parentSteps
    ? new Array(parentSteps).fill('..').join('/')
    : '.'

  return new Url(ensureDirectoryUrl(sectionUrl.resolve(relativeRoot)))
}

function resolveLocalUrl(src: string, baseUrl: Url, rootUrl?: Url) {
  var assetPath

  if (!shouldResolveUrl(src)) {
    return src
  }

  assetPath = stripUrlPath(src)

  if (!assetPath) {
    return src
  }

  if (assetPath.charAt(0) === '/' && rootUrl) {
    return rootUrl.resolve(assetPath.slice(1)) + getUrlSuffix(src)
  }

  if (rootUrl) {
    return resolveWithinRoot(assetPath, baseUrl, rootUrl) + getUrlSuffix(src)
  }

  return baseUrl.resolve(assetPath) + getUrlSuffix(src)
}

function resolveWithinRoot(assetPath: string, baseUrl: Url, rootUrl: Url) {
  var relativeBase = path.relative(
    rootUrl.Path.directory,
    baseUrl.Path.directory,
  )
  var normalized = path
    .resolve('/', relativeBase, assetPath)
    .replace(/^\/+/, '')

  // EPUB-local references cannot traverse above the publication container.
  return rootUrl.resolve(normalized)
}

function resolveSrcsetAttribute(
  element: Element,
  baseUrl: Url,
  rootUrl?: Url,
  resolver?: UrlResolver,
) {
  var srcset = element.getAttribute('srcset')

  if (!srcset) {
    return
  }

  element.setAttribute(
    'srcset',
    srcset
      .split(',')
      .map((candidate) => {
        var parts = candidate.trim().split(/\s+/)
        if (!parts[0]) {
          return candidate
        }

        if (isBlockedResourceUrl(parts[0])) {
          return ''
        }

        parts[0] = resolver
          ? resolver(parts[0])
          : resolveLocalUrl(parts[0], baseUrl, rootUrl)
        return parts.join(' ')
      })
      .filter(Boolean)
      .join(', '),
  )
}

function resolveElementAttribute(
  element: Element,
  baseUrl: Url,
  rootUrl: Url | undefined,
  attribute: string,
  resolver?: UrlResolver,
) {
  var value = element.getAttribute(attribute)

  if (!value) {
    return
  }

  if (isBlockedResourceUrl(value)) {
    element.removeAttribute(attribute)
    return
  }

  element.setAttribute(
    attribute,
    resolver ? resolver(value) : resolveLocalUrl(value, baseUrl, rootUrl),
  )
}

function resolveStyleAttribute(element: Element, baseUrl: Url, rootUrl?: Url) {
  var style = element.getAttribute('style')

  if (!style) {
    return
  }

  element.setAttribute('style', resolveCssUrls(style, baseUrl, rootUrl))
}

function resolveInlineStyleElements(
  this: Resources,
  doc: Document,
  baseUrl: Url,
  rootUrl?: Url,
) {
  var styles = doc.getElementsByTagName('style')
  var tasks: Promise<void>[] = []

  for (var i = 0; i < styles.length; i++) {
    let style = styles[i]!
    tasks.push(
      resolveCssImports
        .call(this, style.textContent!, baseUrl, rootUrl)
        .then((withImports) => {
          style.textContent = resolveCssUrls(withImports, baseUrl, rootUrl)
        }),
    )
  }

  return Promise.all(tasks)
}

function resolveCssImports(
  this: Resources,
  css: string,
  baseUrl: Url,
  rootUrl?: Url,
  seen?: SeenUrls,
): Promise<string> {
  if (!css) {
    return Promise.resolve(css)
  }

  var replacements: Promise<{ token: string; replacement: string }>[] = []
  var output = css.replace(
    CSS_IMPORT_RE,
    (match: string, quote: string, url: string, suffix: string) => {
      if (isBlockedResourceUrl(url)) {
        return ''
      }

      if (!shouldResolveUrl(url)) {
        return match
      }

      var absolute = resolveLocalUrl(url, baseUrl, rootUrl)
      var token = '/* FLOW_CSS_IMPORT_' + replacements.length + ' */'
      replacements.push(
        this.createResolvedCssUrlFromAbsolute(absolute, rootUrl, seen).then(
          (resolved) => {
            return {
              token,
              replacement: '@import url("' + resolved + '")' + suffix + ';',
            }
          },
        ),
      )
      return token
    },
  )

  return Promise.all(replacements).then((items) => {
    items.forEach((item) => {
      output = output.replace(item.token, item.replacement)
    })
    return output
  })
}

function resolveCssUrls(css: string, baseUrl: Url, rootUrl?: Url) {
  if (!css) {
    return css
  }

  return css.replace(
    CSS_URL_RE,
    (match: string, quote: string, url: string) => {
      if (isBlockedResourceUrl(url)) {
        return 'url("' + EMPTY_RESOURCE_URL + '")'
      }

      if (!shouldResolveUrl(url)) {
        return match
      }

      var resolved = resolveLocalUrl(url, baseUrl, rootUrl)
      return 'url("' + resolved + '")'
    },
  )
}

function ensureDirectoryUrl(url: string) {
  if (!url || url.charAt(url.length - 1) === '/') {
    return url
  }

  return url + '/'
}

function isStylesheetLink(element: Element) {
  var rel = element.getAttribute('rel')
  var type = element.getAttribute('type')

  return (
    (rel && rel.toLowerCase().indexOf('stylesheet') > -1) ||
    (type && type.toLowerCase() === 'text/css')
  )
}

function removeElement(element: Element) {
  if (element.parentNode) {
    element.parentNode.removeChild(element)
  }
}

function eachElement(doc: Document, callback: (element: Element) => void) {
  var elements = doc.getElementsByTagName('*')

  for (var i = 0; i < elements.length; i++) {
    callback(elements[i]!)
  }
}

function getTagName(element: Element) {
  return (element.localName || element.tagName || '').toLowerCase()
}

export default Resources
