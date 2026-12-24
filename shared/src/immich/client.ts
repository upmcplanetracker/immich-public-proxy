import { ImmichVersion, KeyType } from '../types'
import { describeError, log as rootLog } from '../utils/log'

const log = rootLog.child('immich')

export interface RequestOptions {
  /** Extra attempts after a connection failure (never after an HTTP status). Default 2, GET only. */
  retries?: number
}

/**
 * Immich could not be asked, or its answer cannot be used: no connection, a
 * timeout, a 5xx, or a body that is not what the endpoint returns. It says
 * nothing about the share, so it must never be read as "no such share" or
 * "wrong password". `errorHandler` answers it with a 503.
 */
export class ImmichUnavailableError extends Error {
  readonly cause?: unknown
  constructor (message: string, cause?: unknown) {
    super(message)
    this.name = 'ImmichUnavailableError'
    this.cause = cause
  }
}

/** How long Immich may take to start answering a file request. Generous, for an original on a disk that has to spin up. */
const HEADER_TIMEOUT_MS = 60_000
/** How long an API call may take in total, body included. */
const API_TIMEOUT_MS = 30_000

/** Pauses before each retry of a failed request; the last value repeats. */
const RETRY_DELAYS_MS = [300, 1000]
/** Startup wait: first pause, doubling up to the cap, until Immich answers. */
const STARTUP_FIRST_DELAY_MS = 2000
const STARTUP_MAX_DELAY_MS = 30_000

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/**
 * Last known reachability, so a long outage logs its start and end once
 * instead of three lines per visitor request. Undefined until the first call.
 */
let immichReachable: boolean | undefined

/** Whether Immich answered the last time it was asked, or undefined before the first time. */
export function isImmichReachable (): boolean | undefined {
  return immichReachable
}

/** Node's fetch hides the real reason (ECONNREFUSED, ENOTFOUND...) in `cause`. */
function errorCode (e: unknown): string | undefined {
  const cause = (e as { cause?: { code?: unknown } } | undefined)?.cause
  const code = cause?.code ?? (e as { code?: unknown } | undefined)?.code
  return typeof code === 'string' ? code : undefined
}

/** A timeout or caller-set abort is a deliberate cut-off, not a flaky connection. */
function isAbort (e: unknown): boolean {
  const name = (e as { name?: string } | undefined)?.name
  return name === 'AbortError' || name === 'TimeoutError'
}

/** One-line explanation of a failed connection, chosen by the error code. */
export function connectionHint (e: unknown): string {
  switch (errorCode(e)) {
    case 'ECONNREFUSED':
      return 'Connection refused: nothing is listening on that host and port. Immich may still be starting; otherwise check IMMICH_URL.'
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return 'Host name lookup failed. Check the host in IMMICH_URL and the container\'s DNS.'
    case 'ETIMEDOUT':
    case 'UND_ERR_CONNECT_TIMEOUT':
      return 'Connection timed out. Check the network path and firewall between IPP and Immich.'
    default:
      return 'Check that Immich is running and IMMICH_URL is correct.'
  }
}

/**
 * Command to run inside the container to test Immich through Node itself, the
 * same resolver IPP uses. The images ship no curl, so Node is the test.
 */
function nodeCheckCommand (): string {
  return `node -e "fetch('${apiUrl()}/server/ping').then(r => r.text()).then(console.log).catch(console.error)"`
}

/** Record that Immich answered; announces the end of an outage once. */
function noteReachable (attempts = 1): void {
  if (immichReachable === false) {
    log.info('Immich is reachable again' + (attempts > 1 ? ' (answered on attempt ' + attempts + ')' : ''))
  }
  immichReachable = true
}

/** Record a failure; the first one of an outage gets the full explanation. */
function noteUnreachable (e: unknown): void {
  if (immichReachable !== false) {
    log.error('Unable to reach Immich at ' + apiUrl(), e)
    log.error(connectionHint(e))
    if (errorCode(e) === 'ENOTFOUND' || errorCode(e) === 'EAI_AGAIN') {
      log.error('To test from inside the container, this should print JSON: ' + nodeCheckCommand())
    }
  } else {
    log.error('Immich is still unreachable', e)
  }
  immichReachable = false
}

