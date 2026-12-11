import { originalImageResourceUrl } from '@flow/epub-engine'

export function normalizeImageSource(src: string) {
  src = originalImageResourceUrl(src)
  try {
    return decodeURI(src)
  } catch {
    return src
  }
}

export function imageSourcesMatch(imageUrl: string | undefined, gallerySource: string | undefined) {
  if (!imageUrl || !gallerySource) return false
  if (imageUrl === gallerySource) return true

  const image = normalizeImageSource(imageUrl)
  const source = normalizeImageSource(gallerySource)
  if (image === source) return true
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(source)) return false

  // The native index stores archive-relative paths without query strings or fragments.
  const path = image.split(/[?#]/, 1)[0]!
  return path === source || path.endsWith(`/${source}`)
}
