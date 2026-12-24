import { KeyType, SharedLink, SharedLinkResult } from '../types'
import { getConfigOption } from '../config/access'
import { log as rootLog } from '../utils/log'
import { maskKey } from '../utils/mask'
import { cachedPromise, TtlLruCache } from '../utils/ttlLruCache'
import { apiUrl, buildUrl, fetchImmichJson, ImmichUnavailableError, isImmichTrouble } from './client'

const log = rootLog.child('immich')

/*
  Immich replaced the deprecated `?password=...` query-param auth for shared
  links with `POST /shared-links/login`, which returns an
  `immich_shared_link_token` cookie used on subsequent calls. This cache holds
  one such token per (keyType, key, password) so the gallery's many asset
  requests reuse a single login round-trip. Keying by password is load-bearing
  for security: a request without the correct password produces a different
  cache key (often empty) and falls through to a fresh login that Immich will
  reject - IPP never serves cached tokens to unauthenticated visitors.

  The TTL bounds how long a password keeps opening photos after the owner
  changes it: every asset request needs a token, so once this entry expires
  the old password's next login is refused.
*/
const tokenCache = new TtlLruCache<Promise<string | null>>({ ttlMs: 60_000, max: 100 })

/** Whether this is a slug link and the operator has turned slug links off. */
export function slugLinksDisabled (keyType: KeyType): boolean {
  return keyType === KeyType.slug && !getConfigOption('ipp.allowSlugLinks', true)
}

/**
 * Display title for a shared link. Prefers the user-set link description,
 * falls back to the album name (for album shares), or a generic placeholder.
 */
export function title (share: SharedLink): string {
  return share.description || share?.album?.albumName || 'Gallery'
}

/**
 * Fetch and interpret `GET /shared-links/me` for a key. Uncached: each app
 * wraps this with its own cache.
 *
 * On success the link carries `keyType` and `password`, and whatever `assets`
 * Immich sent - an empty array for album shares, which the caller enumerates
 * if it needs them. An expired link or an invalid key is `{ valid: false }`; a
 * 401 for anything other than a bad key is `passwordRequired`.
 *
 * Rejects with `ImmichUnavailableError` when Immich gave no usable answer.
 * `{ valid: false }` counts against the visitor as an unknown link, so an
 * outage must not produce it.
 */
export async function fetchSharedLink (key: string, keyType: KeyType = KeyType.key, password?: string): Promise<SharedLinkResult> {
  const url = buildUrl(apiUrl() + '/shared-links/me', {
    [keyType]: key
  })
  const headers = await authHeaders(keyType, key, password)
  const { status, body, headers: resHeaders } = await fetchImmichJson(url, { headers })
  if (!body || typeof body !== 'object') {
    log.error('Unexpected non-JSON response ' + status + ' (' + (resHeaders.get('Content-Type') || 'no content type') +
      ') from the Immich API at ' + apiUrl() + ' for share ' + maskKey(key) + '. Make sure the container can reach this path.')
    throw new ImmichUnavailableError('Immich answered ' + status + ' without JSON')
  }
  if (status === 401) {
    // Immich returns 401 for both invalid keys and password-protected shares.
    // Check the message to distinguish between the two cases.
    const { message } = body as { message?: unknown }
    if (message === 'Invalid share key' || message === 'Invalid share slug') {
      log.info('Invalid share key ' + maskKey(key))
      return { valid: false }
    }
    // Default: treat as password required (fail-safe)
    return { valid: true, passwordRequired: true }
  }
  if (status !== 200) {
    log.warn('Immich answered ' + status + ' for share ' + maskKey(key))
    log.debug('Immich response body: ' + JSON.stringify(body).slice(0, 500))
    if (isImmichTrouble(status)) throw new ImmichUnavailableError('Immich answered ' + status)
    return { valid: false }
  }

  const link = body as SharedLink
  if (typeof link.key !== 'string' || !link.key) {
    log.error('Immich answered for share ' + maskKey(key) + ' with something that is not a shared link')
    throw new ImmichUnavailableError('Unexpected shared link body')
  }
  if (link.expiresAt) {
    const expires = Date.parse(link.expiresAt)
    // A date that cannot be read closes the share: NaN compares as "not expired"
    if (Number.isNaN(expires)) log.warn('Share ' + maskKey(key) + ' has an unreadable expiry date; treating it as expired')
    if (!(expires > Date.now())) {
      log.info('Expired link ' + maskKey(key))
      return { valid: false }
    }
  }
  if (!Array.isArray(link.assets)) {
    // Defensive guard: Immich should always populate this array
    log.warn('Share ' + maskKey(key) + ' returned no assets array (type ' + link.type + ')')
    link.assets = []
  }
  link.keyType = keyType
  link.password = password
  return { valid: true, link }
}

/**
 * Build the `Cookie` header that authenticates to Immich for a
 * password-protected share. Returns `{}` (no Cookie header) when the share
 * has no password or Immich refused it; in those cases Immich will respond
 * 401 for protected resources, which the caller handles as "password
 * required". Rejects with `ImmichUnavailableError` when Immich can't be asked.
 */
export async function authHeaders (keyType: KeyType, key: string, password?: string): Promise<Record<string, string>> {
  if (!password) return {}
  const token = await getSharedLinkToken(key, password, keyType)
  return token ? { Cookie: `immich_shared_link_token=${token}` } : {}
}

/**
 * Cached login: fetch an `immich_shared_link_token` for the given password,
 * or return null when it is refused. The cache is per (keyType, key, password) so
 * that a request without the correct password can't reuse another visitor's
 * authenticated session. See `tokenCache` doc-comment for the security
 * argument.
 */
function getSharedLinkToken (key: string, password: string, keyType: KeyType): Promise<string | null> {
  // JSON, as a slug can contain a colon
  const cacheKey = JSON.stringify([keyType, key, password])
  // Default eviction (falsy is invalid) drops a null/empty token, so a failed
  // login is never cached.
  return cachedPromise(tokenCache, cacheKey, () => sharedLinkLogin(key, password, keyType))
}

/**
 * `POST /shared-links/login`. Replaces the deprecated `?password=...` query
 * param. Returns the cookie value, or null when Immich refused the password.
 *
 * Any other failure rejects with `ImmichUnavailableError`. Without a token
 * Immich answers "password required", so returning null for an outage would
 * count a right password as a wrong one and lock the visitor out.
 */
async function sharedLinkLogin (key: string, password: string, keyType: KeyType): Promise<string | null> {
  const url = buildUrl(apiUrl() + '/shared-links/login', { [keyType]: key })
  const { status, headers } = await fetchImmichJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
    // Followed, a 301 or 302 turns the POST into a GET and drops the password
    redirect: 'manual'
  })
  if (status >= 400 && !isImmichTrouble(status)) return null
  const match = (headers.get('set-cookie') || '').match(/immich_shared_link_token=([^;,]+)/)
  if (status < 300 && match) return match[1]
  throw new ImmichUnavailableError('Shared link login answered ' + status +
    (status >= 300 && status < 400 ? ', a redirect; set IMMICH_URL to the address it points at' : ' without a token'))
}
