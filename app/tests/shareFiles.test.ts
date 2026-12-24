import { describe, expect, it, vi } from 'vitest'
import { attachmentDisposition } from '../src/gallery/filename'
import { attachmentName, ShareHooks, shareLimits, ShareRun } from '../src/client/share-files'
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
    limits: { maxFiles: 2, maxBytes: 10, accepts: name => !name.endsWith('.heic') },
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
    expect(onDone).toHaveBeenCalledWith([])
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

  it('reports files that fail to load, are too big or are not accepted', async () => {
    const { run, shared, onDone } = setup(['bad.jpg', 'big.jpg', 'c.heic', 'd.jpg'], {
      load: async it => {
        if (it.id === 'bad.jpg') throw new Error('404')
        return named(it.id, it.id === 'big.jpg' ? 11 : 1)
      }
    })
    await run.start()
    await run.tap()
    expect(shared).toEqual([['d.jpg']])
    expect(onDone.mock.calls[0][0].map((it: GalleryItem) => it.id)).toEqual(['bad.jpg', 'big.jpg', 'c.heic'])
  })

  it('keeps the batch when the sheet is dismissed', async () => {
    const share = vi.fn().mockRejectedValueOnce(error('AbortError')).mockResolvedValue(undefined)
    const { run, onDone } = setup(['a.jpg'], { share })
    await run.start()
    await run.tap()
    expect(run.phase).toBe('ready')
    await run.tap()
    expect(onDone).toHaveBeenCalledWith([])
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

  it('holds back HEIC only where Chromium would refuse it', () => {
    expect(shareLimits(true).accepts('a.HEIC')).toBe(false)
    expect(shareLimits(true).accepts('a.JPG')).toBe(true)
    expect(shareLimits(false).accepts('a.HEIC')).toBe(true)
  })
})
