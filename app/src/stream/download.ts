import { abortOnClose, Asset, ImmichUnavailableError, isImmichTrouble, log as rootLog, maskKey, readableFromWeb, respondToInvalidRequest, sanitize, SharedLink, title } from '@ipp/core'
import { assetFetchUrl, authHeadersForAsset, forgetShareOf } from '../immich'
import { Response } from 'express-serve-static-core'
import { Archiver, ZipArchive } from 'archiver'
import { pipeline } from 'stream/promises'
import { Readable } from 'stream'
import { createGzip } from 'zlib'
import type { ArchiveFormat } from '../shared/types'
import { TAR_END, tarHeader, tarPadding } from './tar'
import { FILE_REQUEST_HEADERS, isFileResponse } from './immichFile'
import { resolveDownloadEndpoint, ImageEndpoint } from '../gallery/sizing'
import { AssetPosition, attachmentDisposition, enrichFromHeaders, getFilename, servedMimeFrom, sharePositions, uniqueEntryName } from '../gallery/filename'

const log = rootLog.child('zip')

/** Attempts to get response headers from Immich for one asset before giving up. */
const MAX_ATTEMPTS = 3
/** How long to wait for Immich's response headers on each attempt. */
const HEADER_TIMEOUT_MS = 20_000

/**
 * Download all assets in a share as one file.
 */
export async function downloadAll (res: Response, share: SharedLink, format: ArchiveFormat = 'zip') {
  await downloadAssets(res, share, share.assets, format)
}

/** Stream the given assets back as one file, packed as `format`. */
export async function downloadAssets (res: Response, share: SharedLink, assets: Asset[], format: ArchiveFormat = 'zip') {
  if (format === 'zip') await downloadZip(res, share, assets)
  else await downloadTar(res, share, assets, format)
}

type FetchedAsset = { response: globalThis.Response, asset: Asset, endpoint: ImageEndpoint, servedMime?: string, url: string, position?: AssetPosition }
type Failure = { asset: Asset, url: string, status?: number, error?: unknown }
type FetchOutcome = FetchedAsset | { failure: Failure } | null

/**
 * Stream the given assets back as a zip file.
 *
 * Immich's own download service (server/src/services/download.service.ts)
 * zips files straight off local disk. We're a proxy fetching over HTTP, so
 * each asset is fetched from Immich and its body piped directly into the
 * archive - nothing is staged to disk or held in memory, so a zip of any
 * size needs only a few stream buffers #289.
 *
 * Assets are fetched strictly one at a time. Archiver writes entries
 * serially anyway, and an unread response body would hold an idle
 * connection open on Immich for as long as the current entry takes to reach
 * the visitor - long enough for a reverse proxy to close it. The cost is
 * Immich's per-request overhead between entries, which is negligible next
 * to the visitor's link speed.
 *
 * Failure handling:
 *   - Headers fail (after retries) before anything has been sent: an
 *     ordinary 404, or 503 while Immich is away, so the visitor sees an error
 *     page rather than an empty download. The real reason goes to the server log.
 *   - Anything fails once the zip is on the wire: the socket is destroyed
 *     and the visitor gets a visibly broken download. That's deliberate; the
 *     alternative is a zip quietly missing files.
 *   - Visitor disconnects: the upstream fetch is aborted so Immich stops
 *     streaming, and the archive is torn down so it releases the in-flight
 *     entry #284.
 *
 * There is no body-level idle timeout: with the visitor as the sink, a slow
 * or paused client stalls the flow just like a stalled upstream would, so a
 * timer on the body can't tell them apart. The header timeout still bounds
 * how long Immich may take to start answering.
 *
 * Zip entries use STORE (no compression), since photos and videos are
 * already compressed.
 */
