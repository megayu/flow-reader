import { expect, test } from 'vitest'

import { protectedRanges, remapEpubPositions } from '@/storage/epubSplit'

const splits = [
  { index: 1, id: 'ref', starts: [[], [2, 3]], hrefs: ['a1', 'a2'] },
  { index: 3, starts: [[], [1]], hrefs: ['b1', 'b2'] },
]

const note = { createdAt: 1, updatedAt: 2, color: 'red' as const, notes: 'retain', text: 'text' }

test('rebases progress and notes together without changing text offsets or percentage', () => {
  const before = { ...note, cfi: 'epubcfi(/6/2!/4/2/1:2)', spine: { index: 0, href: 'before' } }
  const state = {
    cfi: 'epubcfi(/6/4[ref]!/4/6/8[heading]/1:5)',
    percentage: 0.42,
    definitions: [],
    configuration: { showTocChapterCount: true },
    annotations: [
      before,
      { ...note, cfi: 'epubcfi(/6/4[ref]!/4/6,/10/1:3,/12/1:7)', spine: { index: 1, href: 'a' } },
      { ...note, cfi: 'epubcfi(/6/10[tail]!/4/2/1:8)', spine: { index: 4, href: 'tail' } },
    ],
  }
  expect(remapEpubPositions(state, splits)).toEqual({
    cfi: 'epubcfi(/6/6!/4/2/2[heading]/1:5)',
    annotations: [
      [before.cfi, before.spine],
      ['epubcfi(/6/6!/4/2,/4/1:3,/6/1:7)', { index: 2, href: 'a2' }],
      ['epubcfi(/6/14[tail]!/4/2/1:8)', { index: 6, href: 'tail' }],
    ],
  })
  expect(state.percentage).toBe(0.42)
})

test('protects a nested highlight and rejects a cut that still crosses it', () => {
  const annotations = [{ ...note, cfi: 'epubcfi(/6/4[ref]!/4/6,/6/1:3,/8/1:7)', spine: { index: 1, href: 'a' } }]
  expect(protectedRanges({ annotations })).toEqual({
    1: [
      [
        [2, 2],
        [2, 3],
      ],
    ],
  })
  expect(remapEpubPositions({ annotations, definitions: [] }, splits)).toBeNull()
})

test('protects the text container for both the reading position and a short highlight', () => {
  const annotations = [{ ...note, cfi: 'epubcfi(/6/4!/4,/1:7,/1:13)', spine: { index: 1, href: 'a' } }]
  expect(protectedRanges({ cfi: 'epubcfi(/6/6!/4/10/1:2)', annotations })).toEqual({
    1: [[[], []]],
    2: [[[4], [4]]],
  })
})
