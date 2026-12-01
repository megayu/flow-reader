import assert from 'node:assert/strict'

import { test } from 'vitest'

import { createTocTitleSearch, getTocTitleHighlights } from '../../src/reader/tocTitleSearch.ts'
import { createTextSearchIndex, findPinyinTextSearchMatch } from '../../src/search/pinyinTextSearch.ts'
import { createTextSearchQuery, matchesTextSearch } from '../../src/search/textSearch.ts'

test('searches fixed Chinese heading numbers and highlights their original text', () => {
  const cases = [
    { title: '第 零零一 章', query: '001', highlight: '零零一' },
    { title: '第零零一章', query: '1', highlight: '一' },
    { title: '第零零一章', query: 'd00', highlight: '第零零' },
    { title: '第零零一章', query: 'd001z', highlight: '第零零一章' },
    { title: '第零零一章', query: 'd1z' },
    { title: '第三十四节', query: '34', highlight: '三十四' },
    { title: '第一百三十四节', query: '34', highlight: '三十四' },
    { title: '第二十九章', query: '29', highlight: '二十九' },
    { title: '第一百二十九章', query: '29', highlight: '二十九' },
    { title: '第二百九十一章', query: '29', highlight: '二百九' },
    { title: '第二千九百章', query: '29', highlight: '二千九' },
    { title: '第一百一十一章', query: '11', highlight: '一百一' },
    { title: '第一百零九章', query: '09', highlight: '零九' },
    { title: '第一千零一章', query: '00', highlight: '零' },
    { title: '第一万零十二章', query: '0012', highlight: '零十二' },
    { title: 'ﬀ中e\u0301', query: '中', highlight: '中' },
    { title: '第十二章', query: '1', highlight: '十' },
    { title: '第十二万章', query: '2', highlight: '二' },
    { title: '第一百三十四节', query: '34j', highlight: '三十四节' },
    { title: '第三十四节', query: 'd34j', highlight: '第三十四节' },
    { title: '第三十四卷 安排', query: '34', highlight: '三十四' },
    { title: '番外 三十四', query: '34', highlight: '三十四' },
    { title: '第034节', query: '34', highlight: '34' },
    { title: '汇编：第一卷', query: '1' },
    { title: '第一章 我是第十二节', query: '12' },
    { title: 'Chapter III', query: '3' },
    { title: '第三十四节 重逢', query: 'cf', highlight: '重逢' },
    { title: '第二章 等级2', query: '+2' },
    { title: '第二章 等级＋2', query: '+2', highlight: '＋2' },
    { title: '等级+ 2', query: '+2' },
    { title: '启程！', query: '!', highlight: '！' },
    { title: '重逢！', query: 'cf！', highlight: '重逢！' },
    { title: 'A-B', query: 'A+B' },
    { title: 'A-B', query: 'AB', highlight: 'A-B' },
    { title: 'C++ 🌱', query: '++', highlight: '++' },
    { title: 'C++ 🌱', query: '🌱', highlight: '🌱' },
  ]

  for (const { title, query, highlight } of cases) {
    const heading = createTocTitleSearch(title)
    const index = createTextSearchIndex(heading.values)
    assert.equal(matchesTextSearch(index, query), highlight !== undefined, `${title}: ${query}`)
    assert.deepEqual(
      getTocTitleHighlights(heading, createTextSearchQuery(query), findPinyinTextSearchMatch).map(({ start, end }) =>
        title.slice(start, end),
      ),
      highlight ? [highlight] : [],
      `${title}: ${query}`,
    )
  }
})
