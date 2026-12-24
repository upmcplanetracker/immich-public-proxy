import {
  AlbumType,
  Asset,
  AssetType,
  KeyType,
  SharedLinkResult,
  addNoStoreHeaders,
  addResponseHeaders,
  apiUrl,
  authHeaders,
  buildUrl,
  cachedPromise,
  copyUnlock,
  fetchImmich,
  fetchImmichJson,
  fetchSharedLink,
  getConfigOption,
  getNumericConfigOption,
  ImmichUnavailableError,
  invalidPasswordResponse,
  isKey,
  log as rootLog,
  logShareView,
  maskKey,
  Password,
  renderPage,
  recordShareMiss,
  refuseShareLookup,
  respondToInvalidRequest,
  shareLookupWait,
  TtlLruCache
} from '@ipp/core'
import { ImageSize, IncomingShareRequest, TimelineBucket, TimelineBucketAssets } from './types'
import { canDownload, requestedFormat, servableAssets } from './share'
import { displayOrder } from './gallery/order'
import { assetBuffer } from './stream/asset'
import { downloadAll, setArchiveHeaders } from './stream/download'
import { withDownloadSlot } from './stream/downloadSlots'

import { gallery } from './gallery/builder'
import { Response } from 'express-serve-static-core'
import { h } from 'preact'

const log = rootLog.child('share')

/*
  In-process cache for share-link lookups. Each direct-asset request (e.g.
  `/share/photo/:key/:id/thumbnail`) re-validates the share by calling
  getShareByKey, which for album shares also enumerates the album's assets
  from Immich's timeline API (1 + N_buckets requests). Without this cache, a
  gallery view of N tiles fans out into N concurrent enumerations against
  Immich and serializes there, pushing per-thumbnail latency into seconds.
  The cache holds Promises (not resolved values) so concurrent cold misses
  coalesce into one upstream call instead of stampeding.

  CAUTION: a cache hit returns the SAME SharedLinkResult reference across
  requests. Callers MUST treat the result (and its `link.assets`) as
  read-only. In-place mutation persists for the cache lifetime and leaks
  across concurrent requests. The assets are sorted into display order here,
  before caching, so no caller needs to sort them; clone before mutating.

  The TTL is `ipp.shareCacheTime`, so it bounds how long a visitor's upload
  takes to reach the gallery. It is read on each `set` because this cache is
  built at import time, before the config is loaded.
*/
const shareCache = new TtlLruCache<Promise<SharedLinkResult>>({
  ttlMs: () => Math.max(1, getNumericConfigOption('ipp.shareCacheTime', 120)) * 1000,
  max: 100
})

/*
  Per-asset detail cache for the lazy album flow. When a `needsDetail` album
  item opens in the lightbox, the `/meta/` route fetches the full asset from
  `GET /assets/:id` for its exif / filename. Paging quickly through a gallery
  (or prefetching neighbours) would otherwise re-fetch the same asset; this
  coalesces repeats. Keyed by (keyType, key, id); holds Promises so concurrent
  opens of the same asset share one upstream call.
*/
const assetDetailCache = new TtlLruCache<Promise<Asset | undefined>>({ ttlMs: 120_000, max: 500 })

/**
 * Handle an incoming request for a shared link `key`. This is the main function which
 * communicates with Immich and returns the output back to the visitor.
 *
 * Possible HTTP responses are:
 *
 * 200 - either a photo gallery or the unlock page.
 * 401 - the visitor provided a password but it was invalid.
 * 404 - any other failed request. Check console.log for details.
 */
