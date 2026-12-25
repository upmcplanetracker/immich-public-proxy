import cookieSession from 'cookie-session'
import { createHash } from 'crypto'
import { NextFunction, Request, Response } from 'express-serve-static-core'
import { decrypt, encrypt, sessionKey } from './encrypt'
import { isKey } from './immich/client'
import { fetchSharedLink, slugLinksDisabled } from './immich/share'
import { countMetric } from './metrics'
import { KeyType } from './types'
import { log } from './utils/log'
import { getConfigOption, getNumericConfigOption } from './config/access'
import { addressBucket } from './utils/clientAddress'
import { FailureLimiter } from './utils/failureLimiter'
import { limitedShareLookup, refuseShareLookup } from './utils/shareLookupLimit'
import { maskKey } from './utils/mask'
import { toString } from './utils/text'

// Extend the Request type with a `password` property
declare module 'express-serve-static-core' {
  interface Request {
    password?: string;
  }
}

/** How long an unlock lasts before the visitor has to enter the password again. */
const UNLOCK_TTL_MS = 60 * 60 * 1000

/** Longest cookie value to send; browsers drop a cookie over 4 KB. */
const MAX_COOKIE_LENGTH = 4000

/** Longest password the unlock form accepts; anything longer is not a share password. */
const MAX_PASSWORD_LENGTH = 1024

/** Cookie name and path for one app's session. */
export interface SessionOptions {
  /**
   * Each app on a host needs its own name: the secret is random per process,
   * so a shared name makes each app's failed signature check expire the
   * other's cookie, which locks every share the visitor unlocked there.
   */
  name: string
  /** Defaults to `/`. Left unset, browsers would scope the cookie to the request's directory. */
  path?: string
}

/**
 * Cookie-session middleware holding the encrypted share passwords. The
 * signing secret is random per process, so a restart signs every visitor out,
 * unless `IPP_SESSION_SECRET` is set.
 *
 * The cookie is marked `Secure` whenever the request arrived over HTTPS
 * (directly, or per `X-Forwarded-Proto` from a proxy `IPP_TRUST_PROXY`
 * trusts), unless `IPP_COOKIE_SECURE=false`.
 */
export function sessionMiddleware ({ name, path = '/' }: SessionOptions) {
  const session = cookieSession({
    name,
    path,
    httpOnly: true,
    sameSite: 'lax',
    secret: sessionKey('cookie ' + name).toString('base64url')
  })
  const secureMode = getConfigOption('ipp.cookieSecure', 'auto')
  return (req: Request, res: Response, next: NextFunction) => {
    session(req as never, res as never, (err?: unknown) => {
      if (err) return next(err)
      if (secureMode !== 'false' && req.secure && req.sessionOptions) req.sessionOptions.secure = true
      next()
    })
  }
}

/** A decrypted unlock entry, or undefined when the entry is missing, tampered with or expired. */
function readUnlock (entry: unknown, now = Date.now()): Unlock | undefined {
  if (!entry || typeof entry !== 'object') return undefined
  const { iv, cr, tag } = entry as Record<string, unknown>
  try {
    const payload = JSON.parse(decrypt({ iv: toString(iv), cr: toString(cr), tag: toString(tag) }))
    if (typeof payload?.password === 'string' && typeof payload.expires === 'number' && payload.expires > now) {
      return { password: payload.password, expires: payload.expires }
    }
  } catch (e) { }
  return undefined
}

/**
 * Middleware to decode the encrypted data stored in the session cookie.
 * Only passwords that Immich accepted at unlock time are ever stored, so a
 * password here was right when it was stored.
 */
export function decodeCookie (req: Request, _res: Response, next: NextFunction) {
  const shareKey = req.params.key
  if (typeof shareKey === 'string' && shareKey) {
    const unlock = unlockFor(req.session, shareKey)
    if (unlock) req.password = unlock.password
  }
  next()
}

interface Unlock { password: string, expires: number }

/** What the session holds: each distinct password once, and which shares it opens, oldest first. */
interface Unlocks {
  passwords: Array<Unlock | undefined>
  /** [share, index into `passwords`] */
  shares: Array<[string, number]>
}

/**
 * A share's name in the session. Short, so that many fit. If two ever shared
 * one, Immich would refuse the wrong password and the visitor be asked again.
 */
function shareId (key: string): string {
  return createHash('sha256').update(key).digest('base64url').slice(0, 8)
}

function loadUnlocks (session: Record<string, unknown> | null | undefined): Unlocks {
  const now = Date.now()
  const passwords = Array.isArray(session?.p) ? session.p.map(entry => readUnlock(entry, now)) : []
  const shares = Array.isArray(session?.s)
    ? session.s.filter((entry): entry is [string, number] => Array.isArray(entry) && typeof entry[0] === 'string' && !!passwords[entry[1]])
    : []
  return { passwords, shares }
}

