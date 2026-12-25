import type { Request, Response } from 'express-serve-static-core'
import { getNumericConfigOption } from '../config/access'
import { addNoStoreHeaders } from '../http'
import { countMetric } from '../metrics'
import { KeyType } from '../types'
import { addressBucket } from './clientAddress'
import { FailureLimiter } from './failureLimiter'
import { log } from './log'

/*
  Unknown share links per visitor. A lookup for a key Immich doesn't know is
  never cached, so without a limit a scanner trying keys makes IPP ask Immich
  once per attempt. Past `IPP_INVALID_SHARE_LIMIT` misses in a minute from
  one address (IPv6: one /64), share lookups from it are refused with 429
  before Immich is asked, until the minute is up. That covers every share,
  known or not, so the limit is set well above what a person mistyping links
  would reach; visitors behind one shared address count together.

  A miss is known only once Immich has answered. So the links an address is
  waiting on count too: sent all at once, thousands of guesses would otherwise
  reach Immich before the first miss was recorded. Requests for the same link
  count as one, as a gallery sends hundreds for its thumbnails.
*/
const WINDOW_MS = 60_000
const misses = new FailureLimiter(() => getNumericConfigOption('ipp.invalidShareLimit', 30), () => WINDOW_MS)

/** Per visitor address, the links being looked up now, with the number of requests waiting for each. */
const pending = new Map<string, Map<string, number>>()

/** How long a visitor waits when the limit is taken up by links Immich has not answered for yet. */
const PENDING_RETRY_SECONDS = 1

/** What `lookUp` found, or the seconds to wait when the visitor is over the limit and it was not called. */
export type LimitedLookup<T> = { retryAfter: number } | { retryAfter?: undefined, share: T }

/**
 * Look up a share for a visitor, within the limit on unknown links. Every
 * lookup that can miss goes through here, so none can go uncounted. Rejects
 * when `lookUp` does; that counts as no miss, as it says nothing of the link.
 */
export async function limitedShareLookup<T extends { valid: boolean }> (
  req: Request, key: string, keyType: KeyType, lookUp: () => Promise<T>
): Promise<LimitedLookup<T>> {
  const bucket = addressBucket(req.ip)
  const wait = misses.retryAfter(bucket)
  if (wait > 0) return { retryAfter: wait }

  const link = JSON.stringify([keyType, key])
  const waiting = pending.get(bucket) ?? new Map<string, number>()
  const limit = getNumericConfigOption('ipp.invalidShareLimit', 30)
  if (limit > 0 && !waiting.has(link) && misses.failures(bucket) + waiting.size >= limit) {
    return { retryAfter: PENDING_RETRY_SECONDS }
  }
  waiting.set(link, (waiting.get(link) ?? 0) + 1)
  pending.set(bucket, waiting)
  try {
    const share = await lookUp()
    if (!share.valid) recordShareMiss(bucket)
    return { share }
  } finally {
    const left = waiting.get(link)! - 1
    if (left > 0) waiting.set(link, left)
    else waiting.delete(link)
    if (!waiting.size) pending.delete(bucket)
  }
}

/** Count a lookup for a share Immich doesn't know. */
function recordShareMiss (bucket: string): void {
  if (misses.fail(bucket)) {
    countMetric('ipp_lockouts_total', 'unknown_links')
    log.child('share').warn('Too many unknown share links from ' + bucket + '; refusing share lookups from it for up to a minute')
  }
}

/** Answer a visitor who is over the limit: 429 with `Retry-After`, never cached. */
export function refuseShareLookup (res: Response, wait: number): void {
  addNoStoreHeaders(res)
  res.set('Retry-After', String(wait))
  res.status(429).send()
}