export async function handleShareRequest (req: IncomingShareRequest, res: Response) {
  addResponseHeaders(res)

  // Check that the key is a valid format
  if (!isKey(req.key)) {
    respondToInvalidRequest(res, 404, 'Wrong key format ' + maskKey(req.key))
    return
  }

  const wait = shareLookupWait(req.req)
  if (wait > 0) {
    refuseShareLookup(res, wait)
    return
  }

  // Get information about the shared link via Immich API
  const sharedLinkRes = await getShareByKey(req.key, req.password, req.keyType || KeyType.key)
  if (!sharedLinkRes.valid) {
    recordShareMiss(req.req)
    // This isn't a valid request - check the console for more information
    respondToInvalidRequest(res, 404, 'Invalid request')
    return
  }

  // A password is required, but the visitor-provided one doesn't match
  if (sharedLinkRes.passwordRequired && req.password) {
    invalidPasswordResponse(req.req, res, req.key)
  }

  // Don't cache password-protected albums
  if (sharedLinkRes.passwordRequired || req.password) addNoStoreHeaders(res)

  // Password required - show the visitor the password page
  if (sharedLinkRes.passwordRequired) {
    // `req.key` is already sanitised at this point, but it never hurts to be explicit
    const shareKey = req.key.replace(/[^\w-]/g, '')
    logShareView(req.req, 'Password page for', req.key, req.keyType)
    res.send(renderPage(h(Password, {
      shareKey,
      notifyInvalidPassword: !!req.password,
      shareType: req.keyType === KeyType.slug ? 's' : 'share'
    })))
    return
  }

  if (!sharedLinkRes.link) {
    respondToInvalidRequest(res, 404, 'Unknown error with key ' + maskKey(req.key))
    return
  }
  const link = sharedLinkRes.link

  // If this was a password-protected slug link, we need to also store session information for the ID-based key
  if (req.password) copyUnlock(req.req, req.key, link.key)

  // Everything is ok - output the shared link data

  if (req.mode === 'download' && canDownload(link)) {
    const format = requestedFormat(req.req.query?.format)
    if (req.req.method === 'HEAD') {
      // Node drops the body of a HEAD, so building the archive would read the whole share from Immich for nothing
      setArchiveHeaders(res, link, format)
      res.end()
      return
    }
    // Download all assets as one file
    await withDownloadSlot(req.req, res, () => downloadAll(res, link, format))
  } else if (link.assets.length === 1) {
    // This is an individual item (not a gallery)
    logShareView(req.req, 'Viewed', req.key, req.keyType, link)
    const asset = link.assets[0]
    // Photos default to a direct image unless `singleImage` opts into a gallery;
    // videos default to a gallery unless `singleVideo` is explicitly disabled.
    const directImage = asset.type === AssetType.image && !getConfigOption('ipp.gallery.singleImage')
    const directVideo = asset.type === AssetType.video && !getConfigOption('ipp.gallery.singleVideo', true)
    if ((directImage || directVideo) && !req.password) {
      // Output the asset directly rather than a gallery page, unless it's a
      // password-protected link
      await assetBuffer(req, res, link.assets[0], ImageSize.preview, link, directVideo)
    } else {
      // Show a gallery page
      const openItem = getConfigOption('ipp.gallery.singleItemAutoOpen', true) ? 1 : 0
      await gallery(res, link, openItem)
    }
  } else {
    // Multiple images - render as a gallery
    logShareView(req.req, 'Viewed', req.key, req.keyType, link)
    await gallery(res, link)
  }
}

/**
 * Query Immich for the SharedLink metadata for a given key, with a short
 * in-process cache + in-flight de-duplication. See the cache notes at the
 * top of this file for the why.
 *
 * The cache holds the full post-album-enumeration SharedLinkResult, so warm
 * hits skip both the `/shared-links/me` and the timeline round trips.
 * Negative results (`valid: false`) and rejections are dropped from the
 * cache immediately so a transient Immich blip doesn't poison the cache.
 * Rejects with `ImmichUnavailableError` when Immich gave no usable answer.
 */
export function getShareByKey (key: string, password?: string, keyType: KeyType = KeyType.key): Promise<SharedLinkResult> {
  const cacheKey = shareCacheKey(key, keyType, password)
  // A `{ valid: false }` result is a truthy object, so the default eviction
  // rule wouldn't drop it - key off `.valid` explicitly. A password-required
  // result isn't kept either: it is keyed by a password Immich refused, so
  // keeping it only fills the cache with wrong guesses.
  return cachedPromise(shareCache, cacheKey, () => fetchShareByKey(key, password, keyType), (result) => !!result?.valid && !result.passwordRequired)
}

function shareCacheKey (key: string, keyType: KeyType, password?: string): string {
  return `${keyType}:${key}:${password ?? ''}`
}

/**
 * Forget the cached share that `asset` came from. For a zip that failed on a
 * file Immich no longer has: the visitor's next try then gets a current list,
 * not the same failure until `IPP_SHARE_CACHE_TIME` runs out.
 */
export function forgetShareOf (asset: Asset): void {
  shareCache.delete(shareCacheKey(asset.key, asset.keyType, asset.password))
}