async function downloadZip (res: Response, share: SharedLink, assets: Asset[]) {
  const archive = new ZipArchive({ store: true })
  // Without a listener, an archiver 'error' emission would crash the process.
  archive.on('error', e => log.error(`Archiver error for share ${maskKey(share.key)}`, e))
  const started = Date.now()
  log.info(`Zip download for share ${maskKey(share.key)}: ${assets.length} asset${assets.length === 1 ? '' : 's'}`)

  const controller = new AbortController()
  let clientGone = false
  let resolveClosed!: () => void
  const resClosed = new Promise<void>(resolve => { resolveClosed = resolve })
  const onClose = () => {
    if (res.writableFinished) return
    clientGone = true
    controller.abort()
    resolveClosed()
  }
  res.once('close', onClose)
  if (res.closed) onClose()

  // Headers and piping are deferred until the first asset has arrived, so a
  // failure before then can still be answered with a normal error response.
  let piped = false
  // A multi-select download keeps each asset's position in the whole share
  const positions = sharePositions(share)
  // Entry names already in the zip; two files of the same name would
  // otherwise overwrite each other when unzipped
  const entryNames = new Set<string>()

  for (const asset of assets) {
    if (controller.signal.aborted) break
    const fetched = await fetchOne(share, asset, positions.get(asset.id), controller.signal)
    if (fetched === null) break // aborted while waiting on Immich
    if ('failure' in fetched) {
      if (!piped) {
        archive.abort()
        refuseDownload(res, share, fetched.failure)
        return
      }
      if (isMissing(fetched.failure)) forgetShareOf(asset)
      abortDownload(archive, res, share, fetched.failure)
      return
    }
    if (!piped) {
      startZipResponse(res, share, archive)
      piped = true
    }
    const name = uniqueEntryName(getFilename(fetched.asset, fetched.endpoint.servedSize, fetched.servedMime, fetched.position), entryNames)
    const entry = await appendEntry(archive, fetched, name)
    if (entry !== 'done') {
      if (clientGone) break
      controller.abort()
      abortDownload(archive, res, share, { asset: fetched.asset, url: fetched.url, error: entry.error })
      return
    }
  }

  if (clientGone) {
    log.info(`Zip download for share ${maskKey(share.key)} cancelled by client`)
    teardownArchive(archive, res)
    return
  }
  if (!piped) startZipResponse(res, share, archive) // empty selection: still a valid (empty) zip

  // finalize() resolves when archiver has finished writing the zip output.
  // Raced against client disconnect because finalize() never settles once
  // the response is destroyed. The inline rejection handler also stops a
  // late finalize failure becoming an unhandled rejection after a lost race.
  const finished = archive.finalize().then(() => 'done' as const, () => 'error' as const)
  const outcome = await Promise.race([finished, resClosed.then(() => 'closed' as const)])
  if (outcome !== 'done') {
    if (outcome === 'closed') log.info(`Zip download for share ${maskKey(share.key)} cancelled by client`)
    // 'error' was already logged by the archiver error listener
    teardownArchive(archive, res)
    return
  }
  log.debug(`Zip download for share ${maskKey(share.key)} finished in ${((Date.now() - started) / 1000).toFixed(1)}s`)
}

/** Whether Immich answered that it has no such file, rather than not answering properly. */
function isMissing ({ status }: Failure): boolean {
  return status !== undefined && !isImmichTrouble(status)
}

/** Answer a download that failed before anything was sent: 404 for a missing file, else 503 through `errorHandler`. */
function refuseDownload (res: Response, share: SharedLink, failure: Failure) {
  if (!isMissing(failure)) throw new ImmichUnavailableError(describeFailure(share, failure), failure.error)
  forgetShareOf(failure.asset)
  respondToInvalidRequest(res, 404, describeFailure(share, failure))
}

/** Carries a file's failure out of the tar generator. */
class TarFailure extends Error {
  constructor (readonly failure: Failure) {
    super('A file for the tar failed')
  }
}

/**
 * The bytes of a tar of `assets`, one file from Immich at a time as they are
 * asked for. Throws `TarFailure`; ends early only once `signal` has fired.
 *
 * An entry starts with its size, so Immich has to give a length and then keep
 * to it: one byte off would shift every file after it.
 */
async function * tarBytes (share: SharedLink, assets: Asset[], signal: AbortSignal): AsyncGenerator<Uint8Array, void, undefined> {
  const positions = sharePositions(share)
  const entryNames = new Set<string>()
  for (const asset of assets) {
    const fetched = await fetchOne(share, asset, positions.get(asset.id), signal)
    if (fetched === null) return
    if ('failure' in fetched) throw new TarFailure(fetched.failure)
    const { response, url } = fetched
    const fail = (reason: unknown) => new TarFailure({ asset, url, error: reason })
    const length = response.headers.get('content-encoding') ? null : response.headers.get('content-length')
    if (!length || !/^\d+$/.test(length) || !response.body) {
      await response.body?.cancel()
      throw fail(new Error('Immich gave no length, which a tar needs'))
    }
    const size = Number(length)
    const name = uniqueEntryName(getFilename(fetched.asset, fetched.endpoint.servedSize, fetched.servedMime, fetched.position), entryNames)
    yield tarHeader({ name, size, mtime: tarDate(asset) })
    let sent = 0
    try {
      for await (const chunk of readableFromWeb(response.body)) {
        sent += chunk.length
        if (sent > size) break
        yield chunk
      }
    } catch (e) {
      if (signal.aborted) return // the visitor left
      throw fail(e)
    }
    if (sent !== size) throw fail(new Error('Immich sent a different number of bytes than it said'))
    yield tarPadding(size)
  }
  yield TAR_END
}

