// Selection mode (long-press to enter, checkmarks on tiles, toolbar at the
// bottom). Selected IDs are POSTed to /share/:key/download for a server-side
// zip, or downloaded directly: a single selection, or "separate files".

import type { GalleryItem } from '../shared/types.js'
import { CONFIRM_FILES, SAVE_INTERVAL_MS, saveFiles } from './save-files.js'
import { archiveFormat, setupArchiveFormat } from './archive-format.js'
import { browserShareHooks, canShareFiles, ShareRun, tooLargeText } from './share-files.js'
import { nextSelectStep, SELECT_LABELS, selectionNote } from './selection-text.js'
import type { SelectionCounts } from './selection-text.js'
import { state } from './state.js'
import { stillUnlocked } from './unlock.js'

/**
 * Activate selection mode. Tiles show their checkmark control, the bottom
 * toolbar reveals itself, and tap on a tile toggles selection instead of
 * opening the lightbox. No-op if already active.
 */
export function enterSelectMode () {
  if (state.selectMode) return
  state.selectMode = true
  if (state.container) state.container.classList.add('select-mode')
  if (state.toolbarEl) state.toolbarEl.hidden = false
}

/**
 * Leave selection mode and clear the selection. Removes the visual marker
 * from every tile currently in the DOM, and stops a running "separate files"
 * download from starting more files. No-op if not in select mode.
 */
export function exitSelectMode () {
  if (!state.selectMode) return
  state.selectMode = false
  // Clear DOM markers on the tiles currently in the DOM
  for (const a of state.renderedTiles.values()) a.classList.remove('selected')
  state.selected.clear()
  state.savingFiles = null
  cancelShare()
  if (state.container) state.container.classList.remove('select-mode')
  if (state.toolbarEl) state.toolbarEl.hidden = true
  updateSelectionUI()
}

/**
 * Add or remove an item from the selection set. Updates the matching tile's
 * visual marker if that tile is currently rendered, and exits selection
 * mode automatically when the last item is deselected.
 */
export function toggleSelection (id: string) {
  cancelShare()
  if (state.selected.has(id)) state.selected.delete(id)
  else state.selected.add(id)
  const idx = state.items.findIndex(it => it.id === id)
  const tile = idx >= 0 ? state.renderedTiles.get(idx) : null
  if (tile) tile.classList.toggle('selected', state.selected.has(id))
  // Auto-exit if user deselected the last item
  if (state.selected.size === 0 && state.selectMode) exitSelectMode()
  else updateSelectionUI()
}

/** The toolbar's text: what is running, else how much is selected. */
function selectionStatus (): string {
  if (state.savingFiles) return 'Saving ' + state.savingFiles.started + '/' + state.savingFiles.total
  if (state.shareRun?.phase === 'loading') {
    const { loaded, items, percent } = state.shareRun
    return 'Loading ' + loaded + '/' + items.length + (percent ? ' (' + percent + '%)' : '')
  }
  if (state.shareRun?.phase === 'ready') return 'Tap Share'
  return state.selected.size + ' selected'
}

function selectionCounts (): SelectionCounts {
  const page = state.items.slice(state.pageStart, state.pageEnd)
  return {
    total: state.items.length,
    onPage: page.length,
    selected: state.selected.size,
    selectedOnPage: page.filter(item => state.selected.has(item.id)).length
  }
}

