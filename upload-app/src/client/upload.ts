// The upload page: the placeholder button and dropping files on the page
// feed one queue. An archive is unpacked here, and its photos join the queue. Each file is its own request, or its own run of requests
// when it is sent in chunks, so one failure is one file.
// The panel follows Immich's own upload panel: summary lines, then one row
// per file with a status icon, a progress bar while sending, and the error.
//
// Nothing here reads a file's contents; the bytes go straight from the File
// to the request body.

import { ArchiveError, archiveKind, readArchive } from './archive.js'
import { createLimiter } from '../shared/limiter.js'
import { fileType, formatSize, isUploadableName, isUploadableType } from '../shared/upload.js'
import { readReply } from '../shared/reply.js'
import type { Expected, ReplyBody, Verdict } from '../shared/reply.js'
import type { UploadPageConfig } from '../shared/upload.js'
import {
  ICON_ALERT_CIRCLE,
  ICON_CHECK_CIRCLE,
  ICON_CIRCLE_OUTLINE,
  ICON_CLOSE,
  ICON_LOADING,
  ICON_RESTART,
  iconSvg
} from '../shared/icons.js'

// Two at a time: enough to keep a phone's uplink busy without stalling every file behind one big video
const CONCURRENT_UPLOADS = 2
// With the doubling pauses this rides out about 30 s, long enough for a container restart
const ATTEMPTS = 5
const RETRY_BASE_MS = 2000
// A Retry-After longer than this is shown as a failure rather than waited out
const MAX_RETRY_WAIT_MS = 60_000
// Times a chunked upload starts over when the server has lost it, before the visitor is asked
const RESTARTS = 2
// Chunk replies in a row that move the upload no further before it is given up
const MAX_STALLED_CHUNKS = 5
// A request with no upload progress for this long has lost its connection; the server drops one after 60 s
const STALL_MS = 2 * 60_000
// After the last byte, how long the answer may take: a buffering CDN still has to pass the body on
const ANSWER_MS = 15 * 60_000
// Photos unpacked from a tar.gz that may wait in memory to be sent
const UNPACKED_AHEAD = 3
const TRY_LATER = 'Could not be sent. Try again later.'

const config = JSON.parse(document.getElementById('upload-init')?.textContent || '{}') as UploadPageConfig
const run = createLimiter(CONCURRENT_UPLOADS)

const nameEl = document.getElementById('upload-name') as HTMLInputElement | null
const panelEl = document.getElementById('upload-panel') as HTMLElement
const progressEl = document.getElementById('upload-progress') as HTMLElement
const countsEl = document.getElementById('upload-counts') as HTMLElement
const listEl = document.getElementById('upload-list') as HTMLElement
const dropEl = document.getElementById('upload-drop') as HTMLElement

type RowState = 'pending' | 'started' | 'done' | 'duplicate' | 'error'

const STATE_ICONS: Record<RowState, string> = {
  pending: ICON_CIRCLE_OUTLINE,
  started: ICON_LOADING,
  done: ICON_CHECK_CIRCLE,
  duplicate: ICON_ALERT_CIRCLE,
  error: ICON_ALERT_CIRCLE
}

/** Where a row's bytes come from: a chosen file, or one inside an archive. */
interface UploadSource {
  name: string
  size: number
  /** Milliseconds since the epoch, when known */
  modified?: number
  /** The bytes, unpacked first if need be. Asked for when the file's turn comes, and again on a retry. */
  open: () => Promise<Blob>
}

interface UploadRow {
  source: UploadSource
  type: string
  // The opened bytes, while they are being sent
  file?: Blob
  li: HTMLLIElement
  icon: HTMLElement
  action: HTMLButtonElement
  xhr?: XMLHttpRequest
  // Ends a retry wait early
  wake?: () => void
  cancelled: boolean
  // The batch whose counts include this row
  batch: number
}

/*
  Counts for the batch on screen, as Immich shows them. Files added while a
  batch is still sending join it; the first file after a batch has finished
  starts a new one.
*/
// Goes up each time the counts start again
let batch = 0
const stats = { total: 0, remaining: 0, uploaded: 0, errors: 0, duplicates: 0 }

