import { describe, it, expect } from 'vitest'
import { readReply } from '../src/shared/reply'

const json = JSON.stringify

describe('readReply', () => {
  it('takes only the service\'s own words as success', () => {
    expect(readReply(200, null, json({ status: 'created' }), 'stored')).toMatchObject({ outcome: 'ok', reply: { status: 'created' } })
    expect(readReply(200, null, json({ status: 'duplicate' }), 'stored')).toMatchObject({ outcome: 'ok' })
    // A login page, a captive portal, an empty 204, someone else's JSON
    for (const body of ['<html>Sign in</html>', '', '{}', 'null', '[]', json({ status: 'ok' }), json({ offset: 5 })]) {
      expect(readReply(200, null, body, 'stored'), body).toMatchObject({ outcome: 'failed', retryable: true })
    }
    // 409 means something only to a chunk
    expect(readReply(409, null, json({ status: 'created' }), 'stored').outcome).toBe('failed')
  })

  it('reads the start and chunk replies', () => {
    expect(readReply(200, null, json({ id: 'a', chunkSize: 4 }), 'started')).toMatchObject({ outcome: 'ok', reply: { id: 'a' } })
    expect(readReply(200, null, json({ id: 'a' }), 'started').outcome).toBe('failed')
    expect(readReply(200, null, json({ offset: 0 }), 'chunk')).toMatchObject({ outcome: 'ok', reply: { offset: 0 } })
    expect(readReply(409, null, json({ offset: 4 }), 'chunk')).toMatchObject({ outcome: 'ok', reply: { offset: 4 } })
    expect(readReply(404, null, json({ error: 'Unknown upload' }), 'chunk')).toEqual({ outcome: 'gone' })
  })

  it('retries by itself while the service or Immich restarts', () => {
    expect(readReply(502, null, '<html>Bad gateway</html>', 'stored')).toEqual({ outcome: 'retry', waitMs: undefined })
    expect(readReply(503, '5', json({ error: 'Could not reach Immich' }), 'stored')).toEqual({ outcome: 'retry', waitMs: 5000 })
    expect(readReply(408, null, json({ error: 'The connection was too slow' }), 'stored')).toEqual({ outcome: 'retry', waitMs: undefined })
    expect(readReply(429, '30', json({ error: 'Too many uploads' }), 'stored')).toEqual({ outcome: 'retry', waitMs: 30_000 })
    expect(readReply(429, 'Wed, 21 Oct 2026 07:28:00 GMT', '', 'stored')).toEqual({ outcome: 'retry', waitMs: undefined })
  })

  it('leaves the choice to the visitor when Immich itself failed on the file', () => {
    expect(readReply(502, null, json({ error: 'Immich rejected the upload' }), 'stored')).toEqual({ outcome: 'failed', message: 'Immich rejected the upload', retryable: true })
  })

  it('does not offer a retry for a refused file or a closed share', () => {
    expect(readReply(415, null, json({ error: 'Only photos and videos can be sent' }), 'stored')).toMatchObject({ outcome: 'failed', retryable: false })
    expect(readReply(404, null, '', 'stored')).toMatchObject({ outcome: 'failed', retryable: false })
    expect(readReply(413, null, 'nginx', 'stored')).toMatchObject({ message: 'Too large for this server', retryable: false })
    expect(readReply(413, '600', json({ error: 'limit for the hour' }), 'stored')).toMatchObject({ retryable: true })
  })
})