/**
 * Make a request to Immich API. We're not using the SDK to limit
 * the possible attack surface of this app.
 *
 * A GET that fails to connect (Immich restarting, a brief network drop) is
 * retried up to `opts.retries` times with a short pause, logging each retry
 * and the recovery. An HTTP status from Immich is never retried.
 */
export async function request (endpoint: string, init?: RequestInit, opts: RequestOptions = {}) {
  const path = endpoint.split('?')[0]
  const method = (init?.method || 'GET').toUpperCase()
  const retries = method === 'GET' ? (opts.retries ?? RETRY_DELAYS_MS.length) : 0
  for (let attempt = 0; ; attempt++) {
    let res: Response
    try {
      res = await fetch(apiUrl() + endpoint, init)
    } catch (e) {
      if (attempt < retries && !isAbort(e)) {
        const delay = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]
        log.warn('GET ' + path + ' failed (' + describeError(e) + '); retry ' + (attempt + 1) + ' of ' + retries + ' in ' + delay + ' ms')
        await sleep(delay)
        continue
      }
      noteUnreachable(e)
      return
    }
    // A proxy in front of Immich answering for it is not Immich answering
    if (isGatewayError(res.status)) noteUnreachable(new Error('Immich answered ' + res.status))
    else noteReachable(attempt + 1)
    log.trace(method + ' ' + path + ' -> ' + res.status)
    if (res.status === 200) {
      const contentType = res.headers.get('Content-Type') || ''
      if (contentType.includes('application/json')) {
        return res.json()
      } else {
        return res
      }
    }
    log.warn('Immich answered ' + res.status + ' for ' + path)
    try {
      log.debug('Immich response body: ' + (await res.text()).slice(0, 500))
    } catch { /* body unreadable; the status was already logged */ }
    return
  }
}

/** Statuses a proxy in front of Immich sends while Immich restarts. */
export const isGatewayError = (status: number) => status === 502 || status === 503 || status === 504

/** Whether a status says Immich is in trouble or busy, rather than answering the question. */
export function isImmichTrouble (status: number): boolean {
  return status >= 500 || status === 408 || status === 429
}

/**
 * `fetch` for Immich with a limit on the wait for response headers; the body
 * may then take as long as it needs. A GET that fails to connect, or gets a
 * gateway error, is retried as in `request`: nothing has reached the visitor
 * yet, and after Immich restarts every pooled connection fails once.
 *
 * Rejects with `ImmichUnavailableError`, except when `init.signal` fired: that
 * is the caller's own abort, and is passed on as it is.
 */
export async function fetchImmich (url: string, init: RequestInit = {}, timeoutMs = HEADER_TIMEOUT_MS): Promise<Response> {
  const retries = (init.method || 'GET').toUpperCase() === 'GET' ? RETRY_DELAYS_MS.length : 0
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('No response headers within ' + timeoutMs / 1000 + ' s')), timeoutMs)
    const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal
    try {
      const res = await fetch(url, { ...init, signal })
      if (attempt < retries && isGatewayError(res.status)) {
        await res.body?.cancel().catch(() => {})
      } else {
        if (isGatewayError(res.status)) noteUnreachable(new Error('Immich answered ' + res.status))
        else noteReachable(attempt + 1)
        return res
      }
    } catch (e) {
      if (init.signal?.aborted) throw e
      if (attempt >= retries || controller.signal.aborted) {
        noteUnreachable(e)
        throw new ImmichUnavailableError('Could not reach Immich', e)
      }
      log.debug('Request to Immich failed, retrying', e)
    } finally {
      clearTimeout(timer)
    }
    await sleep(RETRY_DELAYS_MS[attempt])
  }
}

/**
 * One JSON call to Immich, with a limit on the whole exchange. `body` is
 * undefined when the answer is not JSON; the caller decides what that means.
 * Rejects with `ImmichUnavailableError` when there is no complete answer.
 */
export async function fetchImmichJson (url: string, init: RequestInit = {}): Promise<{ status: number, body: unknown, headers: Headers }> {
  const signal = AbortSignal.timeout(API_TIMEOUT_MS)
  try {
    const res = await fetchImmich(url, { ...init, signal })
    if (!(res.headers.get('Content-Type') || '').toLowerCase().includes('application/json')) {
      await res.body?.cancel().catch(() => {})
      return { status: res.status, body: undefined, headers: res.headers }
    }
    return { status: res.status, body: await res.json(), headers: res.headers }
  } catch (e) {
    if (e instanceof ImmichUnavailableError) throw e
    throw new ImmichUnavailableError('Incomplete answer from Immich', e)
  }
}

