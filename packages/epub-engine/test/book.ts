import { packageSource } from './support/package-source'
import { assert, vi } from 'vitest'

import Book from '../src/book'
import ePub from '../src/epub'

describe('Book', function () {
  it('releases cold chapters in the background without unloading the displayed page', async () => {
    const book = new Book('/fixtures/alice/OPS/package.opf')
    const host = document.body.appendChild(document.createElement('div'))
    try {
      await book.opened
      const { session } = await book.renderTo(host, { width: 720, height: 960, spread: 'none' })
      await session.display().finished
      const current = book.section()!
      const original = current.document
      assert.ok(original)
      const later = Array.from({ length: 5 }, (_, i) => book.section(`chapter_00${i + 1}.xhtml`)!)
      for (const section of later) await section.ensureDocument()
      vi.useFakeTimers()
      book.updateResourceActivity(false, Date.now())
      vi.advanceTimersByTime(30_000)
      book.updateResourceActivity(true, Date.now())
      book.updateResourceActivity(false, Date.now())
      vi.advanceTimersByTime(31_000)
      assert.ok(later[0]!.document, 'the second background interval has not expired')
      vi.advanceTimersByTime(30_000)
      assert.equal(current.document, original)
      assert.isUndefined(later[0]!.document)
      assert.ok(later[4]!.document)
    } finally {
      vi.useRealTimers()
      book.destroy()
      host.remove()
    }
  })

  describe('Unpacked EPUB', function () {
    var book = ePub('/fixtures/alice/OPS/package.opf')
    it('opens through the ePub factory', async function () {
      await book.opened
      assert.instanceOf(book, Book, 'the ePub factory returns a Book')
      assert.equal(book.isOpen, true, 'book is opened')
      assert.equal(
        book.url.toString(),
        new URL('/fixtures/alice/OPS/package.opf', location.origin).toString(),
        'book url is passed to new Book',
      )
    })
    it('should filter non-readable navigation entries', async function () {
      await book.opened
      await book.ready

      assert.equal(book.navigation.get('cover.xhtml'), undefined, 'linear=no cover is not exposed in navigation')
      assert.equal(book.navigation.get('toc.xhtml'), undefined, 'linear=no toc is not exposed in navigation')
    })
    it('should skip non-readable spine entries', async function () {
      await book.opened

      const first = book.spine.get()
      const cover = book.spine.spineItems[0]
      const toc = book.spine.spineItems[1]

      assert.equal(first!.href, 'titlepage.xhtml')
      assert.equal(book.spine.get('cover.xhtml'), null)
      assert.equal(book.spine.get('toc.xhtml'), null)
      assert.equal(cover!.next()!.href, 'titlepage.xhtml')
      assert.equal(toc!.next()!.href, 'titlepage.xhtml')
      assert.equal(first!.prev(), undefined)
    })
  })

  describe('Navigation paths', function () {
    var book = new Book('/fixtures/nav-relative/OPS/package.opf')

    it('resolves navigation above the package directory to readable chapters', async function () {
      const source = packageSource()
      source.file('OPS/package.opf', `
        <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
          <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Navigation Paths</dc:title></metadata>
          <manifest>
            <item id="nav" href="../nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
            <item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/>
          </manifest>
          <spine><itemref idref="chapter"/></spine>
        </package>`)
      source.file('nav.xhtml', `
        <html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
          <head><title>Contents</title></head>
          <body><nav epub:type="toc"><ol><li><a href="OPS/chapter.xhtml#start">Chapter</a></li></ol></nav></body>
        </html>`)
      source.file('OPS/chapter.xhtml', `
        <html xmlns="http://www.w3.org/1999/xhtml">
          <head><title>Chapter</title></head><body><p id="start">Chapter body</p></body>
        </html>`)

      const book = source.open('OPS/package.opf')
      try {
        await book.opened
        await book.ready
        assert.equal(book.navigation.toc.length, 1)
        const item = book.navigation.toc[0]!
        assert.equal(item.href, 'chapter.xhtml#start')
        const section = book.section(item.href)
        assert.ok(section)
        assert.include(await section.render(book.load.bind(book)), 'id="start"')
      } finally {
        book.destroy()
      }
    })

    it('keeps nav links relative to the nav document directory', async function () {
      await book.opened
      await book.ready

      assert.equal(book.navigation.toc.length, 1)
      assert.equal(book.navigation.toc[0]!.label, 'Relative Chapter')
      assert.equal(book.navigation.toc[0]!.href, 'Text/chapter.xhtml')
    })

    it('decodes package and NCX hrefs before resolving sections', async function () {
      const source = packageSource()
      const sectionHref = 'Text%2Fchapter%20one.xhtml'
      const decodedSectionHref = decodeURIComponent(sectionHref)

      source.file(
        'OEBPS/content.opf',
        `<?xml version="1.0" encoding="UTF-8"?>
        <package xmlns="http://www.idpf.org/2007/opf" version="2.0">
          <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
            <dc:title>Encoded NCX</dc:title>
            <dc:identifier id="id">encoded-ncx</dc:identifier>
            <dc:language>en</dc:language>
          </metadata>
          <manifest>
            <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
            <item id="chapter" href="${sectionHref}" media-type="application/xhtml+xml"/>
          </manifest>
          <spine toc="ncx"><itemref idref="chapter"/></spine>
        </package>`,
      )
      source.file(
        'OEBPS/toc.ncx',
        `<?xml version="1.0" encoding="UTF-8"?>
        <ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
          <head><meta name="dtb:uid" content="encoded-ncx"/></head>
          <docTitle><text>Encoded NCX</text></docTitle>
          <navMap>
            <navPoint id="chapter" playOrder="1">
              <navLabel><text>Decoded Chapter</text></navLabel>
              <content src="${sectionHref}"/>
            </navPoint>
          </navMap>
        </ncx>`,
      )
      source.file(
        `OEBPS/${decodedSectionHref}`,
        `<?xml version="1.0" encoding="utf-8"?>
        <html xmlns="http://www.w3.org/1999/xhtml">
          <head><title>Decoded Chapter</title></head>
          <body><p>Body</p></body>
        </html>`,
      )

      const book = source.open()

      try {
        await book.opened
        await book.ready

        assert.equal(book.navigation.toc.length, 1)
        assert.equal(book.navigation.toc[0]!.label, 'Decoded Chapter')
        assert.equal(book.navigation.toc[0]!.href, decodedSectionHref)
        assert.equal(book.spine.spineItems[0]!.href, decodedSectionHref)

        const output = await book.spine.spineItems[0]!.render(book.load.bind(book))
        assert.ok(output.includes('Body'))
      } finally {
        book.destroy()
      }
    })
  })

  describe('Spine document media types', function () {
    it('uses direct supported fallbacks for spine documents and images', async function () {
      const source = packageSource()

      source.file(
        'OEBPS/content.opf',
        `<?xml version="1.0" encoding="UTF-8"?>
        <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
          <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
            <dc:title>Direct Fallbacks</dc:title>
            <dc:identifier id="id">direct-fallbacks</dc:identifier>
            <dc:language>en</dc:language>
          </metadata>
          <manifest>
            <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
            <item id="data" href="chapter.json" media-type="application/json" fallback="chapter"/>
            <item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/>
            <item id="art" href="art.psd" media-type="image/psd" fallback="art-png"/>
            <item id="art-png" href="art.png" media-type="image/png"/>
          </manifest>
          <spine><itemref idref="data"/></spine>
        </package>`,
      )
      source.file(
        'OEBPS/nav.xhtml',
        `<?xml version="1.0" encoding="utf-8"?>
        <html xmlns="http://www.w3.org/1999/xhtml">
          <head><title>Navigation</title></head>
          <body>
            <nav epub:type="toc" xmlns:epub="http://www.idpf.org/2007/ops">
              <ol><li><a href="chapter.json">Chapter</a></li></ol>
            </nav>
          </body>
        </html>`,
      )
      source.file('OEBPS/chapter.json', '{}')
      source.file(
        'OEBPS/chapter.xhtml',
        `<?xml version="1.0" encoding="utf-8"?>
        <html xmlns="http://www.w3.org/1999/xhtml">
          <head><title>Chapter</title></head>
          <body><img src="art.psd" alt="fallback image"/></body>
        </html>`,
      )
      source.file('OEBPS/art.psd', 'unsupported')

      const book = source.open()

      try {
        await book.opened
        await book.ready

        const section = book.spine.get('chapter.json')
        assert.equal(section!.href, 'chapter.xhtml')
        assert.equal(book.navigation.toc[0]!.href, 'chapter.json')

        const output = await section!.render(book.load.bind(book))
        assert.notInclude(output, 'art.psd')
        assert.include(output, `src="https://epub.localhost/book/OEBPS/art.png"`)
      } finally {
        book.destroy()
      }
    })

    it('parses .html spine documents declared as XHTML with XHTML semantics', async function () {
      const source = packageSource()

      source.file(
        'OEBPS/content.opf',
        `<?xml version="1.0" encoding="UTF-8"?>
        <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
          <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
            <dc:title>XHTML HTML Extension</dc:title>
            <dc:identifier id="id">xhtml-html-extension</dc:identifier>
            <dc:language>en</dc:language>
          </metadata>
          <manifest>
            <item id="chapter" href="chapter.html" media-type="application/xhtml+xml"/>
          </manifest>
          <spine><itemref idref="chapter"/></spine>
        </package>`,
      )
      source.file(
        'OEBPS/chapter.html',
        `<?xml version="1.0" encoding="utf-8"?>
        <html xmlns="http://www.w3.org/1999/xhtml">
          <head><title>Chapter</title></head>
          <body>
            <p>Lead<a data-type="indexterm"/> database text</p>
          </body>
        </html>`,
      )

      const book = source.open()

      try {
        await book.opened
        const section = book.spine.spineItems[0]
        await section!.load(book.load.bind(book))

        const paragraph = section!.document!.querySelector('p')
        const indexMarker = section!.document!.querySelector('a[data-type="indexterm"]')

        assert.equal(section!.document!.contentType, 'application/xhtml+xml')
        assert.equal(indexMarker!.textContent, '')
        assert.equal(paragraph!.textContent.trim(), 'Lead database text')
      } finally {
        book.destroy()
      }
    })
  })

  describe('Fixed layout metadata', function () {
    it('uses original-resolution as a fallback viewport for fixed layout books', async function () {
      const source = packageSource()

      source.file(
        'OEBPS/content.opf',
        `<?xml version="1.0" encoding="UTF-8"?>
        <package xmlns="http://www.idpf.org/2007/opf" version="3.0" prefix="rendition: http://www.idpf.org/vocab/rendition/#">
          <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
            <dc:title>Fixed Layout</dc:title>
            <dc:identifier id="id">fixed-layout</dc:identifier>
            <dc:language>en</dc:language>
            <meta name="original-resolution" content="1200x1920"/>
            <meta property="rendition:layout">pre-paginated</meta>
          </metadata>
          <manifest>
            <item id="page" href="Text/page.xhtml" media-type="application/xhtml+xml"/>
          </manifest>
          <spine><itemref idref="page"/></spine>
        </package>`,
      )
      source.file(
        'OEBPS/Text/page.xhtml',
        `<?xml version="1.0" encoding="utf-8"?>
        <html xmlns="http://www.w3.org/1999/xhtml">
          <head><title>Page</title></head>
          <body><img src="../Images/page.jpeg" width="1200" height="1920"/></body>
        </html>`,
      )

      const book = source.open()

      try {
        await book.opened
        assert.equal(book.package.metadata.layout, 'pre-paginated')
        assert.equal(book.package.metadata.viewport, 'width=1200,height=1920')
      } finally {
        book.destroy()
      }
    })
  })
})