function updateSummary () {
  progressEl.textContent = `Remaining ${stats.remaining} - Processed ${stats.total - stats.remaining}/${stats.total}`
  countsEl.innerHTML = 'Uploaded <span class="upload-count-success"></span> - Errors <span class="upload-count-danger"></span> - Duplicates <span class="upload-count-warning"></span>'
  const [uploaded, errors, duplicates] = countsEl.querySelectorAll('span')
  uploaded.textContent = String(stats.uploaded)
  errors.textContent = String(stats.errors)
  duplicates.textContent = String(stats.duplicates)
  keepAwake()
}

let wakeLock: WakeLockSentinel | undefined
let askingForWakeLock = false

/**
 * Keep the screen on while files are being sent, and let it sleep after. A
 * phone that locks suspends the page, and the batch stops with it. Best
 * effort: an old browser, plain HTTP or a low battery can refuse.
 */
async function keepAwake () {
  if (stats.remaining === 0) {
    wakeLock?.release().catch(() => {})
    wakeLock = undefined
    return
  }
  if (wakeLock || askingForWakeLock || !navigator.wakeLock || document.visibilityState !== 'visible') return
  askingForWakeLock = true
  try {
    const lock = await navigator.wakeLock.request('screen')
    wakeLock = lock
    // The browser takes it back whenever the page is hidden
    lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = undefined })
  } catch {
    // Refused; the upload goes on
  } finally {
    askingForWakeLock = false
  }
  // The last file may have finished while the browser was deciding
  if (stats.remaining === 0) keepAwake()
}
document.addEventListener('visibilitychange', keepAwake)

function setState (row: UploadRow, state: RowState) {
  row.li.dataset.state = state
  row.icon.innerHTML = iconSvg(STATE_ICONS[state])
}

/** Swap the row's button: cancel while queued or sending, retry or dismiss afterwards. */
function setAction (row: UploadRow, kind: 'cancel' | 'retry' | 'dismiss') {
  const labels = { cancel: 'Cancel', retry: 'Retry', dismiss: 'Dismiss' }
  row.action.dataset.kind = kind
  row.action.setAttribute('aria-label', labels[kind] + ' ' + row.source.name)
  row.action.title = labels[kind]
  row.action.innerHTML = iconSvg(kind === 'retry' ? ICON_RESTART : ICON_CLOSE)
}

/** Remove any progress bar or error line under the row's main line. */
function clearDetail (row: UploadRow) {
  row.li.querySelector('.upload-row-detail')?.remove()
}

function showProgress (row: UploadRow, text: string, percent: number) {
  let bar = row.li.querySelector('.upload-row-detail.upload-bar') as HTMLElement | null
  if (!bar) {
    clearDetail(row)
    bar = document.createElement('div')
    bar.className = 'upload-row-detail upload-bar'
    bar.innerHTML = '<div class="upload-bar-fill"></div><p class="upload-bar-text"></p>'
    row.li.appendChild(bar)
  }
  const fill = bar.firstElementChild as HTMLElement
  const label = bar.lastElementChild as HTMLElement
  fill.style.width = percent + '%'
  label.textContent = text
}

function showError (row: UploadRow, message: string) {
  clearDetail(row)
  const p = document.createElement('p')
  p.className = 'upload-row-detail upload-row-error'
  p.textContent = message
  row.li.appendChild(p)
}

/**
 * After a file reaches the share, point "Back to gallery" at a fresh URL. The
 * browser, and any CDN, cache the gallery page per URL, so the visitor then
 * gets IPP's current copy of the share rather than the one from before. A new
 * value each time, because the visitor may already have opened the last one.
 */
function freshenBackLink () {
  const back = document.getElementById('upload-back') as HTMLAnchorElement | null
  if (!back) return
  const url = new URL(back.href)
  url.searchParams.set('r', Math.random().toString(36).slice(2, 10))
  back.href = url.toString()
}

/** A line under the row that is not an error, such as what an archive held. */
function showNote (row: UploadRow, message: string) {
  clearDetail(row)
  const p = document.createElement('p')
  p.className = 'upload-row-detail upload-row-note'
  p.textContent = message
  row.li.appendChild(p)
}

