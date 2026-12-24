// Splits the gallery grid into pages: which items the current page shows, the
// page-size choice, and the bar below the grid. Only the grid is paged; the
// lightbox and the selection cover the whole share.

import { updateSelectionUI } from './selection.js'
import { state } from './state.js'
import { computeLayoutAndRender } from './virtualisation.js'

/** The choices offered, besides "All". A gallery that fits the smallest has no bar. */
export const PAGE_SIZES = [25, 50, 100, 200]

const PAGE_SIZE_STORAGE_KEY = 'ipp-page-size'
const PAGE_PARAM = 'page'

/** Pages needed for `total` items; a `size` of 0 puts them all on one. */
export function pageCount (total: number, size: number): number {
  return size > 0 ? Math.max(1, Math.ceil(total / size)) : 1
}

/** The items on `page` (0-based), as `[start, end)`. A page past either end counts as the nearest one. */
export function pageRange (page: number, total: number, size: number): { page: number, start: number, end: number } {
  if (size <= 0) return { page: 0, start: 0, end: total }
  const nearest = Math.min(Math.max(0, Math.floor(page) || 0), pageCount(total, size) - 1)
  return { page: nearest, start: nearest * size, end: Math.min(total, (nearest + 1) * size) }
}

/** The page that holds the item at `index`. */
export function pageOf (index: number, size: number): number {
  return size > 0 ? Math.floor(index / size) : 0
}

function storedPageSize (): number | undefined {
  try {
    const stored = localStorage.getItem(PAGE_SIZE_STORAGE_KEY)
    const size = Number(stored)
    return stored !== null && (size === 0 || PAGE_SIZES.includes(size)) ? size : undefined
  } catch (e) {
    return undefined
  }
}

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null

/** Show the bar as it stands for the current page. */
function updateBar () {
  const bar = element('pager')
  if (!bar) return
  const total = state.items.length
  const pages = pageCount(total, state.pageSize)
  bar.hidden = total <= PAGE_SIZES[0]
  const nav = element('pager-nav')
  if (nav) nav.hidden = pages === 1
  const status = element('pager-status')
  if (status) status.textContent = 'Page ' + (state.page + 1) + ' of ' + pages
  for (const [id, disabled] of [
    ['pager-first', state.page === 0], ['pager-prev', state.page === 0],
    ['pager-next', state.page === pages - 1], ['pager-last', state.page === pages - 1]
  ] as const) {
    const button = element<HTMLButtonElement>(id)
    if (button) button.disabled = disabled
  }
  const select = element<HTMLSelectElement>('pager-size')
  if (select) select.value = String(state.pageSize)
}

/** Keep the page number in the URL, so a reload stays on the page. */
function writePageToUrl () {
  const url = new URL(window.location.href)
  if (state.page > 0) url.searchParams.set(PAGE_PARAM, String(state.page + 1))
  else url.searchParams.delete(PAGE_PARAM)
  if (url.href !== window.location.href) history.replaceState(history.state, '', url.href)
}

/** Lay out `page` in place of the current one. */
export function showPage (page: number) {
  const range = pageRange(page, state.items.length, state.pageSize)
  state.page = range.page
  state.pageStart = range.start
  state.pageEnd = range.end
  writePageToUrl()
  // Forces a new layout, though the width is the same
  state.lastContainerW = 0
  computeLayoutAndRender()
  updateBar()
  updateSelectionUI()
}

/** Show the page holding the item at `index`, if another one is showing. */
export function showPageOf (index: number) {
  if (index < state.pageStart || index >= state.pageEnd) showPage(pageOf(index, state.pageSize))
}

function goTo (page: number) {
  showPage(page)
  // The bar is at the bottom, and a new page reads from the top
  state.container?.scrollIntoView({ block: 'start', behavior: 'instant' })
}

/**
 * Set up paging from the owner's default (`ipp.gallery.pageSize`), the size
 * this visitor last chose, and the page in the URL.
 */
export function setupPages (defaultSize: number) {
  state.pageSize = storedPageSize() ?? defaultSize
  const page = Number(new URLSearchParams(window.location.search).get(PAGE_PARAM)) - 1
  const range = pageRange(page, state.items.length, state.pageSize)
  state.page = range.page
  state.pageStart = range.start
  state.pageEnd = range.end

  element('pager-first')?.addEventListener('click', () => goTo(0))
  element('pager-prev')?.addEventListener('click', () => goTo(state.page - 1))
  element('pager-next')?.addEventListener('click', () => goTo(state.page + 1))
  element('pager-last')?.addEventListener('click', () => goTo(pageCount(state.items.length, state.pageSize) - 1))
  element<HTMLSelectElement>('pager-size')?.addEventListener('change', e => {
    const first = state.pageStart
    state.pageSize = Number((e.target as HTMLSelectElement).value)
    try {
      localStorage.setItem(PAGE_SIZE_STORAGE_KEY, String(state.pageSize))
    } catch (err) {
      // Private window: the choice lasts for this visit
    }
    // Stay with the photos on screen
    goTo(pageOf(first, state.pageSize))
  })
  // Closing the lightbox goes back to an entry from before it changed the page
  window.addEventListener('popstate', writePageToUrl)
  updateBar()
}
