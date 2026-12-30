import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import express from 'express'
import { createServer, IncomingMessage, request, Server, ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { KeyType, setLogLevel } from '@ipp/core'
import { createChunkedUploads } from '../src/chunked'
import { ForwardResult, forwardUpload } from '../src/forward'
import { authoriseUpload } from '../src/gate'
import { IdleTimeoutError } from '../src/idleTimeoutStream'
import { sendNotification, UploadNotification } from '../src/notify'
import { Admit, Admitted, createUploadAdmission, createUploadReceiver, finishUpload } from '../src/receive'
import { resetConfig, setConfig, share } from './helpers'

/*
  Real sockets on both sides, because what matters here is what reaches Immich
  when a connection dies: a file cut short must never be stored, and a file
  that arrived in full must not be thrown away.
*/

interface Received { complete: boolean, body: string }

const servers: Server[] = []
async function serve (handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port
}

/** A stand-in for Immich that records each upload and answers after `delayMs`. */
async function fakeImmich (answer: (res: ServerResponse) => void, delayMs = 0): Promise<Received[]> {
  const received: Received[] = []
  process.env.IMMICH_URL = await serve((req, res) => {
    const parts: Buffer[] = []
    const entry: Received = { complete: false, body: '' }
    req.on('data', part => parts.push(part))
    req.on('error', () => {})
    req.on('close', () => { entry.body = Buffer.concat(parts).toString() })
    req.on('end', () => {
      entry.complete = true
      entry.body = Buffer.concat(parts).toString()
      setTimeout(() => answer(res), delayMs)
    })
    received.push(entry)
  })
  return received
}

const created = (res: ServerResponse) => {
  res.writeHead(201, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ id: 'asset-1', status: 'created' }))
}

/** The upload route, as `index.ts` mounts it, minus the share lookup. */
async function uploadService (): Promise<string> {
  const app = express()
  const receive = createUploadReceiver(createUploadAdmission())
  app.post('/share/:key/upload', (req, res, next) => { receive(req as never, res, share(), KeyType.key).catch(next) })
  return serve(app)
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10))
  expect(check()).toBe(true)
}

/** Send `sent` of a file declared as `size` bytes, then hang up after `leaveMs`. */
function visit (base: string, size: number, sent: number, leaveMs: number) {
  const req = request(base + '/share/share-key/upload?filename=IMG_1.jpg', { method: 'POST', headers: { 'Content-Type': 'image/jpeg', 'Content-Length': size } })
  req.on('error', () => {})
  req.write(Buffer.alloc(sent, 'x'))
  if (sent === size) req.end()
  setTimeout(() => req.destroy(), leaveMs)
}

beforeEach(() => {
  resetConfig()
  setLogLevel('error')
})
afterEach(async () => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  delete process.env.IMMICH_URL
  resetConfig()
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    server.close()
  }
})

describe('a visitor who hangs up', () => {
  it('after the last byte still gets the photo stored, and the owner notified', async () => {
    const received = await fakeImmich(created, 300)
    const notified: string[] = []
    const hook = await serve((req, res) => {
      req.on('data', part => notified.push(part.toString()))
      req.on('end', () => res.end())
    })
    setConfig({ ipp: { upload: { notifyUrl: hook } } })
    visit(await uploadService(), 5000, 5000, 100)
    await until(() => notified.length > 0)
    expect(received).toHaveLength(1)
    expect(received[0].complete).toBe(true)
    expect(JSON.parse(notified[0]).data.asset).toEqual({ id: 'asset-1', status: 'created' })
  })

  it('partway leaves Immich with a request it cannot take for a whole file', async () => {
    const received = await fakeImmich(created)
    visit(await uploadService(), 5000, 2000, 100)
    await until(() => received.length > 0 && received[0].body.includes('x'))
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(received[0].complete).toBe(false)
  })
})

describe('the rate limit', () => {
  const upload = (admit: Admit, ip: string) => {
    const status = vi.fn(() => ({ json: () => {} }))
    const req = { ip, params: { key: 'share-key' }, query: { filename: 'IMG_1.jpg' }, headers: { 'content-type': 'image/jpeg' } }
    const admitted = admit(req as never, { status, set: () => {} } as never, share(), KeyType.key, 10)
    return admitted ? 200 : (status.mock.calls as unknown[][])[0][0]
  }

  it('counts an IPv6 /64 as one visitor, who can pick any address in it', () => {
    setConfig({ ipp: { upload: { rateLimit: 2 } } })
    const admit = createUploadAdmission()
    expect(['::1', '::2', ':aaaa::3'].map(end => upload(admit, '2001:db8:0:7' + end))).toEqual([200, 200, 429])
    expect(upload(admit, '2001:db8:0:8::1')).toBe(200)
    expect(upload(admit, '192.0.2.1')).toBe(200)
  })
})

