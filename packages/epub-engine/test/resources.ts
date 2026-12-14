import { packageSource } from './support/package-source'
import type Section from '../src/section'
import { double } from './support/double'
import { assert } from 'vitest'

import Resources from '../src/resources'

describe('Resources', function () {
  it('allows another chapter to recover a temporarily unavailable stylesheet', async () => {
    let available = false
    const resources = new Resources({}, {
      request: async () => {
        if (!available) throw new Error('Unavailable')
        return 'p { color: red }'
      },
    })
    const url = 'https://epub.localhost/book/style.css'
    try {
      await resources.createResolvedCssUrlFromAbsolute(url)
      available = true
      const recovered = await resources.createResolvedCssUrlFromAbsolute(url)
      assert.equal(await (await fetch(recovered)).text(), 'p { color: red }')
    } finally {
      resources.destroy()
    }
  })

  it('keeps local section resources inside the EPUB container root', async function () {
    const resources = new Resources(
      {},
      {
        rootUrl: 'https://reader.test/book/OPS/',
        containerRootUrl: 'https://reader.test/book/',
      },
    )
    const doc = new DOMParser().parseFromString(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <img id="root" src="/media/root.jpg"/>
        <img id="clamped" src="../../../../media/clamped.jpg"/>
        <img id="relative" src="../images/relative.jpg"/>
      </body></html>`,
      'application/xhtml+xml',
    )

    await resources.resolveSectionResourceUrls(
      doc,
      double<Section>({
        href: 'Text/chapter.xhtml',
        url: 'https://reader.test/book/OPS/Text/chapter.xhtml',
      }),
    )

    assert.equal(
      doc.getElementById('root')!.getAttribute('src'),
      'https://reader.test/book/media/root.jpg',
    )
    assert.equal(
      doc.getElementById('clamped')!.getAttribute('src'),
      'https://reader.test/book/media/clamped.jpg',
    )
    assert.equal(
      doc.getElementById('relative')!.getAttribute('src'),
      'https://reader.test/book/OPS/images/relative.jpg',
    )
  })

  it('resolves a decoded stylesheet path with reserved characters', async function () {
    const sectionHref =
      'Text/%2A%2A%2A%2A%2A%3A%3A%2A%2A%3A%2A%3A%2A%2A%2A%3A%3A%3A%3A%2A%2A%2A%3A%2A%2A%3A%2A%3A%2A%2A%3A%3A%2A%3A%3A%2A%2A%2A%3A%2A%3A%3A%2A%2A%2A%3A%2A%2A%2A%2A%2A%2A%3A%2A%3A%3A%2A%2A%3A%3A%3A%2A%3A.xhtml'
    const styleHref =
      'Styles/%2A%2A%2A%3A%2A%2A%3A%3A%2A%2A%2A%3A%3A%2A%2A%3A%3A%3A%2A%2A%2A%3A%3A%2A%2A%3A%2A%2A%3A%2A%2A%3A%2A%2A%3A%2A%3A%2A%2A%3A%2A%3A%3A%2A%3A%2A%2A%2A%3A%2A%2A%2A%2A%3A%2A%2A%2A%3A%2A%3A%2A%2A%3A%3A.css'
    const decodedStyleHref = decodeURIComponent(styleHref)
    const resources = new Resources({}, {
      rootUrl: 'https://epub.localhost/book/OEBPS/',
      request: async (url) => {
        assert.equal(decodeURIComponent(url), 'https://epub.localhost/book/OEBPS/' + decodedStyleHref)
        return 'p { color: red }'
      },
    })
    const doc = new DOMParser().parseFromString(
      `<html xmlns="http://www.w3.org/1999/xhtml"><head><link rel="stylesheet" href="../${decodedStyleHref}"/></head></html>`,
      'application/xhtml+xml',
    )
    try {
      await resources.resolveSectionResourceUrls(doc, double<Section>({
        href: sectionHref, url: 'https://epub.localhost/book/OEBPS/' + sectionHref,
      }))
      const style = await fetch(doc.querySelector('link')!.getAttribute('href')!)
      assert.equal(await style.text(), 'p { color: red }')
    } finally {
      resources.destroy()
    }
  })

  it('replaces decoded stylesheet links while rendering package sections', async function () {
    const source = packageSource()
    const sectionHref = 'Text/%2A%3Achapter%3Aone.xhtml'
    const styleHref = 'Styles/%2A%3Astyle%3Aone.css'
    const decodedSectionHref = decodeURIComponent(sectionHref)
    const decodedStyleHref = decodeURIComponent(styleHref)

    source.file(
      'OEBPS/content.opf',
      `<?xml version="1.0" encoding="UTF-8"?>
      <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
        <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
          <dc:title>Encoded Resources</dc:title>
          <dc:identifier id="id">encoded-resources</dc:identifier>
          <dc:language>en</dc:language>
        </metadata>
        <manifest>
          <item id="chapter" href="${sectionHref}" media-type="application/xhtml+xml"/>
          <item id="style" href="${styleHref}" media-type="text/css"/>
        </manifest>
        <spine><itemref idref="chapter"/></spine>
      </package>`,
    )
    source.file(
      `OEBPS/${decodedSectionHref}`,
      `<?xml version="1.0" encoding="utf-8"?>
      <html xmlns="http://www.w3.org/1999/xhtml">
        <head>
          <link href="../${decodedStyleHref}" rel="stylesheet" type="text/css"/>
        </head>
        <body><p>Body</p></body>
      </html>`,
    )
    source.file(`OEBPS/${decodedStyleHref}`, 'body { color: rgb(1, 2, 3); }')

    const book = source.open()

    try {
      await book.opened

      const output = await book
        .section(sectionHref)!
        .render(book.load.bind(book))

      assert.equal(
        output.includes(`../${decodedStyleHref}`),
        false,
        'decoded stylesheet href must not remain in rendered output',
      )
      assert.include(output, `href="blob:${location.origin}/`)
    } finally {
      book.destroy()
    }
  })
})