function unlockFor (session: Record<string, unknown> | null | undefined, key: string): Unlock | undefined {
  const { passwords, shares } = loadUnlocks(session)
  const id = shareId(key)
  const share = shares.find(([name]) => name === id)
  return share && passwords[share[1]]
}

/**
 * Write the unlocks back, without the passwords no share uses any more, and
 * the oldest shares only as far as the cookie has room. A browser drops one
 * over 4 KB outright, which would lock every share again.
 */
function saveUnlocks (session: Record<string, unknown>, { passwords, shares }: Unlocks) {
  // Encrypted once: each encryption differs, and the loop only leaves some out
  const encrypted = passwords.map(unlock => unlock && encrypt(JSON.stringify(unlock)))
  for (const name of Object.keys(session)) delete session[name]
  for (let left = shares; ; left = left.slice(1)) {
    const used = [...new Set(left.map(([, index]) => index))]
    session.p = used.map(index => encrypted[index])
    session.s = left.map(([id, index]) => [id, used.indexOf(index)])
    // cookie-session stores the session as base64-encoded JSON
    const cookieLength = Math.ceil(Buffer.byteLength(JSON.stringify(session)) / 3) * 4
    if (cookieLength <= MAX_COOKIE_LENGTH || left.length <= 1) return
  }
}

/** Point `key` at a password, as the newest share. */
function assign (unlocks: Unlocks, key: string, index: number) {
  const id = shareId(key)
  unlocks.shares = [...unlocks.shares.filter(([name]) => name !== id), [id, index]]
}

/**
 * Store a verified share password in the session cookie as an encrypted
 * payload which expires in 1 hour. After that time, the visitor will need to
 * provide the password again. Shares with the same password use one entry, so
 * dozens fit, and entering it again renews it for all of them.
 *
 * The data is encrypted/decrypted on the server as a db-less way of
 * managing user session data. The data is provided to the server by the
 * user's browser in its encrypted state.
 */
export function storeUnlock (req: Request, key: string, password: string) {
  if (!req.session) return
  const unlocks = loadUnlocks(req.session)
  let index = unlocks.passwords.findIndex(unlock => unlock?.password === password)
  if (index === -1) index = unlocks.passwords.length
  unlocks.passwords[index] = { password, expires: Date.now() + UNLOCK_TTL_MS }
  assign(unlocks, key, index)
  saveUnlocks(req.session, unlocks)
}

/**
 * Give `toKey` the same unlock as `fromKey`. Both use one entry, so a second
 * key can't outlive the unlock it came from.
 */
export function copyUnlock (req: Request, fromKey: string, toKey: string) {
  if (fromKey === toKey || !req.session) return
  const unlocks = loadUnlocks(req.session)
  const indexOf = (key: string) => unlocks.shares.find(([id]) => id === shareId(key))?.[1]
  const index = indexOf(fromKey)
  if (index === undefined || indexOf(toKey) === index) return
  assign(unlocks, toKey, index)
  saveUnlocks(req.session, unlocks)
}

/*
  Wrong-password limits. A password reaches the cookie only through
  unlockHandler, which first has Immich check it, so every guess is counted
  here and nowhere else can be used to test one. Two limits apply:

    per visitor   IPP_PASSWORD_MAX_ATTEMPTS per IP (IPv6: per /64) per share
    per share     IPP_PASSWORD_MAX_ATTEMPTS_PER_SHARE from all visitors together,
                  so guessing from many addresses doesn't multiply the budget

  Both count within IPP_PASSWORD_LOCKOUT_MINUTES from the first failure. A guess
  is counted before Immich is asked and taken back if it was right, so guesses
  sent at the same moment can't all pass the check before the first is counted.
*/
const lockoutMs = () => getNumericConfigOption('ipp.passwordLockoutMinutes', 15) * 60_000
const visitorFailures = new FailureLimiter(() => getNumericConfigOption('ipp.passwordMaxAttempts', 10), lockoutMs)
const shareFailures = new FailureLimiter(() => getNumericConfigOption('ipp.passwordMaxAttemptsPerShare', 50), lockoutMs)

/**
 * What the limits count a share as. Immich finds a key by its bytes, which many
 * spellings decode to: the last base64url character has unused bits, and in the
 * 100-character hex form each letter can be either case. Counted as written,
 * each spelling would get attempts of its own (upstream's GHSA-mjj4-p2jx-fmg2).
 * A slug is matched exactly. Hashed, so a long key takes no more memory.
 */
function countedShare (key: string, keyType: KeyType): string {
  const share = keyType === KeyType.key ? Buffer.from(key, key.length === 100 ? 'hex' : 'base64url').toString('hex') : key
  return createHash('sha256').update(JSON.stringify([keyType, share])).digest('base64')
}

/** One guess at a share's password, counted against both limits as soon as it is made. */
class Guess {
  private readonly share: string
  private readonly visitor: string
  private visitorReached = false
  private shareReached = false

