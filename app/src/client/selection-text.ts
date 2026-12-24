// The words in the selection toolbar, and what its select button does next. No
// DOM here, so it can be tested on its own.

export interface SelectionCounts {
  /** Items in the share, and on the page showing */
  total: number
  onPage: number
  /** Selected items in the share, and on the page showing */
  selected: number
  selectedOnPage: number
}

/** What the select button does: the page first, and only then the whole share. */
export type SelectStep = 'page' | 'all' | 'none'

export function nextSelectStep ({ total, onPage, selected, selectedOnPage }: SelectionCounts): SelectStep {
  if (selected === total) return 'none'
  return onPage < total && selectedOnPage < onPage ? 'page' : 'all'
}

export const SELECT_LABELS: Record<SelectStep, string> = { page: 'Select page', all: 'Select all', none: 'Deselect all' }

/** A line under the toolbar when what is selected isn't simply what is on screen; '' when it is. */
export function selectionNote (counts: SelectionCounts): string {
  const { total, onPage, selected, selectedOnPage } = counts
  const elsewhere = selected - selectedOnPage
  // Short, to stay on one line on a phone: a second line would cover the first photos
  if (selected === total && elsewhere > 0) return `All ${total} selected, ${elsewhere} on other pages`
  if (elsewhere === 1) return selected === 1 ? 'It is on another page' : `1 of ${selected} is on another page`
  if (elsewhere > 0) return `${elsewhere === selected ? 'All' : elsewhere + ' of'} ${selected} are on other pages`
  if (onPage < total && selectedOnPage === onPage) return `Only this page, not all ${total}`
  return ''
}