/**
 * Underlying fetch for getShareByKey. Always hits Immich; the public
 * getShareByKey wraps this with the cache. Don't call this directly from
 * outside the module - going through getShareByKey is what gives us the
 * coalescing on cold misses.
 */
async function fetchShareByKey (key: string, password?: string, keyType: KeyType = KeyType.key): Promise<SharedLinkResult> {
  const result = await fetchSharedLink(key, keyType, password)
  if (!result.link) return result
  const link = result.link

  // For an album, `/shared-links/me` returns an empty `assets` array
  // (Immich 3.0 dropped album assets from both that response and
  // `AlbumResponseDto`). We enumerate the album's assets from the
  // timeline API instead - the same approach Immich's own web client
  // uses for shared albums. This yields grid-only assets; their full
  // detail (exif, filename) is fetched lazily on lightbox open. The
  // album cover id we need for og:image is already on `link.album`
  // (mapAlbum still returns albumThumbnailAssetId).
  if (link.type === AlbumType.album) {
    if (!link.album?.id) {
      log.warn('Album share ' + maskKey(key) + ' has no album id')
      return {
        valid: false
      }
    }
    link.assets = await fetchAlbumAssets(link.album.id, keyType, key, await authHeaders(keyType, key, password))
  }

  // Drop trashed and locked assets, and any Immich hasn't finished processing
  link.assets = servableAssets(link.assets)
  // Populate the shared assets with the public key/password
  link.assets.forEach(asset => {
    asset.key = key
    asset.keyType = keyType
    asset.password = password
  })
  // The order the gallery shows, which download filenames also number by
  displayOrder(link.assets, link.album?.order)
  return result
}

// Base resolution used to turn an Immich `ratio` (width/height) into concrete
// width/height for layout + lightbox sizing. The justified-rows layout only
// needs the ratio; PhotoSwipe also uses these for its fit/zoom maths, so we
// scale to a realistic preview-sized longest edge rather than `ratio`x1.
const TIMELINE_BASE_EDGE = 1600

/**
 * Turn an Immich timeline `ratio` (width / height, already orientation-aware)
 * into concrete pixel dimensions whose longest edge is TIMELINE_BASE_EDGE.
 */
function ratioToDimensions (ratio: number): { width: number, height: number } {
  if (!ratio || ratio <= 0 || !isFinite(ratio)) {
    return { width: TIMELINE_BASE_EDGE, height: TIMELINE_BASE_EDGE }
  }
  return ratio >= 1
    ? { width: TIMELINE_BASE_EDGE, height: Math.round(TIMELINE_BASE_EDGE / ratio) }
    : { width: Math.round(TIMELINE_BASE_EDGE * ratio), height: TIMELINE_BASE_EDGE }
}

/**
 * Map a columnar `GET /timeline/bucket` response into grid-only `Asset`s.
 * Only the fields needed to render the gallery grid are populated; exif /
 * filename / mime are filled in lazily on lightbox open (`needsDetail`).
 * `key` / `keyType` / `password` are stamped by the caller.
 */
/**
 * Reconstruct an asset's timezone-agnostic local timestamp from its UTC
 * `fileCreatedAt` and `localOffsetHours`. Returns an ISO string whose date /
 * time portion reads as the photographer's local wall-clock (the `Z` suffix is
 * nominal, as with Immich's own `localDateTime`). Undefined if no timestamp.
 */