/** Record a finished row: its state, its counter, and the button it keeps. */
function finish (row: UploadRow, state: 'done' | 'duplicate' | 'error', message?: string, retryable = false) {
  setState(row, state)
  clearDetail(row)
  if (state === 'error') {
    stats.errors++
    if (message) showError(row, message)
  } else {
    if (state === 'duplicate') stats.duplicates++
    else stats.uploaded++
    // A duplicate is added to the share too
    freshenBackLink()
  }
  setAction(row, retryable ? 'retry' : 'dismiss')
}

/** Build the panel row for one file: status icon, name, and its button. */
function addRow (source: UploadSource, type: string): UploadRow {
  const li = document.createElement('li')
  li.className = 'upload-row'
  const line = document.createElement('div')
  line.className = 'upload-row-line'
  const icon = document.createElement('span')
  icon.className = 'upload-row-icon'
  const name = document.createElement('span')
  name.className = 'upload-row-name'
  name.textContent = source.name
  const action = document.createElement('button')
  action.type = 'button'
  action.className = 'upload-row-action'
  line.append(icon, name, action)
  li.appendChild(line)
  listEl.appendChild(li)

  const row: UploadRow = { source, type, li, icon, action, cancelled: false, batch }
  setState(row, 'pending')
  setAction(row, 'cancel')
  action.addEventListener('click', () => {
    if (action.dataset.kind === 'retry') {
      if (row.batch === batch) {
        // Still an error of the batch on screen
        stats.errors--
      } else {
        // Its batch has gone from the counts, so it joins this one as a new file
        startBatchIfIdle()
        row.batch = batch
        stats.total++
      }
      queue(row)
      return
    }
    // Cancel and dismiss both take the row away; a cancelled file is not counted
    if (action.dataset.kind === 'cancel') {
      row.cancelled = true
      row.xhr?.abort()
      row.wake?.()
    }
    li.remove()
  })
  return row
}

type Attempt = Verdict | { outcome: 'cancelled' }

/** A progress callback for a row, with the speed measured from this call. */
function trackProgress (row: UploadRow): (loaded: number) => void {
  const started = Date.now()
  return loaded => {
    const total = row.source.size
    const percent = total > 0 ? Math.round((loaded / total) * 100) : 0
    const seconds = (Date.now() - started) / 1000
    const speed = seconds > 0 ? loaded / seconds : 0
    const eta = speed > 0 ? Math.ceil((total - loaded) / speed) : 0
    showProgress(row, `${percent}% - ${formatSize(Math.round(speed))}/s - ${eta}s`, percent)
  }
}

/**
 * One request for a row. XHR rather than fetch, because only XHR reports
 * upload progress. A connection that dies without a word, as when a phone
 * changes network, raises no event in some browsers, so silence ends it here.
 */
function request (row: UploadRow, method: string, url: string, body: Blob | null, expected: Expected, onProgress?: (loaded: number) => void): Promise<Attempt> {
  return new Promise(resolve => {
    const xhr = new XMLHttpRequest()
    row.xhr = xhr
    let silence: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    const expectWithin = (ms: number) => {
      clearTimeout(silence)
      silence = setTimeout(() => {
        timedOut = true
        xhr.abort()
      }, ms)
    }
    const done = (attempt: Attempt) => {
      clearTimeout(silence)
      resolve(attempt)
    }

    xhr.open(method, url)
    // A chunk is part of the file; the type is declared once, for the whole file
    xhr.setRequestHeader('Content-Type', method === 'PUT' ? 'application/octet-stream' : row.type)
    xhr.upload.addEventListener('progress', e => {
      expectWithin(STALL_MS)
      if (e.lengthComputable) onProgress?.(e.loaded)
    })
    xhr.upload.addEventListener('load', () => expectWithin(ANSWER_MS))
    xhr.addEventListener('load', () => done(readReply(xhr.status, xhr.getResponseHeader('Retry-After'), xhr.responseText, expected)))
    // A refusal that closes the connection mid-body often arrives as a network error
    xhr.addEventListener('error', () => done({ outcome: 'retry' }))
    xhr.addEventListener('abort', () => done({ outcome: timedOut && !row.cancelled ? 'retry' : 'cancelled' }))
    expectWithin(STALL_MS)
    xhr.send(body)
  })
}