/** Bring the toolbar in line with the selection; also needed when the page changes. */
export function updateSelectionUI () {
  if (!state.toolbarEl) return
  const counts = selectionCounts()
  if (state.countEl) {
    state.countEl.textContent = selectionStatus()
  }
  const sharing = state.shareRun?.phase
  for (const btn of [state.downloadBtn, state.downloadFilesBtn]) {
    if (btn) btn.disabled = state.selected.size === 0 || !!state.savingFiles || sharing === 'loading' || sharing === 'sharing'
  }
  if (state.shareBtn) {
    state.shareBtn.disabled = state.selected.size === 0 || !!state.savingFiles || sharing === 'loading' || sharing === 'sharing'
    state.shareBtn.classList.toggle('ready', sharing === 'ready')
  }
  if (state.selectAllBtn) {
    state.selectAllBtn.textContent = SELECT_LABELS[nextSelectStep(counts)]
  }
  const note = document.getElementById('select-note')
  const noteText = document.getElementById('select-note-text')
  if (note && noteText) {
    noteText.textContent = state.selectMode ? selectionNote(counts) : ''
    note.hidden = !noteText.textContent
  }
  // Once everything is selected, the select button does this
  const none = document.getElementById('select-none')
  if (none) none.hidden = nextSelectStep(counts) === 'none'
}

/** Deselect everything, on every page, but stay in select mode. Also stops a running download. */
function deselectAll () {
  cancelShare()
  state.savingFiles = null
  for (const a of state.renderedTiles.values()) a.classList.remove('selected')
  state.selected.clear()
  updateSelectionUI()
}

/** The select button: the page showing, then the whole share, then nothing. */
function selectMoreOrNone () {
  cancelShare()
  const step = nextSelectStep(selectionCounts())
  if (step === 'none') {
    deselectAll()
  } else {
    if (!state.selectMode) enterSelectMode()
    const items = step === 'page' ? state.items.slice(state.pageStart, state.pageEnd) : state.items
    for (const item of items) state.selected.add(item.id)
    for (const a of state.renderedTiles.values()) a.classList.add('selected')
    updateSelectionUI()
  }
}

/** Start the browser's own download of one item, through a temporary link. */
function saveItem (item: GalleryItem) {
  if (!item.downloadUrl) return
  const a = document.createElement('a')
  a.href = item.downloadUrl
  a.download = item.downloadFilename || ''
  document.body.appendChild(a)
  a.click()
  a.remove()
}

/**
 * Download each selected item as its own file, in gallery order. The toolbar
 * shows progress; deselecting all or leaving selection
 * mode stops the rest.
 */
async function downloadSelectedFiles () {
  const items = state.items.filter(it => state.selected.has(it.id))
  if (items.length === 0 || state.savingFiles) return
  if (items.length > CONFIRM_FILES && !window.confirm('Download ' + items.length + ' separate files?' +
    (state.downloadBtn ? ' The other button downloads them as one file.' : ''))) return
  const run = { started: 0, total: items.length }
  state.savingFiles = run
  updateSelectionUI()
  if (!await stillUnlocked()) return
  await saveFiles(items, {
    save: saveItem,
    onProgress: started => {
      run.started = started
      updateSelectionUI()
    },
    wait: () => new Promise(resolve => setTimeout(resolve, SAVE_INTERVAL_MS)),
    cancelled: () => state.savingFiles !== run
  })
  if (state.savingFiles !== run) return
  state.savingFiles = null
  updateSelectionUI()
}

/** Stop a running share. The caller updates the toolbar. */
function cancelShare () {
  state.shareRun?.cancel()
  state.shareRun = null
}

/**
 * Share the selection through the phone's share sheet, or open the sheet for
 * a batch that is waiting for this tap. Items that couldn't be shared stay
 * selected, ready for a download button.
 */
function shareSelected () {
  if (state.shareRun) {
    state.shareRun.tap()
    return
  }
  const items = state.items.filter(it => state.selected.has(it.id))
  if (items.length === 0 || state.savingFiles) return
  const hooks = browserShareHooks()
  const run = new ShareRun(items, {
    ...hooks,
    onChange: updateSelectionUI,
    onDone: async (leftOut, tooLarge) => {
      if (leftOut.length > 0 && !await stillUnlocked()) return
      if (state.shareRun !== run) return
      state.shareRun = null
      if (leftOut.length > 0) selectOnly(leftOut)
      updateSelectionUI()
      if (leftOut.length > 0) {
        window.alert(leftOut.length + (leftOut.length === 1 ? ' file' : ' files') +
          ' could not be shared. Still selected: try a download button, or reload the page.' +
          (tooLarge > 0 ? '\n\n' + tooLargeText(hooks.limits) + ': ' + tooLarge : ''))
      }
    }
  })
  state.shareRun = run
  run.start()
}

