import { assert, expect } from 'vitest'

import Book from '../src/book'
import Rendition from '../src/rendition'
import request from '../src/utils/request'

describe('Rendition layout compatibility', function () {
  it('keeps the resized viewport when a jump supersedes the resize target', async () => {
    const book = new Book('/fixtures/search/OPS/package.opf')
    const host = document.body.appendChild(document.createElement('div'))
    try {
      const { session } = await book.renderTo(host, { width: 600, height: 480, spread: 'none' })
      const resize = session.resize(720, 480)
      const jump = session.display()
      assert.isUndefined(await resize.finished)
      assert.equal((await jump.finished)?.layout.width, 720)
    } finally {
      book.destroy()
      host.remove()
    }
  })

  it('does not publish a position when asynchronous content preparation fails', async () => {
    const book = new Book('/fixtures/search/OPS/package.opf')
    const host = document.body.appendChild(document.createElement('div'))
    try {
      const rendition = await book.renderTo(host, { width: 600, height: 480 })
      rendition.hooks.content.register(async () => {
        throw new Error('Content preparation failed')
      })
      await expect(rendition.session.display().finished).rejects.toThrow('Content preparation failed')
      assert.isUndefined(rendition.location)
    } finally {
      book.destroy()
      host.remove()
    }
  })

  it('removes saved and search highlights independently at the same range', async () => {
    const book = new Book('/fixtures/search/OPS/package.opf')
    const host = document.body.appendChild(document.createElement('div'))
    try {
      await book.ready
      const { session, annotations } = await book.renderTo(host, { width: 600, height: 480 })
      await session.display().finished
      const cfi = book.section('chapter.xhtml')!.find('phrase')[0]!.cfi
      annotations.highlight(cfi, undefined, undefined, 'saved')
      annotations.highlight(cfi, { layer: 'search' }, undefined, 'search')
      annotations.remove(cfi, 'highlight')
      assert.isNull(host.querySelector('svg .saved'))
      assert.ok(host.querySelector('svg .search'))
      annotations.remove(cfi, 'highlight', 'search')
      assert.isNull(host.querySelector('svg .search'))
    } finally {
      book.destroy()
      host.remove()
    }
  })

  it('returns to the saved page inside one unspaced text node', async () => {
    const book = new Book('/fixtures/search/OPS/package.opf', {
      requestMethod: (url, type) => url.endsWith('/chapter.xhtml')
        ? Promise.resolve(new DOMParser().parseFromString(
            `<html xmlns="http://www.w3.org/1999/xhtml"><head/><body><p>${'一二三四'.repeat(2000)}</p></body></html>`,
            'application/xhtml+xml',
          ))
        : request(url, type),
    })
    const host = document.body.appendChild(document.createElement('div'))
    try {
      await book.ready
      const { session } = await book.renderTo(host, { width: 480, height: 360, spread: 'none' })
      await session.display().finished
      await session.next().finished
      const third = await session.next().finished
      assert.equal(third?.location.start.displayed.page, 3)
      await session.display().finished
      const restored = await session.display(third!.location.start.cfi).finished
      assert.equal(restored?.location.start.displayed.page, 3)
    } finally {
      book.destroy()
      host.remove()
    }
  })

  it('keeps the visible page when the next chapter fails to load', async () => {
    const book = new Book('/fixtures/alice/OPS/package.opf', {
      requestMethod: (url, type) => url.endsWith('/chapter_001.xhtml')
        ? Promise.reject(new Error('Chapter unavailable'))
        : request(url, type),
    })
    const host = document.body.appendChild(document.createElement('div'))
    try {
      await book.ready
      const { session } = await book.renderTo(host, { width: 720, height: 960, spread: 'none' })
      await session.display().finished
      const page = host.querySelector('iframe')
      assert.ok(page)
      await expect(session.next().finished).rejects.toThrow('Chapter unavailable')
      assert.equal(host.querySelector('iframe'), page)
    } finally {
      book.destroy()
      host.remove()
    }
  })

  it('treats package roll layout as pre-paginated', function () {
    const properties = Rendition.prototype.determineLayoutProperties.call(
      { settings: {} },
      { layout: 'roll' },
    )

    assert.equal(properties.layout, 'pre-paginated')
  })
})