/** Wait before a retry; cancelling the row ends the wait. */
function waitToRetry (row: UploadRow, ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    row.wake = () => {
      clearTimeout(timer)
      resolve()
    }
  })
}

/**
 * Make one request, retrying a rate limit, a network error or a restart.
 * Resolves with the server's reply, `gone` when it has lost the upload, or
 * undefined once the row is cancelled or its failure recorded.
 */
async function withRetries (row: UploadRow, send: () => Promise<Attempt>): Promise<ReplyBody | 'gone' | undefined> {
  for (let attemptNumber = 1; !row.cancelled; attemptNumber++) {
    setState(row, 'started')
    const result = await send()
    if (result.outcome === 'cancelled') return
    if (result.outcome === 'ok') return result.reply
    if (result.outcome === 'gone') return 'gone'
    if (result.outcome === 'failed') {
      finish(row, 'error', result.message, result.retryable)
      return
    }
    const waitMs = result.waitMs ?? RETRY_BASE_MS * 2 ** (attemptNumber - 1)
    if (attemptNumber >= ATTEMPTS || waitMs > MAX_RETRY_WAIT_MS) {
      finish(row, 'error', TRY_LATER, true)
      return
    }
    setState(row, 'pending')
    showProgress(row, 'Waiting to retry', 0)
    await waitToRetry(row, waitMs)
  }
}

/** The file's name and timestamps, as the query string of the request that sends it. */
function fileQuery (row: UploadRow): URLSearchParams {
  const modified = new Date(row.source.modified || Date.now())
  // Some file providers report nonsense, which toISOString throws on
  const timestamp = (isNaN(modified.getTime()) ? new Date() : modified).toISOString()
  const query = new URLSearchParams({ filename: row.source.name, fileCreatedAt: timestamp, fileModifiedAt: timestamp })
  // Read when the file is sent, so a name typed after choosing the files still counts
  const uploader = nameEl?.value.trim()
  if (uploader) query.set('uploader', uploader)
  return query
}

/** Record the server's answer to a file's last request. */
function finishSent (row: UploadRow, reply: ReplyBody) {
  // Unpacked bytes are kept for a retry only until the file is in
  row.source.open = () => Promise.reject(new Error('Already sent'))
  finish(row, reply.status === 'duplicate' ? 'duplicate' : 'done')
}

/** Open one file, send it, and let go of its bytes. */
async function sendFile (row: UploadRow) {
  setState(row, 'started')
  try {
    row.file = await row.source.open()
  } catch (e) {
    if (!row.cancelled) finish(row, 'error', e instanceof ArchiveError ? e.message : 'The file could not be read')
    return
  }
  try {
    if (!row.cancelled) await sendOpened(row, row.file)
  } finally {
    row.file = undefined
  }
}

/** Send one file and record the result on its row. */
async function sendOpened (row: UploadRow, file: Blob) {
  if (config.chunkSize > 0 && row.source.size > config.chunkSize) {
    for (let restarts = 0; await sendInChunks(row, file) === 'gone'; restarts++) {
      if (restarts < RESTARTS) continue
      finish(row, 'error', 'Upload was interrupted. Try again.', true)
      return
    }
    return
  }
  const reply = await withRetries(row, () => {
    showProgress(row, '0%', 0)
    return request(row, 'POST', config.uploadUrl + '?' + fileQuery(row).toString(), file, 'stored', trackProgress(row))
  })
  if (reply && reply !== 'gone') finishSent(row, reply)
}

/** A random name for one upload, the same on every try of its first request. */
function uploadToken (): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * Send a file larger than `chunkSize` in chunks, for a reverse proxy that caps
 * each request. Resolves with `gone` when the server has lost the upload: it
 * restarted, or the upload sat idle too long. The file then has to be sent
 * from the start, as Immich cannot resume one.
 */
