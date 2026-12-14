import { debounce } from '@github/mini-throttle/decorators'
import { ref } from 'valtio'

import { type BookSearchResult, searchBookText } from '../../storage'

import type { BookTab, ISection } from './model'

export class BookSearchController {
  private requestVersion = 0
  private pending?: AbortController

  cancel() {
    this.nextRequestVersion()
  }

  reset(tab: BookTab) {
    this.cancel()
    tab.keyword = ''
    tab.searchFailed = false
    tab.results = undefined
    tab.activeResultID = undefined
  }

  setKeyword(tab: BookTab, keyword: string) {
    tab.searchFailed = false
    tab.results = undefined
    tab.activeResultID = undefined
    const requestVersion = this.nextRequestVersion()
    this.onKeywordChange(tab, keyword, requestVersion)
  }

  async searchImmediately(tab: BookTab, keyword: string) {
    tab.searchFailed = false
    if (tab.keyword !== keyword) {
      tab.keyword = keyword
      tab.activeResultID = undefined
    }
    tab.results = undefined
    const requestVersion = this.nextRequestVersion()
    await this.updateResults(tab, keyword, requestVersion)
  }

  // only use throttle/debounce for side effects
  @debounce(500)
  private async onKeywordChange(tab: BookTab, keyword: string, requestVersion: number) {
    if (this.requestVersion !== requestVersion) return
    tab.keyword = keyword
    await this.updateResults(tab, keyword, requestVersion)
  }

  private nextRequestVersion() {
    this.pending?.abort()
    this.pending = undefined
    return ++this.requestVersion
  }

  private isCurrent(tab: BookTab, keyword: string, requestVersion: number) {
    return tab.keyword === keyword && this.requestVersion === requestVersion
  }

  private async updateResults(tab: BookTab, keyword: string, requestVersion: number) {
    const controller = new AbortController()
    this.pending = controller
    try {
      const results = await searchBook(tab, keyword, controller.signal)
      if (this.isCurrent(tab, keyword, requestVersion)) {
        if (results) {
          for (const group of results) ref(group.offsets)
        }
        tab.results = results
      }
    } catch {
      if (this.isCurrent(tab, keyword, requestVersion)) {
        tab.searchFailed = true
      }
    } finally {
      if (this.pending === controller) this.pending = undefined
    }
  }
}

export function searchInSection(section: ISection, keyword: string) {
  const query = keyword.trim()
  if (!query || !section.document?.body) return []
  return section.find(query, { includeExcerpt: false })
}

export async function searchBook(tab: BookTab, keyword = tab.keyword, signal?: AbortSignal) {
  if (!keyword.trim()) return undefined

  return searchBookText(tab.book.id, keyword, undefined, signal)
}

export async function displaySearchResult(
  tab: BookTab,
  { sectionIndex, id: href }: BookSearchResult,
  occurrence: number,
  keyword: string,
) {
  const results = tab.results
  const section =
    tab.sections?.find((item) => item.index === sectionIndex) ?? tab.sections?.find((item) => item.href === href)

  if (!section) {
    if (href) tab.display(href)
    return
  }

  try {
    await tab.ensureSectionInfo(section)
    if (results !== tab.results || tab.keyword !== keyword) return
    const cfi = section.findOccurrence(keyword, occurrence)
    if (cfi) {
      await tab.displayTarget(section, cfi, { returnable: true })
      return
    }
  } catch (error) {
    console.error(error)
  }

  if (results === tab.results && tab.keyword === keyword) await tab.displaySectionStart(section, true)
}