/** Replace the selection with these items. */
function selectOnly (items: GalleryItem[]) {
  state.selected.clear()
  for (const item of items) state.selected.add(item.id)
  for (const [index, tile] of state.renderedTiles) tile.classList.toggle('selected', state.selected.has(state.items[index].id))
}

/**
 * Send the current selection to the download endpoint. A single selection
 * downloads the asset directly (no one-entry zip); two or more selections
 * POST to /share/:key/download and the server streams an archive back.
 */
async function downloadSelected () {
  if (state.selected.size === 0 || !await stillUnlocked()) return
  // Single selection: download the file directly so the user gets the image
  // (or video) instead of a one-entry zip.
  if (state.selected.size === 1) {
    const id = state.selected.values().next().value
    const item = state.items.find(it => it.id === id)
    if (item && item.downloadUrl) {
      saveItem(item)
      return
    }
  }
  // Form POST so the browser handles streaming the archive directly to disk.
  const form = document.createElement('form')
  form.method = 'POST'
  form.action = window.location.pathname.replace(/\/+$/, '') + '/download'
  const input = document.createElement('input')
  input.type = 'hidden'
  input.name = 'assets'
  input.value = JSON.stringify(Array.from(state.selected))
  form.appendChild(input)
  const format = document.createElement('input')
  format.type = 'hidden'
  format.name = 'format'
  format.value = archiveFormat()
  form.appendChild(format)
  document.body.appendChild(form)
  form.submit()
  form.remove()
}

/**
 * Show the header's "Select" button on touch screens, where nothing else says
 * that holding a photo selects it. With a mouse, hovering shows the checkmarks.
 */
function setupSelectButton () {
  const button = document.getElementById('select-start')
  if (!button || state.items.length < 2 || !window.matchMedia('(hover: none)').matches) return
  button.hidden = false
  // The header may exist only for this button
  document.getElementById('header')?.removeAttribute('hidden')
  button.addEventListener('click', () => {
    enterSelectMode()
    updateSelectionUI()
  })
}

/**
 * Look up the selection toolbar in the DOM and wire its buttons (cancel,
 * select-all, share, both downloads). Called once at init time. If the toolbar element
 * isn't on the page (the share doesn't allow downloads), this short-circuits
 * and selection-related code paths never activate.
 */
export function setupToolbar () {
  state.toolbarEl = document.getElementById('select-toolbar')
  setupArchiveFormat()
  // No toolbar means downloads aren't allowed for this share; nothing to wire
  if (!state.toolbarEl) return
  state.countEl = document.getElementById('select-count')
  state.selectAllBtn = document.getElementById('select-all') as HTMLButtonElement | null
  state.cancelBtn = document.getElementById('select-cancel') as HTMLButtonElement | null
  state.downloadBtn = document.getElementById('select-download') as HTMLButtonElement | null
  state.downloadFilesBtn = document.getElementById('select-download-files') as HTMLButtonElement | null
  state.shareBtn = document.getElementById('select-share') as HTMLButtonElement | null
  if (state.shareBtn && canShareFiles()) {
    state.shareBtn.hidden = false
    state.shareBtn.addEventListener('click', shareSelected)
  }
  setupSelectButton()
  if (state.cancelBtn) state.cancelBtn.addEventListener('click', exitSelectMode)
  if (state.selectAllBtn) state.selectAllBtn.addEventListener('click', selectMoreOrNone)
  document.getElementById('select-none')?.addEventListener('click', deselectAll)
  if (state.downloadBtn) state.downloadBtn.addEventListener('click', downloadSelected)
  if (state.downloadFilesBtn) state.downloadFilesBtn.addEventListener('click', downloadSelectedFiles)
  updateSelectionUI()
}
