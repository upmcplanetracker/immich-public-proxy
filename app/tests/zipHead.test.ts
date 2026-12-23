import { describe, it, expect, vi, afterEach } from 'vitest'
import { loadConfig } from '@ipp/core'
import type { Request, Response } from 'express-serve-static-core'
import { handleShareRequest } from '../src/immich'

afterEach(() => {
  vi.unstubAllGlobals()
  loadConfig()
})

describe('HEAD on a zip download', () => {
  it('answers with the headers and reads no photo from Immich', async () => {
    loadConfig({ overrides: { ipp: { allowDownload: 2 } } })
    const asked: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      asked.push(url)
      return globalThis.Response.json({ key: 'head-key', type: 'INDIVIDUAL', expiresAt: null, assets: [{ id: 'a1', type: 'IMAGE', thumbhash: 'x' }, { id: 'a2', type: 'IMAGE', thumbhash: 'x' }] })
    }))
    const headers: Record<string, string> = {}
    const res = { set: vi.fn(), setHeader: (name: string, value: string) => { headers[name] = value }, end: vi.fn() }
    await handleShareRequest({ req: { method: 'HEAD', ip: '192.0.2.1' } as Request, key: 'head-key', mode: 'download' }, res as unknown as Response)
    expect(headers['Content-Type']).toBe('application/zip')
    expect(res.end).toHaveBeenCalledOnce()
    expect(asked.filter(url => url.includes('/assets/'))).toEqual([])
  })
})