async function sendInChunks (row: UploadRow, file: Blob): Promise<'gone' | undefined> {
  const query = fileQuery(row)
  query.set('size', String(row.source.size))
  // A start whose reply was lost then gets the same upload, not a second one holding the share's budget
  query.set('token', uploadToken())
  showProgress(row, '0%', 0)
  const started = await withRetries(row, () => request(row, 'POST', config.uploadUrl + '/start?' + query.toString(), null, 'started'))
  if (!started || started === 'gone' || !started.id || !started.chunkSize) return
  const { id, chunkSize } = started
  const uploadUrl = config.uploadUrl + '/' + encodeURIComponent(id)
  const progress = trackProgress(row)
  let open = true
  try {
    let stalled = 0
    for (let offset = 0; ;) {
      const from = offset
      const chunk = file.slice(from, from + chunkSize)
      const reply = await withRetries(row, () => request(row, 'PUT', uploadUrl + '?offset=' + from, chunk, 'chunk', loaded => progress(from + loaded)))
      if (!reply) return
      if (reply === 'gone') {
        open = false
        return 'gone'
      }
      if (reply.status) {
        open = false
        finishSent(row, reply)
        return
      }
      offset = reply.offset ?? from
      stalled = offset > from ? 0 : stalled + 1
      if (stalled >= MAX_STALLED_CHUNKS) {
        finish(row, 'error', TRY_LATER, true)
        return
      }
      progress(offset)
    }
  } finally {
    // Frees the share's byte budget now rather than when the server gives up on the upload
    if (open) fetch(uploadUrl, { method: 'DELETE' }).catch(() => {})
  }
}

/** Start a new batch if the last one has finished. */
function startBatchIfIdle () {
  if (stats.remaining > 0) return
  stats.total = stats.uploaded = stats.errors = stats.duplicates = 0
  batch++
}

/** Put a row in the send queue and count it as remaining. Resolves when it is done, whatever the outcome. */
function queue (row: UploadRow): Promise<void> {
  row.cancelled = false
  setState(row, 'pending')
  setAction(row, 'cancel')
  clearDetail(row)
  stats.remaining++
  updateSummary()
  return run(() => row.cancelled ? Promise.resolve() : sendFile(row)).catch(() => {
    // Otherwise the row would say "pending" for good while the summary counts it as processed
    if (!row.cancelled) finish(row, 'error', TRY_LATER, true)
  }).finally(() => {
    stats.remaining--
    // A cancelled file leaves the batch altogether
    if (row.cancelled) stats.total--
    updateSummary()
  })
}

const isMedia = (name: string, type: string) => isUploadableType(type) && isUploadableName(name)

/**
 * Add a row and queue it. Anything the server would refuse anyway is refused
 * here, before it costs the visitor's uplink. Resolves when the file is done.
 */
function queueSource (source: UploadSource, type: string): Promise<void> {
  const row = addRow(source, type)
  stats.total++
  if (!isMedia(source.name, type)) {
    finish(row, 'error', 'Only photos and videos can be sent')
  } else if (source.size > config.maxFileSize) {
    finish(row, 'error', 'Larger than the ' + formatSize(config.maxFileSize) + ' limit')
  } else {
    return queue(row)
  }
  return Promise.resolve()
}

/**
 * Unpack an archive and queue the photos and videos in it. The archive has a
 * row of its own, which counts as remaining until everything in it is queued;
 * cancelling that leaves the files already queued to be sent.
 */