export function apiUrl () {
  return (process.env.IMMICH_URL || '').trim().replace(/\/*$/, '') + '/api'
}

/**
 * What is wrong with `IMMICH_URL`, or undefined when it is usable. The value
 * is never included, because it may carry credentials.
 */
export function immichUrlProblem (raw = process.env.IMMICH_URL): string | undefined {
  const value = (raw || '').trim()
  if (!value) return 'IMMICH_URL is not set'
  if (/^["']|["']$/.test(value)) return 'IMMICH_URL has quotes around it; Podman and Docker env files are read literally, so remove them'
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return 'IMMICH_URL is not a URL; expected something like http://immich_server:2283'
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'IMMICH_URL must start with http:// or https://'
  if (url.username || url.password) return 'IMMICH_URL contains a user name or password, which requests cannot carry'
  if (url.search || url.hash) return 'IMMICH_URL must not have a query string or fragment'
  if (/\/api\/*$/.test(url.pathname)) return 'IMMICH_URL ends in /api, which is added automatically; remove it'
  return undefined
}

/**
 * Build safely-encoded URL string.
 */
export function buildUrl (baseUrl: string, params: { [key: string]: string | undefined } = {}) {
  // Remove empty properties
  params = Object.fromEntries(Object.entries(params).filter(([_, value]) => !!value))
  let query = ''
  // Safely encode query parameters
  if (Object.entries(params).length) {
    query = '?' + (new URLSearchParams(params as {
      [key: string]: string
    })).toString()
  }
  return baseUrl + query
}

/**
 * Check if a provided ID matches the Immich ID format
 */
export function isId (id: string) {
  return !!id.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
}

/** Longest slug looked up. Immich sets no limit; a key in the session cookie and the caches needs one. */
const MAX_SLUG_LENGTH = 512

/**
 * Whether a key or slug is one Immich could have issued. Keys are base64url;
 * an owner may put any characters in a slug, spaces and accents included.
 */
export function isKey (key: string, keyType: KeyType = KeyType.key) {
  return keyType === KeyType.slug ? key.length > 0 && key.length <= MAX_SLUG_LENGTH : /^[\w-]+$/.test(key)
}

/**
 * Map the URL path prefix (`share` or `s`) to the corresponding `KeyType`.
 */
export function getKeyTypeFromShare (shareType: string) {
  return shareType === 's' ? KeyType.slug : KeyType.key
}

/**
 * Reachability ping for the `/share/healthcheck` route.
 *
 * Capped at 3 s so a slow Immich fails the healthcheck instead of hanging it.
 * `healthcheck.ts` gives the app 4 s inside Docker's 5 s timeout.
 *
 * Only Immich's own `pong` passes: a proxy or login page at that address can
 * answer 200 to anything, and no photo would load behind a green healthcheck.
 */
export async function accessible (): Promise<boolean> {
  try {
    const res = await fetch(apiUrl() + '/server/ping', { signal: AbortSignal.timeout(3000) })
    const body = await res.text()
    if (res.status === 200 && isPong(body)) {
      noteReachable()
      return true
    }
    noteUnreachable(new Error(res.status === 200 ? 'something other than Immich answered /server/ping' : 'Immich answered ' + res.status))
  } catch (e) {
    noteUnreachable(e)
  }
  return false
}

function isPong (body: string): boolean {
  try {
    return JSON.parse(body)?.res === 'pong'
  } catch {
    return false
  }
}

// Minimum Immich server version IPP is compatible with
export const MIN_IMMICH_VERSION: ImmichVersion = { major: 3, minor: 0, patch: 0 }

/** Older major versions still work, but are worth updating from. */
const RECOMMENDED_IMMICH_MAJOR = 4

/** A suggestion to update for an Immich that works but is behind, or undefined. */
export function immichUpdateNote (version: Pick<ImmichVersion, 'major'>): string | undefined {
  return version.major < RECOMMENDED_IMMICH_MAJOR
    ? 'Immich is older than ' + RECOMMENDED_IMMICH_MAJOR + '.0. It still works here, but consider updating it.'
    : undefined
}

const formatVersion = (v: ImmichVersion) => `${v.major}.${v.minor}.${v.patch}`

/**
 * Fetch the Immich server version from the public `/server/version` endpoint
 * (no auth required). Returns null if Immich is unreachable or the response
 * isn't the expected `{ major, minor, patch }` shape.
 */
export async function getImmichVersion (): Promise<ImmichVersion | null> {
  return parseVersion(await request('/server/version'))
}

/** Pick `{ major, minor, patch }` out of a `/server/version` body, or null if it isn't that shape. */
function parseVersion (body: { major?: unknown, minor?: unknown, patch?: unknown } | null | undefined): ImmichVersion | null {
  if (body && typeof body.major === 'number' && typeof body.minor === 'number' && typeof body.patch === 'number') {
    return { major: body.major, minor: body.minor, patch: body.patch }
  }
  return null
}

/**
 * True if `version` is at least MIN_IMMICH_VERSION. A prerelease of the
 * minimum version (e.g. 3.0.0-beta) counts as supported.
 */
export function isImmichVersionSupported (version: ImmichVersion): boolean {
  if (version.major !== MIN_IMMICH_VERSION.major) return version.major > MIN_IMMICH_VERSION.major
  if (version.minor !== MIN_IMMICH_VERSION.minor) return version.minor > MIN_IMMICH_VERSION.minor
  return version.patch >= MIN_IMMICH_VERSION.patch
}

/**
 * Startup guard. Waits for Immich to answer `/server/version`, retrying with
 * a growing pause (2 s, 4 s ... capped at 30 s) for as long as it takes, so
 * a host reboot where IPP comes up before Immich ends in a logged
 * "Connected" line instead of silence. Every failed attempt is logged with
 * the reason. IPP keeps serving meanwhile; this never blocks listening.
 *
 * If the server is confirmed older than IPP supports, log and exit rather
 * than silently serving broken album shares. A definite answer that isn't
 * usable (a 4xx, or a body without a version) is warned about once and the
 * wait ends, since more retries would not change it. Connection errors and
 * 5xx answers (a proxy in front of Immich that is up before Immich is) keep
 * retrying.
 */
export async function enforceMinimumImmichVersion (): Promise<void> {
  const started = Date.now()
  let delay = STARTUP_FIRST_DELAY_MS
  for (let attempt = 1; ; attempt++) {
    let failure: string
    try {
      const res = await fetch(apiUrl() + '/server/version', { signal: AbortSignal.timeout(5000) })
      if (res.status === 200) {
        const version = parseVersion(await res.json().catch(() => null))
        if (!version) {
          log.warn('Immich answered /server/version with an unexpected body. Check that IMMICH_URL points at Immich and that it runs ' +
            formatVersion(MIN_IMMICH_VERSION) + ' or newer.')
          return
        }
        if (!isImmichVersionSupported(version)) {
          log.error('FATAL: Immich server is version ' + formatVersion(version) + ', but IPP requires Immich ' + formatVersion(MIN_IMMICH_VERSION) + ' or newer.')
          process.exit(1)
        }
        immichReachable = true // the line below announces it
        const waited = Math.round((Date.now() - started) / 1000)
        log.info('Connected to Immich ' + formatVersion(version) +
          (attempt > 1 ? ' after ' + attempt + ' attempts (' + waited + ' s)' : ''))
        // Shares, photos and uploads need no newer call than the oldest supported version has
        log.info('API set: Immich ' + formatVersion(MIN_IMMICH_VERSION) + ' and newer (the same calls for every supported version)')
        const note = immichUpdateNote(version)
        if (note) log.info(note)
        return
      }
      if (res.status < 500) {
        log.warn('Immich answered ' + res.status + ' for /server/version. Check that IMMICH_URL points at Immich and that it runs ' +
          formatVersion(MIN_IMMICH_VERSION) + ' or newer.')
        return
      }
      failure = 'Immich answered ' + res.status
    } catch (e) {
      failure = describeError(e) + '. ' + connectionHint(e)
      if (errorCode(e) === 'ENOTFOUND' || errorCode(e) === 'EAI_AGAIN') failure += ' Test from inside the container: ' + nodeCheckCommand()
    }
    immichReachable = false
    log.warn('Immich is not ready (attempt ' + attempt + '): ' + failure + ' Retrying in ' + delay / 1000 + ' s.')
    await sleep(delay)
    delay = Math.min(delay * 2, STARTUP_MAX_DELAY_MS)
  }
}