export function localDateTimeFromOffset (fileCreatedAt?: string, offsetHours?: number): string | undefined {
  if (!fileCreatedAt) return undefined
  // The timeline bucket API serialises fileCreatedAt as a zone-less UTC
  // string ('2024-12-11T07:41:54'). Date.parse treats a zone-less date-time
  // as SERVER-LOCAL time, which would skew every date by the server's UTC
  // offset (e.g. 12h early on a UTC+12 host) - pin it to UTC explicitly.
  const utc = /(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(fileCreatedAt) ? fileCreatedAt : fileCreatedAt + 'Z'
  const local = new Date(Date.parse(utc) + (Number(offsetHours) || 0) * 3600_000)
  // Out of range counts too: toISOString would throw, and one bad date must not cost the album
  return isNaN(local.getTime()) ? undefined : local.toISOString()
}

/** Columns the gallery cannot do without: no `thumbhash` hides every photo, no `isImage` makes each one a video. */
const REQUIRED_COLUMNS: Array<keyof TimelineBucketAssets> = ['id', 'isImage', 'thumbhash']
const OPTIONAL_COLUMNS: Array<keyof TimelineBucketAssets> =
  ['ratio', 'isTrashed', 'fileCreatedAt', 'localOffsetHours', 'livePhotoVideoId', 'visibility']

/**
 * Whether a `/timeline/bucket` body has the columns IPP reads, all of one
 * length. A misaligned column would pair a photo with another one's trashed or
 * locked flag, so the bucket is refused rather than guessed at.
 */
function isUsableBucket (body: unknown): body is TimelineBucketAssets {
  if (!body || typeof body !== 'object') return false
  const columns = body as Record<string, unknown>
  if (!REQUIRED_COLUMNS.every(name => Array.isArray(columns[name]))) return false
  const count = (columns.id as unknown[]).length
  return [...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS]
    .every(name => columns[name] == null || (Array.isArray(columns[name]) && columns[name].length === count))
}

function timelineBucketToAssets (bucket: TimelineBucketAssets): Asset[] {
  const assets: Asset[] = []
  const count = bucket.id.length
  for (let i = 0; i < count; i++) {
    const { width, height } = ratioToDimensions(bucket.ratio?.[i])
    const fileCreatedAt = bucket.fileCreatedAt?.[i]
    assets.push({
      id: bucket.id[i],
      key: '',
      keyType: KeyType.key,
      type: bucket.isImage?.[i] ? AssetType.image : AssetType.video,
      isTrashed: !!bucket.isTrashed?.[i],
      fileCreatedAt,
      // The bucket response has no localDateTime; reconstruct it from the UTC
      // timestamp plus the per-asset offset, matching what Immich's own
      // timeline does when grouping by local day / month.
      localDateTime: localDateTimeFromOffset(fileCreatedAt, bucket.localOffsetHours?.[i]),
      thumbhash: bucket.thumbhash?.[i] || undefined,
      livePhotoVideoId: bucket.livePhotoVideoId?.[i] || undefined,
      visibility: bucket.visibility?.[i],
      width,
      height,
      needsDetail: true
    })
  }
  return assets
}

/**
 * Normalise a `/timeline/buckets` key for the `/timeline/bucket` lookup.
 *
 * Immich lists buckets as bare UTC dates (`2026-06-01`) but matches the
 * lookup by casting the string back to a timestamp in Postgres's session
 * timezone. On a non-UTC database that lands in the previous month and the
 * bucket comes back empty - every album shows zero photos #260. The explicit
 * `T00:00:00.000Z` form is what Immich's web client sends: (immich-app/immich#22672).
 */
export function utcBucketKey (timeBucket: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(timeBucket) ? timeBucket + 'T00:00:00.000Z' : timeBucket
}

/**
 * Enumerate an album's assets via Immich's timeline API, scoped by album id +
 * shared-link key. `GET /timeline/buckets` lists the time buckets (months),
 * then one `GET /timeline/bucket` per bucket returns that bucket's assets in
 * a columnar shape. Request volume is `1 + N_buckets`, not `N_assets`, so it
 * scales flat with album size (a 5000-image album is ~a dozen calls).
 *
 * All-or-nothing: rejects with `ImmichUnavailableError` if the bucket list or
 * any bucket fetch fails, so a partial or empty album is never shown or cached.
 * Returns an empty array only for a genuinely empty album.
 */
async function fetchAlbumAssets (albumId: string, keyType: KeyType, key: string, headers: Record<string, string>): Promise<Asset[]> {
  const buckets = await fetchTimeline('/timeline/buckets', { albumId, [keyType]: key }, headers)
  if (!Array.isArray(buckets)) throw new ImmichUnavailableError('Unexpected timeline bucket list for album ' + albumId)

  const perBucket: Asset[][] = new Array(buckets.length)
  let next = 0
  // A few at a time: an album spanning decades has hundreds of months
  const worker = async () => {
    while (next < buckets.length) {
      const index = next++
      const { timeBucket, count } = (buckets[index] ?? {}) as TimelineBucket
      const body = await fetchTimeline('/timeline/bucket', {
        albumId,
        timeBucket: utcBucketKey(String(timeBucket)),
        [keyType]: key
      }, headers)
      if (!isUsableBucket(body)) throw new ImmichUnavailableError('Unexpected timeline bucket ' + timeBucket + ' for album ' + albumId)
      perBucket[index] = timelineBucketToAssets(body)
      if (perBucket[index].length < count) {
        // Usually a photo removed between the two calls; every time, photos are missing from the gallery
        log.warn('Timeline bucket ' + timeBucket + ' of album ' + albumId + ' has ' + perBucket[index].length + ' of ' + count + ' items')
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(TIMELINE_CONCURRENCY, buckets.length) }, worker))
  return perBucket.flat()
}

/** Timeline buckets requested from Immich at once, per album. */
const TIMELINE_CONCURRENCY = 8

/** One timeline API call; any answer but a 200 with JSON rejects. */
async function fetchTimeline (path: string, params: Record<string, string>, headers: Record<string, string>): Promise<unknown> {
  const { status, body } = await fetchImmichJson(buildUrl(apiUrl() + path, params), { headers })
  if (status !== 200 || body === undefined) {
    log.warn('Failed to fetch ' + path + ' for album ' + params.albumId + ' (status ' + status + ')')
    throw new ImmichUnavailableError('Immich answered ' + status + ' for ' + path)
  }
  return body
}

/**
 * Fetch a single asset's full detail (`GET /assets/:id`) for the lazy album
 * flow, cached + de-duplicated per (keyType, key, id). The `asset` argument
 * supplies the id and the already-stamped key/keyType/password. Returns
 * undefined on any failure.
 */
export function fetchAssetDetail (asset: Asset): Promise<Asset | undefined> {
  const cacheKey = `${asset.keyType}:${asset.key}:${asset.id}`
  return cachedPromise(assetDetailCache, cacheKey, async () => {
    try {
      const { status, body } = await fetchImmichJson(assetFetchUrl(asset, ''), { headers: await authHeadersForAsset(asset) })
      if (status === 200 && body && typeof body === 'object') return body as Asset
      log.warn('No detail for asset ' + asset.id + ' (Immich answered ' + status + ')')
    } catch (e) {
      log.warn('No detail for asset ' + asset.id, e)
    }
    return undefined
  })
}

/**
 * Get the content-type of a video, for the lightbox <video> element. Undefined
 * when Immich can't serve it, so one missing video doesn't break the share #119
 */
export async function getVideoContentType (asset: Asset): Promise<string | undefined> {
  try {
    const res = await fetchImmich(assetFetchUrl(asset, '/video/playback'), { headers: await authHeadersForAsset(asset) }, 10_000)
    // Only the header is needed; an unread body keeps the whole video download open
    await res.body?.cancel()
    return (res.ok && res.headers.get('Content-Type')) || undefined
  } catch (e) {
    log.warn('No content type for video ' + asset.id, e)
    return undefined
  }
}

/**
 * `authHeaders` for an asset whose key/keyType/password are already stamped on
 * it (the common case for share-scoped fetches).
 */
export function authHeadersForAsset (asset: Asset): Promise<Record<string, string>> {
  return authHeaders(asset.keyType || KeyType.key, asset.key, asset.password)
}

/**
 * Build the Immich URL that serves `subpath` for `asset` (e.g. `/original`,
 * `/video/playback`), with the share key and optional `size` query param
 * encoded. `buildUrl` drops the `size` param when it is undefined.
 */
export function assetFetchUrl (asset: Asset, subpath: string, sizeQueryParam?: string): string {
  return buildUrl(apiUrl() + '/assets/' + encodeURIComponent(asset.id) + subpath, {
    [asset.keyType || KeyType.key]: asset.key,
    size: sizeQueryParam
  })
}

/**
 * Return the image data URL for a photo
 */
export function photoUrl (key: string, id: string, size?: ImageSize) {
  const path = ['photo', key, id]
  if (size) path.push(size)
  return buildUrl('/share/' + path.join('/'))
}

/**
 * Return the video data URL for a video
 */
export function videoUrl (key: string, id: string) {
  return buildUrl(`/share/video/${key}/${id}`)
}

/**
 * Coerce an unknown `size` parameter from a URL into a valid ImageSize,
 * defaulting to preview when the input is missing or unrecognised.
 */
export function validateImageSize (size: unknown) {
  if (!size || !Object.values(ImageSize).includes(size as ImageSize)) {
    return ImageSize.preview
  } else {
    return size as ImageSize
  }
}
