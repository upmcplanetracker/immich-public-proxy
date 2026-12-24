import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'child_process'
import { Writable } from 'stream'
import type { Response } from 'express-serve-static-core'
import { Asset, AssetType, ImmichUnavailableError, KeyType, loadConfig, SharedLink } from '@ipp/core'
import { downloadAssets } from '../src/stream/download'
import { downloadFormats, requestedFormat } from '../src/share'

/*
  Downloads as tar and tar.gz. The archives are read back with the system's own
  tar, which is what a visitor would use.
*/

class FakeRes extends Writable {
  chunks: Buffer[] = []
  headers: Record<string, string> = {}
  constructor () {
    super()
    this.on('error', () => {})
  }

  setHeader (name: string, value: string) { this.headers[name] = value; return this }
  _write (chunk: Buffer, _enc: string, cb: () => void) { this.chunks.push(chunk); cb() }
  get output () { return Buffer.concat(this.chunks) }
}

const asset = (id: string, name: string): Asset =>
  ({ id, key: 'k', keyType: KeyType.key, type: AssetType.image, isTrashed: false, originalFileName: name, originalMimeType: 'image/jpeg', fileCreatedAt: '2024-07-04T16:30:00.000Z', localDateTime: '2024-07-04T12:30:00.000Z' })
const longName = 'Ünïcode ' + 'x'.repeat(120) + '.jpg'
const share: SharedLink = { key: 'k', keyType: KeyType.key, type: 'ALBUM', description: 'Trip', assets: [asset('a1', 'IMG.jpg'), asset('a2', 'IMG.jpg'), asset('a3', longName)], expiresAt: null }
const tar = (args: string[], input: Buffer) => execFileSync('tar', args, { input, env: { ...process.env, TZ: 'UTC', LC_ALL: 'C.UTF-8' } }).toString()

/** Immich answering with a body, and with its length unless `length` is null. */
function stubImmich (length?: number | null) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const body = Buffer.from('photo ' + /assets\/(\w+)/.exec(url)?.[1])
    return new globalThis.Response(body, { headers: length === null ? {} : { 'content-length': String(length ?? body.length) } })
  }))
}

beforeEach(() => {
  loadConfig({ overrides: { ipp: { downloadedFilename: 0 } } })
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {})
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  loadConfig()
})

describe('tar downloads', () => {
  it.each([['tar', 'application/x-tar', '-'], ['tar.gz', 'application/gzip', 'z']] as const)('writes a %s that tar can read', async (format, mime, flag) => {
    stubImmich()
    const res = new FakeRes()
    await downloadAssets(res as unknown as Response, share, share.assets, format)
    expect(res.headers['Content-Type']).toBe(mime)
    expect(res.headers['Content-Disposition']).toMatch(new RegExp("''Trip\\." + format.replace('.', '\\.') + '$'))
    const zip = flag === 'z' ? ['-z'] : []
    expect(tar([...zip, '--quoting-style=literal', '-tf', '-'], res.output).trim().split('\n')).toEqual(['IMG.jpg', 'IMG (2).jpg', longName])
    expect(tar([...zip, '-xOf', '-', 'IMG (2).jpg'], res.output)).toBe('photo a2')
    // The moment the photo was taken, not the wall clock
    expect(tar([...zip, '-tvf', '-'], res.output)).toContain('2024-07-04 16:30')
  })

  it('refuses before anything is sent when Immich gives no length', async () => {
    stubImmich(null)
    const res = new FakeRes()
    await expect(downloadAssets(res as unknown as Response, share, share.assets, 'tar')).rejects.toBeInstanceOf(ImmichUnavailableError)
    expect(res.output).toHaveLength(0)
  })

  it('breaks the download when a file is not the length Immich said', async () => {
    stubImmich(500)
    const res = new FakeRes()
    await downloadAssets(res as unknown as Response, share, share.assets, 'tar')
    expect(res.destroyed).toBe(true)
    expect(res.writableFinished).toBe(false)
  })
})

describe('download formats', () => {
  it('offers what is configured, the first being the default', () => {
    loadConfig({ env: { IPP_DOWNLOAD_FORMATS: 'tgz, zip' } })
    expect(downloadFormats()).toEqual(['tar.gz', 'zip'])
    expect(requestedFormat('zip')).toBe('zip')
    expect(requestedFormat('tar')).toBe('tar.gz')
    expect(requestedFormat(undefined)).toBe('tar.gz')
    expect(requestedFormat(['zip'])).toBe('tar.gz')
  })

  it('offers no archive for none', () => {
    loadConfig({ env: { IPP_DOWNLOAD_FORMATS: 'None' } })
    expect(downloadFormats()).toEqual([])
    expect(requestedFormat('zip')).toBeUndefined()
  })

  it('does not take none as part of a list', () => {
    loadConfig({ env: { IPP_DOWNLOAD_FORMATS: 'none, zip' } })
    expect(downloadFormats()).toEqual(['zip', 'tar', 'tar.gz'])
  })

  it('keeps the default for a list with something else in it', () => {
    loadConfig({ env: { IPP_DOWNLOAD_FORMATS: 'zip, rar' } })
    expect(downloadFormats()).toEqual(['zip', 'tar', 'tar.gz'])
  })
})

describe('tar downloads that end early', () => {
  it('answers 404, sending nothing, when the first file is gone', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new globalThis.Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })))
    vi.useFakeTimers({ toFake: ['setTimeout'], shouldAdvanceTime: true, advanceTimeDelta: 1000 })
    const res = Object.assign(new FakeRes(), { statusCode: 200, set () { return this }, status (code: number) { this.statusCode = code; return this }, send () { this.end() } })
    await downloadAssets(res as unknown as Response, share, share.assets, 'tar')
    vi.useRealTimers()
    expect(res.statusCode).toBe(404)
    expect(res.output).toHaveLength(0)
  })

  it('stops asking Immich once the visitor has gone', async () => {
    const res = new FakeRes()
    const asked = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = new ReadableStream({
        start (controller) {
          controller.enqueue(new Uint8Array(1000))
          init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')))
        }
      })
      setTimeout(() => res.destroy(), 20)
      return new globalThis.Response(body, { headers: { 'content-length': '5000' } })
    })
    vi.stubGlobal('fetch', asked)
    await downloadAssets(res as unknown as Response, share, share.assets, 'tar.gz')
    expect(asked).toHaveBeenCalledOnce()
  })

  it('reads Immich no faster than the visitor downloads', async () => {
    let pulled = 0
    vi.stubGlobal('fetch', vi.fn(async () => new globalThis.Response(new ReadableStream({
      pull (controller) {
        pulled += 65536
        controller.enqueue(new Uint8Array(65536))
      }
    }), { headers: { 'content-length': String(1e9) } })))
    const res = new FakeRes()
    res._write = () => {} // a visitor who has stopped reading
    const download = downloadAssets(res as unknown as Response, share, share.assets, 'tar')
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(pulled).toBeLessThan(2 * 1024 * 1024)
    res.destroy()
    await download
  })
})