describe('forwardUpload', () => {
  const permit = authoriseUpload(share(), 'share-key', KeyType.key)!
  const file = (body: AsyncIterable<Buffer>, maxBytes: number) => ({
    filename: 'a.jpg', mimeType: 'image/jpeg', fileCreatedAt: '', fileModifiedAt: '', body: body as never, maxBytes
  })
  async function * bytes (count: number) { yield Buffer.alloc(count, 'x') }

  it('never completes a body that ends short of its declared size', async () => {
    const received = await fakeImmich(created)
    expect(await forwardUpload(permit, file(bytes(100), 200), new AbortController().signal)).toMatchObject({ ok: false, status: 400 })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(received.every(r => !r.complete)).toBe(true)
  })

  it('does not report a 200 page or a redirect as stored', async () => {
    for (const status of [200, 302]) {
      await fakeImmich(res => {
        res.writeHead(status, { 'Content-Type': 'text/html', Location: '/login' })
        res.end('<html>Sign in</html>')
      })
      expect(await forwardUpload(permit, file(bytes(10), 10), new AbortController().signal)).toMatchObject({ ok: false, status: 502 })
    }
  })

  it('says 503 when the answer is cut off: the file may be stored, and sending it again settles that', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await fakeImmich(res => {
      res.writeHead(201, { 'Content-Type': 'application/json', 'Content-Length': 500 })
      res.write('{"id":')
      setTimeout(() => res.destroy(), 20)
    })
    expect(await forwardUpload(permit, file(bytes(10), 10), new AbortController().signal)).toMatchObject({ ok: false, status: 503, unanswered: true })
  })

  it('does not take a visitor who stalled for Immich being away', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await fakeImmich(created)
    async function * stalled () {
      yield Buffer.alloc(10, 'x')
      throw new IdleTimeoutError('too little')
    }
    expect(await forwardUpload(permit, file(stalled(), 100), new AbortController().signal)).toMatchObject({ ok: false, status: 408 })
    expect(warn).not.toHaveBeenCalled()
  })

  it('says 503 when Immich cannot be reached, which the page retries', async () => {
    process.env.IMMICH_URL = 'http://127.0.0.1:9'
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await forwardUpload(permit, file(bytes(10), 10), new AbortController().signal)).toMatchObject({ ok: false, status: 503, unanswered: false })
  })
})

describe('finishUpload', () => {
  const failed: ForwardResult = { ok: false, status: 503, reason: 'Could not reach Immich' }
  const response = () => ({ set () { return this }, status () { return this }, json () { return this } }) as never
  const admitted = () => ({ release: vi.fn() }) as unknown as Admitted

  it('gives the budget back for a file Immich did not take, and keeps it for one it may have stored', () => {
    const refused = admitted()
    finishUpload(response(), refused, failed)
    expect(refused.release).toHaveBeenCalledOnce()
    const unanswered = admitted()
    finishUpload(response(), unanswered, { ...failed, unanswered: true })
    expect(unanswered.release).not.toHaveBeenCalled()
  })
})

describe('a chunked upload abandoned between chunks', () => {
  it('is not stored', async () => {
    const received = await fakeImmich(created)
    const uploads = createChunkedUploads({ chunkSize: 100 })
    const admitted = {
      link: share(), permit: authoriseUpload(share(), 'k', KeyType.key)!, filename: 'a.mp4', uploader: '', mimeType: 'video/mp4', fileCreatedAt: '', fileModifiedAt: '', size: 300, release: vi.fn()
    } as Admitted
    const id = uploads.start(admitted, 'k')
    async function * part () { yield Buffer.alloc(100, 'x') }
    await uploads.receive(id, 'k', 0, 100, part() as never)
    await until(() => received.length > 0)
    uploads.cancel(id, 'k')
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(received[0].complete).toBe(false)
    expect(admitted.release).toHaveBeenCalledOnce()
  })
})

describe('sendNotification', () => {
  const notification = { title: 't', message: 'm', data: { file: { name: 'a.jpg' } } } as UploadNotification

  async function deliver (answers: Array<() => Response>): Promise<number> {
    vi.useFakeTimers()
    setConfig({ ipp: { upload: { notifyUrl: 'https://ntfy.test/topic' } } })
    setLogLevel('error')
    const mock = vi.fn(async () => (answers.shift() ?? (() => new Response()))())
    vi.stubGlobal('fetch', mock)
    const sent = sendNotification(notification)
    await vi.advanceTimersByTimeAsync(60_000)
    await sent
    return mock.mock.calls.length
  }

  it('tries again when the receiver is down or busy, three times at most', async () => {
    const down = () => { throw new TypeError('fetch failed') }
    const busy = () => new Response('', { status: 503 })
    expect(await deliver([down, busy])).toBe(3)
    expect(await deliver([busy, busy, busy, busy])).toBe(3)
  })

  it('does not repeat one that was delivered or refused', async () => {
    expect(await deliver([])).toBe(1)
    expect(await deliver([() => new Response('', { status: 403 })])).toBe(1)
    // Followed, this would arrive as an empty GET and look delivered
    expect(await deliver([() => new Response(null, { status: 301 })])).toBe(1)
  })
})