/**
 * Stream the given assets back as a tar, gzipped or not. Fails the same ways
 * as `downloadZip`. gzip gains next to nothing on photos, so it runs at its
 * cheapest level.
 */
async function downloadTar (res: Response, share: SharedLink, assets: Asset[], format: 'tar' | 'tar.gz') {
  const what = `${format === 'tar' ? 'Tar' : 'Tar.gz'} download for share ${maskKey(share.key)}`
  const started = Date.now()
  log.info(`${what}: ${assets.length} asset${assets.length === 1 ? '' : 's'}`)
  const signal = abortOnClose(res)
  const bytes = tarBytes(share, assets, signal)
  try {
    // The first header says that Immich has the first file, before anything is sent
    const first = await bytes.next()
    if (signal.aborted) {
      log.info(what + ' cancelled by client')
      return
    }
    setArchiveHeaders(res, share, format)
    const source = Readable.from((async function * () {
      if (!first.done) yield first.value
      yield * bytes
    })(), { objectMode: false })
    if (format === 'tar') await pipeline(source, res)
    else await pipeline(source, createGzip({ level: 1 }), res)
    log.debug(`${what} finished in ${((Date.now() - started) / 1000).toFixed(1)}s`)
  } catch (e) {
    // A failure closes the response too, which fires the signal; only a visitor leaving comes without a `TarFailure`
    if (signal.aborted && !(e instanceof TarFailure)) {
      log.info(what + ' cancelled by client')
      return
    }
    const failure = e instanceof TarFailure ? e.failure : undefined
    if (failure && !res.headersSent && !res.destroyed) {
      refuseDownload(res, share, failure)
      return
    }
    // `pipeline` has destroyed the response, so the visitor sees a broken download
    if (failure && isMissing(failure)) forgetShareOf(failure.asset)
    log.warn(failure ? describeFailure(share, failure) : what + ' failed', failure ? undefined : e)
  } finally {
    await bytes.return(undefined)
  }
}

/** When the photo was taken, for its tar entry: a point in time, unlike a zip's wall clock. */
function tarDate (asset: Asset): Date | undefined {
  const date = new Date(asset.fileCreatedAt || asset.localDateTime || NaN)
  return date.getTime() >= 0 ? date : undefined
}

const ARCHIVE_MIME: Record<ArchiveFormat, string> = {
  zip: 'application/zip',
  tar: 'application/x-tar',
  'tar.gz': 'application/gzip'
}

/** The headers of a share's download as one file. */
export function setArchiveHeaders (res: Response, share: SharedLink, format: ArchiveFormat) {
  res.setHeader('Content-Type', ARCHIVE_MIME[format])
  res.setHeader('Content-Disposition', attachmentDisposition((sanitize(title(share)) || 'photos') + '.' + format))
  // Hint to intermediate proxies (Nginx, etc.) not to buffer this response.
  res.setHeader('X-Accel-Buffering', 'no')
  res.setHeader('Cache-Control', 'no-store')
}

function startZipResponse (res: Response, share: SharedLink, archive: Archiver) {
  setArchiveHeaders(res, share, 'zip')
  archive.pipe(res)
}

/**
 * When the photo was taken, for its zip entry; otherwise every unzipped file
 * is dated now, and one with no EXIF (a screenshot, a video) loses its date.
 * A zip date has no time zone and archiver writes the UTC fields, which in
 * `localDateTime` are the photographer's wall clock. Zip years are 1980 to 2107.
 */
export function entryDate (asset: Asset): Date | undefined {
  const date = new Date(asset.localDateTime || asset.fileCreatedAt || NaN)
  const year = date.getUTCFullYear()
  return year >= 1980 && year <= 2107 ? date : undefined
}

/**
 * Pipe one fetched body into the archive and wait for the entry to be fully
 * written (archiver's 'entry' event fires after the data descriptor, which
 * is later than the body's own end).
 *
 * On a body error compress-commons forwards the error to archiver's 'error'
 * event and then moves on to the next queued entry, so the caller must abort
 * the download itself. The body listener covers the tick between append()
 * and archiver attaching its own handler, when an unhandled 'error' would
 * otherwise crash the process.
 */
function appendEntry (archive: Archiver, fetched: FetchedAsset, name: string): Promise<'done' | { error: unknown }> {
  return new Promise(resolve => {
    if (!fetched.response.body) {
      resolve({ error: new Error('Upstream response has no body') })
      return
    }
    const body = readableFromWeb(fetched.response.body)
    const cleanup = () => {
      archive.off('entry', onEntry)
      archive.off('error', onError)
      body.off('error', onError)
    }
    const onEntry = () => { cleanup(); resolve('done') }
    const onError = (error: unknown) => { cleanup(); resolve({ error }) }
    archive.once('entry', onEntry)
    archive.once('error', onError)
    body.once('error', onError)
    archive.append(body, { name, date: entryDate(fetched.asset) })
  })
}

