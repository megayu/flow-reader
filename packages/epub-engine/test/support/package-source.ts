import Book from '../../src/book'
import { parse } from '../../src/utils/core'

/** Serve synthetic package files at the same boundary as the native EPUB protocol. */
export function packageSource() {
  const files = new Map<string, string>()
  const root = 'https://epub.localhost/book/'
  return {
    file(path: string, text: string) {
      files.set(path, text)
    },
    open(path = 'OEBPS/content.opf') {
      return new Book(root + path, {
        containerRootUrl: root,
        async requestMethod(url, type) {
          const text = files.get(decodeURIComponent(url.slice(root.length)))
          if (text === undefined) throw new Error('Unknown package file ' + url)
          if (type === 'text') return text
          if (type === 'html' || (!type && url.endsWith('.html'))) return parse(text, 'text/html')
          return parse(text, type === 'xhtml' ? 'application/xhtml+xml' : 'text/xml')
        },
      })
    },
  }
}
