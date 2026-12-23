/*
  What the upload page makes of a reply. Separate from the page code so it can
  be tested: a wrong reading here tells a visitor that a photo was sent when
  it was not, and nothing later would show it.
*/

import type { ChunkedOffsetResponse, ChunkedStartResponse, UploadErrorResponse, UploadResponse } from './upload.js'

/** What a request asked for, and so which body counts as success. */
export type Expected = 'stored' | 'started' | 'chunk'

export type ReplyBody = Partial<UploadResponse & ChunkedStartResponse & ChunkedOffsetResponse>

export type Verdict =
  | { outcome: 'ok', reply: ReplyBody }
  /** Try the same request again; `waitMs` when the server said how long to wait. */
  | { outcome: 'retry', waitMs?: number }
  /** The server no longer has this chunked upload; the file has to start over. */
  | { outcome: 'gone' }
  | { outcome: 'failed', message: string, retryable: boolean }

/** A body as a JSON object, or undefined. A proxy or login page in front of the service can answer with anything. */
function parseBody (text: string): Record<string, unknown> | undefined {
  try {
    const body: unknown = JSON.parse(text)
    return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

function isStored (body: Record<string, unknown>): boolean {
  return body.status === 'created' || body.status === 'duplicate'
}

function isExpected (body: Record<string, unknown> | undefined, expected: Expected): body is Record<string, unknown> {
  if (!body) return false
  if (expected === 'stored') return isStored(body)
  if (expected === 'started') return typeof body.id === 'string' && typeof body.chunkSize === 'number' && body.chunkSize > 0
  return isStored(body) || (typeof body.offset === 'number' && body.offset >= 0)
}

/**
 * Read one reply. Success is the service's own words for it and never a bare
 * 2xx, which a captive portal or an expired proxy login also sends.
 *
 * Sending a file again is safe: Immich recognises one it has by its checksum.
 */
export function readReply (status: number, retryAfter: string | null, text: string, expected: Expected): Verdict {
  const body = parseBody(text)
  const success = status >= 200 && status < 300
  // A 409 to a chunk carries the offset to carry on from
  if ((success || (status === 409 && expected === 'chunk')) && isExpected(body, expected)) return { outcome: 'ok', reply: body as ReplyBody }

  const seconds = Number(retryAfter)
  const waitMs = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined
  const reason = (body as Partial<UploadErrorResponse> | undefined)?.error
  const own = typeof reason === 'string' && reason ? reason : undefined

  if (status === 429) return { outcome: 'retry', waitMs }
  // Our side gave up on a stalled connection
  if (status === 408) return { outcome: 'retry', waitMs }
  // The service or Immich is restarting. A 502 with our own reason is Immich rejecting the file, which costs a full upload to repeat
  if (status === 503 || status === 504 || (status === 502 && !own)) return { outcome: 'retry', waitMs }
  if (status === 404 && expected === 'chunk') return { outcome: 'gone' }

  if (own) return { outcome: 'failed', message: own, retryable: status >= 500 || retryAfter !== null }
  // Not our JSON, so something in front of the upload service answered
  if (status === 413) return { outcome: 'failed', message: 'Too large for this server', retryable: false }
  if (status === 404) return { outcome: 'failed', message: 'This share no longer accepts photos. Reload the page.', retryable: false }
  return { outcome: 'failed', message: 'Could not be sent', retryable: success || status >= 500 }
}
