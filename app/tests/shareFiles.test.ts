import { afterEach, describe, expect, it, vi } from 'vitest'
import { attachmentDisposition } from '../src/gallery/filename'
import { attachmentName, loadShareFile, ShareHooks, shareLimits, ShareRun, TooLargeError, tooLargeText } from '../src/client/share-files'
import type { GalleryItem } from '../src/shared/types'

/*
  "Share" in the selection toolbar: files are loaded in batches the browser
  accepts, and the sheet opens only while a tap still counts.
*/

const item = (id: string): GalleryItem => ({ id, type: 'IMAGE', previewUrl: '/p', thumbnailUrl: '/t', downloadUrl: '/d/' + id, downloadFilename: id })
const named = (name: string, size = 1) => new File(['x'.repeat(size)], name)
const error = (name: string) => Object.assign(new Error(name), { name })

function setup (ids: string[], overrides: Partial<ShareHooks> = {}) {
  const shared: string[][] = []
  const onDone = vi.fn()
  const hooks: ShareHooks = {
    limits: { maxFiles: 2, maxBytes: 10, maxFileBytes: 20, accepts: name => !name.endsWith('.heic') },
    load: async it => named(it.id),
    share: async files => { shared.push(files.map(f => f.name)) },
    canShareNow: () => false,
    onChange: () => {},
    onDone,
    ...overrides
  }
  return { run: new ShareRun(ids.map(item), hooks), shared, onDone }
}

describe('ShareRun', () => {
  it('waits for a tap before each batch and shares everything in order', async () => {
    const { run, shared, onDone } = setup(['a.jpg', 'b.jpg', 'c.jpg'])
    await run.start()
    expect(run.phase).toBe('ready')
    expect(shared).toEqual([])
    await run.tap()
    expect(run.phase).toBe('ready')
    expect(onDone).not.toHaveBeenCalled()
    await run.tap()
    expect(shared).toEqual([['a.jpg', 'b.jpg'], ['c.jpg']])
    expect(onDone).toHaveBeenCalledWith([], 0)
  })

  it('opens the sheet by itself while the first tap still counts', async () => {
    const { run, shared } = setup(['a.jpg'], { canShareNow: () => true })
    await run.start()
    expect(shared).toEqual([['a.jpg']])
  })

  it('starts a new batch for a file that would go over the size limit', async () => {
    const { run, shared } = setup(['a.jpg', 'b.jpg'], { load: async it => named(it.id, 6) })
    await run.start()
    await run.tap()
    await run.tap()
    expect(shared).toEqual([['a.jpg'], ['b.jpg']])
  })

  it('shares a file over the batch limit on its own', async () => {
    const { run, shared, onDone } = setup(['a.jpg', 'video.mov', 'b.jpg'], { load: async it => named(it.id, it.id === 'video.mov' ? 15 : 1) })
    await run.start()
    await run.tap()
    await run.tap()
    await run.tap()
    expect(shared).toEqual([['a.jpg'], ['video.mov'], ['b.jpg']])
    expect(onDone).toHaveBeenCalledWith([], 0)
  })

  it('reports files that fail to load, are too big or are not accepted', async () => {
    const { run, shared, onDone } = setup(['bad.jpg', 'big.jpg', 'c.heic', 'd.jpg'], {
      load: async it => {
        if (it.id === 'bad.jpg') throw new Error('404')
        if (it.id === 'big.jpg') throw new TooLargeError()
        return named(it.id)
      }
    })
    await run.start()
    await run.tap()
    expect(shared).toEqual([['d.jpg']])
    expect(onDone.mock.calls[0][0].map((it: GalleryItem) => it.id)).toEqual(['bad.jpg', 'big.jpg', 'c.heic'])
    expect(onDone.mock.calls[0][1]).toBe(1)
  })

  it('tells how much of the file has arrived, once per percent', async () => {
    const seen: number[] = []
    const { run } = setup(['a.jpg'], {
      load: async (it, _limits, _signal, onProgress) => {
        for (const part of [0.1, 0.101, 0.5, 1.2]) onProgress(part)
        return named(it.id)
      },
      onChange: () => { if (run.phase === 'loading') seen.push(run.percent) }
    })
    await run.start()
    expect(seen).toEqual([0, 10, 50, 100, 0])
  })

  it('keeps the batch when the sheet is dismissed', async () => {
    const share = vi.fn().mockRejectedValueOnce(error('AbortError')).mockResolvedValue(undefined)
    const { run, onDone } = setup(['a.jpg'], { share })
    await run.start()
    await run.tap()
    expect(run.phase).toBe('ready')
    await run.tap()
    expect(onDone).toHaveBeenCalledWith([], 0)
  })

  it('leaves out files the browser refuses after a tap', async () => {
    const { run, onDone } = setup(['a.jpg'], { share: async () => { throw error('NotAllowedError') } })
    await run.start()
    await run.tap()
    expect(onDone.mock.calls[0][0]).toHaveLength(1)
  })

  it('does nothing more once cancelled', async () => {
    const { run, shared, onDone } = setup(['a.jpg', 'b.jpg'], {
      load: async it => { run.cancel(); return named(it.id) }
    })
    await run.start()
    await run.tap()
    expect(shared).toEqual([])
    expect(onDone).not.toHaveBeenCalled()
  })
})

