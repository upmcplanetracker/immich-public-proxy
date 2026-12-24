import { describe, expect, it } from 'vitest'
import { nextSelectStep, selectionNote } from '../src/client/selection-text'

const counts = (selected: number, selectedOnPage: number, onPage = 100, total = 230) => ({ total, onPage, selected, selectedOnPage })

describe('selection toolbar', () => {
  it('selects the page, then the whole share, then nothing', () => {
    expect(nextSelectStep(counts(1, 1))).toBe('page')
    expect(nextSelectStep(counts(100, 100))).toBe('all')
    expect(nextSelectStep(counts(230, 100))).toBe('none')
  })

  it('offers the new page after a page change', () => {
    expect(nextSelectStep(counts(100, 0))).toBe('page')
  })

  it('skips the page step when everything is on one page', () => {
    expect(nextSelectStep(counts(1, 1, 30, 30))).toBe('all')
    expect(nextSelectStep(counts(30, 30, 30, 30))).toBe('none')
  })

  it('says when more, or less, is selected than it looks', () => {
    expect(selectionNote(counts(3, 3))).toBe('')
    expect(selectionNote(counts(100, 100))).toBe('Only this page, not all 230')
    expect(selectionNote(counts(101, 1))).toBe('100 of 101 are on other pages')
    expect(selectionNote(counts(3, 2))).toBe('1 of 3 is on another page')
    expect(selectionNote(counts(1, 0))).toBe('It is on another page')
    expect(selectionNote(counts(100, 0))).toBe('All 100 are on other pages')
    expect(selectionNote(counts(230, 100))).toBe('All 230 selected, 130 on other pages')
    expect(selectionNote(counts(30, 30, 30, 30))).toBe('')
  })
})
