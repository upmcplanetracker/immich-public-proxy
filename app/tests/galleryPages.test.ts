import { afterEach, describe, expect, it, vi } from 'vitest'
import { state } from '../src/client/state'
import { computeLayout } from '../src/client/layout'
import type { GalleryItem } from '../src/shared/types'

// The grid's tile code imports browser-only URLs; paging needs only its layout
vi.mock('../src/client/virtualisation', () => ({ computeLayoutAndRender: () => {} }))
const { pageCount, pageOf, pageRange } = await import('../src/client/pages')

const item = (n: number, date?: string): GalleryItem =>
  ({ id: String(n), type: 'IMAGE', previewUrl: '', thumbnailUrl: '', downloadFilename: '', width: 1000, height: 800, localDateTime: date })

afterEach(() => { Object.assign(state, { items: [], groupByDate: false, pageStart: 0, pageEnd: Infinity }) })

describe('gallery pages', () => {
  it('counts pages, with 0 as everything on one', () => {
    expect([pageCount(0, 25), pageCount(25, 25), pageCount(26, 25), pageCount(1000, 0)]).toEqual([1, 1, 2, 1])
  })

  it('gives the last page what is left', () => {
    expect(pageRange(1, 30, 25)).toEqual({ page: 1, start: 25, end: 30 })
  })

  it('takes a page number out of range, or not a number, as the nearest page', () => {
    expect(pageRange(99, 30, 25).page).toBe(1)
    expect(pageRange(-1, 30, 25).page).toBe(0)
    expect(pageRange(NaN, 30, 25).page).toBe(0)
    expect(pageRange(5, 30, 0)).toEqual({ page: 0, start: 0, end: 30 })
  })

  it('finds the page of an item', () => {
    expect([pageOf(24, 25), pageOf(25, 25), pageOf(500, 0)]).toEqual([0, 1, 0])
  })

  it('lays out only the current page', () => {
    state.items = Array.from({ length: 30 }, (_, i) => item(i))
    state.pageStart = 25
    state.pageEnd = 50
    const { layout } = computeLayout(1200)
    expect(layout.filter(Boolean).map(l => l.index)).toEqual([25, 26, 27, 28, 29])
    expect(layout[25].top).toBe(0)
  })

  it('heads a page with its own dates, and keeps "Undated" when other pages have dates', () => {
    state.items = [item(0, '2024-12-01T00:00:00Z'), item(1, '2024-11-01T00:00:00Z'), item(2)]
    state.groupByDate = 'month'
    state.pageStart = 1
    state.pageEnd = 2
    expect(computeLayout(1200).headers).toHaveLength(1)
    state.pageStart = 2
    state.pageEnd = 3
    expect(computeLayout(1200).headers.map(h => h.label)).toEqual(['Undated'])
  })
})