describe('share helpers', () => {
  it('reads the name IPP puts in Content-Disposition', () => {
    const name = "Ünï (1), it's.jpg"
    expect(attachmentName(attachmentDisposition(name))).toBe(name)
    expect(attachmentName('inline')).toBeUndefined()
    expect(attachmentName(null)).toBeUndefined()
  })

  it('holds back only what Chromium would refuse, by name or by type', () => {
    const chromium = shareLimits(true)
    expect(chromium.accepts('a.JPG', 'image/jpeg')).toBe(true)
    expect(chromium.accepts('a.HEIC', 'image/heic')).toBe(false)
    expect(chromium.accepts('a.mov', 'video/quicktime')).toBe(false)
    expect(chromium.accepts('a.m4v', 'video/x-m4v')).toBe(false)
    expect(chromium.accepts('a.jpg', 'application/octet-stream')).toBe(false)
    expect(shareLimits(false).accepts('a.HEIC', 'image/heic')).toBe(true)
  })
})

describe('loadShareFile', () => {
  afterEach(() => { vi.unstubAllGlobals() })
  const load = (res: Response, onProgress: (part: number) => void = () => {}) => {
    vi.stubGlobal('fetch', async () => res)
    // iOS before 17.4 has no AbortSignal.any
    vi.stubGlobal('AbortSignal', {})
    return loadShareFile(item('a'), { ...shareLimits(true), maxFileBytes: 10 }, new AbortController().signal, onProgress)
  }
  const disposition = { 'content-disposition': attachmentDisposition('a.jpg'), 'content-type': 'image/jpeg' }

  it('names and types the file as the server does', async () => {
    const file = await load(new Response('photo', { headers: disposition }))
    expect([file.name, file.type, file.size]).toEqual(['a.jpg', 'image/jpeg', 5])
  })

  it('refuses a page sent in place of the file', async () => {
    await expect(load(new Response('<html>', { headers: { 'content-type': 'text/html' } }))).rejects.toThrow()
  })

  it('refuses a file over the size limit without reading it', async () => {
    const res = new Response('photo', { headers: { ...disposition, 'content-length': '11' } })
    await expect(load(res)).rejects.toThrow(TooLargeError)
    expect(tooLargeText(shareLimits(false))).toBe('Too large to share (limit 500 MB)')
  })

  it('stops at the size limit when the server gave no length', async () => {
    await expect(load(new Response('elevenbytes', { headers: disposition }))).rejects.toThrow(TooLargeError)
  })

  it('reports progress and keeps the pieces in order', async () => {
    const parts: number[] = []
    const body = new ReadableStream({
      start (controller) {
        for (const piece of ['ph', 'oto']) controller.enqueue(new TextEncoder().encode(piece))
        controller.close()
      }
    })
    const file = await load(new Response(body, { headers: { ...disposition, 'content-length': '5' } }), part => parts.push(part))
    expect(parts).toEqual([0.4, 1])
    expect(await file.text()).toBe('photo')
  })
})