async function unpack (file: File) {
  const row = addRow({ name: file.name, size: file.size, open: async () => file }, '')
  const cancelled = new Promise<void>(resolve => { row.wake = resolve })
  stats.total++
  stats.remaining++
  setState(row, 'started')
  showNote(row, 'Unpacking')
  let found = 0
  let others = 0
  const unsent = new Set<Promise<void>>()
  try {
    const wants = (name: string, size: number) => isMedia(name, fileType(name, '')) && size <= config.maxFileSize
    for await (const entry of readArchive(file, file.name, { wants, maxSize: config.maxFileSize })) {
      if (row.cancelled) break
      const type = fileType(entry.name, '')
      if (!isMedia(entry.name, type)) {
        others++
        continue
      }
      found++
      const { name, size, modified, open } = entry
      const sent = queueSource({ name, size, modified, open: open ?? (() => Promise.reject(new Error('Not unpacked'))) }, type)
      showNote(row, 'Unpacking: ' + countOf(found) + ' so far')
      if (!entry.inMemory) continue
      unsent.add(sent)
      sent.finally(() => unsent.delete(sent))
      while (unsent.size >= UNPACKED_AHEAD && !row.cancelled) await Promise.race([...unsent, cancelled])
    }
    if (!row.cancelled) {
      if (found === 0) throw new ArchiveError('There are no photos or videos in it')
      // An archive is not a file sent, so it leaves the count
      stats.total--
      setState(row, 'done')
      setAction(row, 'dismiss')
      showNote(row, 'Found ' + countOf(found) + (others ? '. Left out ' + others + (others === 1 ? ' other file' : ' other files') : ''))
    }
  } catch (e) {
    if (!row.cancelled) finish(row, 'error', (e instanceof ArchiveError ? e.message : 'The archive could not be read') + (found ? ' (' + countOf(found) + ' found before that)' : ''))
  } finally {
    if (row.cancelled) stats.total--
    stats.remaining--
    updateSummary()
  }
}

function countOf (files: number): string {
  return files + (files === 1 ? ' photo or video' : ' photos and videos')
}

/** Queue chosen or dropped files, unpacking the archives among them. */
function queueFiles (files: File[]) {
  if (!files.length) return
  startBatchIfIdle()
  panelEl.hidden = false
  for (const file of files) {
    const kind = config.archives ? archiveKind(file.name) : undefined
    if (kind === 'supported') {
      unpack(file)
    } else if (kind === 'unsupported') {
      stats.total++
      finish(addRow({ name: file.name, size: file.size, open: async () => file }, ''), 'error', 'Only zip, tar, tar.gz and gz archives can be unpacked here')
    } else {
      queueSource({ name: file.name, size: file.size, modified: file.lastModified, open: async () => file }, fileType(file.name, file.type))
    }
  }
  updateSummary()
}

/**
 * Show the drop overlay while a drag carrying files is over the window.
 * `dragenter` and `dragleave` fire per element, so the depth counter stops
 * the overlay flickering as the pointer crosses child nodes.
 */
function setupDragAndDrop () {
  let depth = 0
  const carriesFiles = (e: DragEvent) => !!e.dataTransfer?.types?.includes('Files')
  const hide = () => {
    depth = 0
    dropEl.hidden = true
  }
  window.addEventListener('dragenter', e => {
    if (!carriesFiles(e)) return
    depth++
    dropEl.hidden = false
  })
  window.addEventListener('dragover', e => {
    // Without this the browser opens the dropped file instead
    if (carriesFiles(e)) e.preventDefault()
  })
  window.addEventListener('dragleave', () => {
    if (--depth <= 0) hide()
  })
  window.addEventListener('drop', e => {
    if (!carriesFiles(e)) return
    e.preventDefault()
    hide()
    queueFiles(Array.from(e.dataTransfer?.files || []))
  })
}

/*
  Remember the visitor's name across shares. One origin serves every share on
  an install, so the name typed for one gallery is offered for the next. The
  storage may be unavailable, as in a private window, and the field then works
  for this visit only.
*/
const NAME_KEY = 'ipp-uploader-name'
if (nameEl) {
  try {
    nameEl.value = localStorage.getItem(NAME_KEY) || ''
  } catch { }
  nameEl.addEventListener('change', () => {
    try {
      localStorage.setItem(NAME_KEY, nameEl.value.trim())
    } catch { }
  })
}

/** Have a button open a file picker. */
function setupPicker (buttonId: string, inputId: string) {
  const input = document.getElementById(inputId) as HTMLInputElement | null
  if (!input) return
  document.getElementById(buttonId)?.addEventListener('click', () => input.click())
  input.addEventListener('change', () => {
    queueFiles(Array.from(input.files || []))
    // So picking the same file again still fires `change`
    input.value = ''
  })
}
setupPicker('upload-choose', 'upload-input')
setupPicker('upload-choose-archive', 'upload-archive-input')
setupDragAndDrop()
// Closing the page drops every file not yet sent, and nothing would say so
window.addEventListener('beforeunload', e => {
  if (stats.remaining > 0) e.preventDefault()
})