function describeFailure (share: SharedLink, failure: Failure): string {
  const detail = failure.status !== undefined
    ? `HTTP ${failure.status}`
    : (failure.error instanceof Error ? failure.error.message : String(failure.error))
  return `Download of share ${maskKey(share.key)} aborted: failed to fetch asset ${failure.asset.id} from ${failure.url.split('?')[0]} (${detail})`
}

function abortDownload (archive: Archiver, res: Response, share: SharedLink, failure: Failure) {
  log.warn(describeFailure(share, failure))
  teardownArchive(archive, res)
}

/**
 * Tear down an aborted archive so it releases its resources. `abort()` alone
 * is not enough; it kills the queue but leaves any in-flight entry paused,
 * holding its source stream open forever #284
 */
function teardownArchive (archive: Archiver, res: Response) {
  archive.abort()
  archive.unpipe(res)
  res.destroy()
  archive.resume()
}

/**
 * Fetch one asset's response headers from Immich, retried on transient
 * failure. The body is left unread for the caller to pipe.
 *
 * Returns the fetched asset on success, a wrapped Failure on error, or null
 * if the download was aborted before we got an answer.
 */
async function fetchOne (share: SharedLink, asset: Asset, position: AssetPosition | undefined, signal: AbortSignal): Promise<FetchOutcome> {
  if (signal.aborted) return null

  const endpoint = resolveDownloadEndpoint(asset, share.allowDownload !== false)
  const url = assetFetchUrl(asset, endpoint.subpath, endpoint.sizeQueryParam)

  const fetched = await fetchHeadersWithRetry(url, MAX_ATTEMPTS, HEADER_TIMEOUT_MS, signal, asset)
  if (fetched === null) return null
  if ('failure' in fetched) return { failure: { ...fetched.failure, asset, url } }

  // Album "grid" assets (timeline-sourced) lack originalFileName/Mime, so
  // getFilename would fall back to an id-based name. The `/original` response
  // carries the real name in Content-Disposition and the mime in Content-Type,
  // so recover them from the headers we already fetched - no extra calls.
  const namedAsset = asset.originalFileName ? asset : enrichFromHeaders(asset, fetched.response)

  return { response: fetched.response, asset: namedAsset, endpoint, servedMime: servedMimeFrom(endpoint.subpath, fetched.response), url, position }
}

type HeaderFetchOutcome =
  | { response: globalThis.Response }
  | { failure: { status?: number, error?: unknown } }
  | null

/**
 * GET `url` until we have response headers or run out of attempts. Retries
 * use linear backoff to avoid hammering a struggling upstream.
 *
 * AbortController + clearable timer (rather than `AbortSignal.timeout`)
 * because the signal we pass to fetch stays bound to the response body - if
 * the timeout fires after headers arrive but while the body is still
 * streaming, the body read errors out. We clear the header timer as soon
 * as we have a response.
 *
 * The download-wide `signal` is combined into the fetch signal so that an
 * aborted download (asset failure or client disconnect) cancels the header
 * wait and any in-flight body stream immediately.
 */
async function fetchHeadersWithRetry (
  url: string,
  maxAttempts: number,
  headerTimeoutMs: number,
  signal: AbortSignal,
  asset: Asset
): Promise<HeaderFetchOutcome> {
  let lastStatus: number | undefined
  let lastError: unknown
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal.aborted) return null
    const controller = new AbortController()
    const headerTimer = setTimeout(() => controller.abort(new Error(`No response headers within ${headerTimeoutMs}ms`)), headerTimeoutMs)
    try {
      // Inside the try: logging in again can fail too, once the token has expired
      const headers = { ...FILE_REQUEST_HEADERS, ...await authHeadersForAsset(asset) }
      const data = await fetch(url, { signal: AbortSignal.any([controller.signal, signal]), headers })
      clearTimeout(headerTimer)
      if (data.ok && isFileResponse(data)) return { response: data }
      await data.body?.cancel()
      lastStatus = data.ok ? undefined : data.status
      lastError = data.ok ? new Error('a ' + data.headers.get('content-type') + ' page came back') : undefined
    } catch (e) {
      clearTimeout(headerTimer)
      lastError = e
      lastStatus = undefined
    }
    if (attempt < maxAttempts && !signal.aborted) {
      const reason = lastStatus !== undefined
        ? `HTTP ${lastStatus}`
        : (lastError instanceof Error ? lastError.message : String(lastError))
      log.debug(`Retrying asset ${asset.id} (attempt ${attempt + 1}/${maxAttempts}) after ${reason}`)
      await new Promise(resolve => setTimeout(resolve, 500 * attempt))
    }
  }
  return { failure: { status: lastStatus, error: lastError } }
}