  constructor (private readonly req: Request, private readonly key: string, keyType: KeyType) {
    this.share = countedShare(key, keyType)
    this.visitor = addressBucket(req.ip) + ' ' + this.share
  }

  /** Seconds until this visitor may try again, or 0. */
  wait (): number {
    return Math.max(visitorFailures.retryAfter(this.visitor), shareFailures.retryAfter(this.share))
  }

  count (): void {
    this.visitorReached = visitorFailures.fail(this.visitor)
    this.shareReached = shareFailures.fail(this.share)
  }

  /** It was not a wrong password after all. */
  takeBack (): void {
    visitorFailures.undo(this.visitor)
    shareFailures.undo(this.share)
  }

  /** It was right, which also clears the visitor's earlier typos. */
  accept (): void {
    visitorFailures.reset(this.visitor)
    shareFailures.undo(this.share)
  }

  /** It was wrong: log it, and any limit it reached. */
  logWrong (): void {
    logWrongPassword(this.req, this.key, this.visitorReached, this.shareReached)
  }
}

function logWrongPassword (req: Request, key: string, visitorReached: boolean, shareReached: boolean) {
  const from = req.ip || 'unknown'
  const shareLog = log.child('share')
  shareLog.warn('Invalid password for share ' + maskKey(key) + ' from ' + from)
  countMetric('ipp_wrong_passwords_total')
  const minutes = getNumericConfigOption('ipp.passwordLockoutMinutes', 15)
  if (visitorReached) {
    countMetric('ipp_lockouts_total', 'password_visitor')
    shareLog.warn('Too many wrong passwords for share ' + maskKey(key) + ' from ' + addressBucket(req.ip) + '; unlocking refused for ' + minutes + ' min')
  }
  if (shareReached) {
    countMetric('ipp_lockouts_total', 'password_share')
    shareLog.warn('Too many wrong passwords for share ' + maskKey(key) + ' from all visitors; unlocking refused for everyone for ' + minutes + ' min')
  }
}

/**
 * Receive an unlock request from the password page (`POST <basePath>/share/unlock`),
 * with a JSON body `{ key, password, type }` where `type` is the URL form the
 * page was opened by: `share` (the default) or `s` for a slug.
 *
 * The password is checked with Immich before anything is stored:
 *
 *   200  accepted; the encrypted unlock is in the session cookie
 *   400  malformed body
 *   401  Immich refused the password (counted against the limits)
 *   404  no such share, or slug links are off
 *   429  locked out; `Retry-After` says for how long
 *   503  Immich could not be asked
 */
export async function unlockHandler (req: Request, res: Response): Promise<void> {
  const { key, password, type } = req.body ?? {}
  const keyType = type === 's' ? KeyType.slug : KeyType.key
  if (typeof key !== 'string' || !isKey(key, keyType) || typeof password !== 'string' || !password ||
    password.length > MAX_PASSWORD_LENGTH || (type !== undefined && type !== 'share' && type !== 's')) {
    res.status(400).send()
    return
  }
  if (slugLinksDisabled(keyType)) {
    res.status(404).send()
    return
  }

  const guess = new Guess(req, key, keyType)
  const wait = guess.wait()
  if (wait > 0) {
    log.child('share').debug('Refused unlock for share ' + maskKey(key) + ' from ' + (req.ip || 'unknown') + ': locked out for ' + wait + ' s')
    res.set('Retry-After', String(wait))
    res.status(429).send()
    return
  }

  guess.count()
  let lookup
  try {
    lookup = await limitedShareLookup(req, key, keyType, () => fetchSharedLink(key, keyType, password))
  } catch (e) {
    guess.takeBack()
    log.child('share').error('Could not check a password for share ' + maskKey(key) + ' with Immich', e)
    countMetric('ipp_immich_unavailable_total')
    res.status(503).send()
    return
  }
  if (lookup.retryAfter !== undefined) {
    guess.takeBack()
    refuseShareLookup(res, lookup.retryAfter)
    return
  }
  if (!lookup.share.valid) {
    guess.takeBack()
    res.status(404).send()
    return
  }
  if (lookup.share.passwordRequired) {
    guess.logWrong()
    res.status(401).send()
    return
  }
  guess.accept()
  storeUnlock(req, key, password)
  res.send()
}

/**
 * A password stored at unlock time is no longer accepted (the owner changed
 * it). Answer 401 and delete the session entry, so the visitor is asked
 * again. The caller still renders the password page. Counted like any wrong
 * password, so this path can't be used to test guesses either.
 */
export function invalidPasswordResponse (req: Request, res: Response, key: string, keyType: KeyType = KeyType.key) {
  const guess = new Guess(req, key, keyType)
  guess.count()
  guess.logWrong()
  res.status(401)
  if (!req.session) return
  const unlocks = loadUnlocks(req.session)
  unlocks.shares = unlocks.shares.filter(([id]) => id !== shareId(key))
  saveUnlocks(req.session, unlocks)
}
