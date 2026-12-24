import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerShareButton } from '../src/client/lightbox-ui'
import { state } from '../src/client/state'
import { attachmentDisposition } from '../src/gallery/filename'
import type { GalleryItem } from '../src/shared/types'

/*
  The share button on an open photo: it shares the slide on screen, and drops
  the file when the visitor moves on.
*/

const item = (id: string): GalleryItem => ({ id, type: 'IMAGE', previewUrl: '/p', thumbnailUrl: '/t', downloadUrl: '/d/' + id, downloadFilename: id })
const error = (name: string) => Object.assign(new Error(name), { name })

let userActivation: { isActive: boolean }
let share: ReturnType<typeof vi.fn>
let alert: ReturnType<typeof vi.fn>

/** Stands in for the parts of a button the code touches; the tests run without a DOM. */
class FakeButton extends EventTarget {
  hidden = false
  hint = { textContent: '' }
  classes = new Set<string>()
  classList = { toggle: (name: string, on: boolean) => on ? this.classes.add(name) : this.classes.delete(name) }
  setAttribute () {}
  querySelector () { return this.hint }
  tap () { this.dispatchEvent(new Event('click')) }
}

/** Open a lightbox on the first item. `button` is undefined when none was registered. */
function open () {
  const handlers: Record<string, () => void> = {}
  let button: FakeButton | undefined
  const registerElement = (config: { onInit: (el: unknown, pswp: unknown) => void }) => {
    button = new FakeButton()
    config.onInit(button, pswp)
  }
  const pswp = {
    currIndex: 0,
    on: (event: string, cb: () => void) => { handlers[event] = cb },
    ui: { registerElement }
  }
  registerShareButton({ pswp, on: (_: string, cb: () => void) => cb() })
  return { button: button as unknown as FakeButton, goTo: (index: number) => { pswp.currIndex = index; handlers.change() }, close: () => handlers.close() }
}

const names = () => share.mock.calls.map(([data]) => data.files.map((f: File) => f.name))
/** Long enough for a stubbed load and share to finish. */
const settle = () => new Promise(resolve => setTimeout(resolve, 20))

beforeEach(() => {
  state.items = [item('a.jpg'), item('b.jpg')]
  userActivation = { isActive: true }
  share = vi.fn(async () => {})
  alert = vi.fn()
  vi.stubGlobal('navigator', { share, canShare: () => true, userActivation })
  vi.stubGlobal('window', { alert, matchMedia: () => ({ matches: true }) })
  vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response('photo', {
    headers: { 'content-type': 'image/jpeg', 'content-disposition': attachmentDisposition(url.replace('/d/', '')) }
  })))
})

afterEach(() => {
  vi.unstubAllGlobals()
  state.items = []
  state.slideRefreshers = []
})

describe('lightbox share button', () => {
  it('is not there when the browser cannot share files', () => {
    vi.stubGlobal('navigator', {})
    expect(open().button).toBeUndefined()
  })

  it('hides on an item without a download', () => {
    delete state.items[1].downloadUrl
    const { button, goTo } = open()
    expect(button.hidden).toBe(false)
    goTo(1)
    expect(button.hidden).toBe(true)
  })

  it('shares the photo on screen with one tap', async () => {
    const { button, goTo } = open()
    goTo(1)
    button.tap()
    expect(button.classes).toContain('ipp-share--loading')
    await settle()
    expect(names()).toEqual([['b.jpg']])
    expect(button.classes.size).toBe(0)
  })

  it('asks for another tap when loading outlasted the first one', async () => {
    userActivation.isActive = false
    const { button } = open()
    button.tap()
    await settle()
    expect(share).not.toHaveBeenCalled()
    expect(button.classes).toContain('ipp-share--ready')
    expect(button.hint.textContent).toBe('Tap again to share')
    button.tap()
    await settle()
    expect(names()).toEqual([['a.jpg']])
    expect(button.hint.textContent).toBe('')
  })

  it.each(['slide change', 'close'])('drops the file on %s', async how => {
    userActivation.isActive = false
    const { button, goTo, close } = open()
    button.tap()
    if (how === 'close') close()
    else goTo(1)
    await settle()
    expect(button.classes.size).toBe(0)
    expect(share).not.toHaveBeenCalled()
    expect(alert).not.toHaveBeenCalled()
  })

  it('goes back to normal when the sheet is dismissed', async () => {
    share.mockRejectedValue(error('AbortError'))
    const { button } = open()
    button.tap()
    await settle()
    expect(button.classes.size).toBe(0)
    expect(alert).not.toHaveBeenCalled()
  })

  it('blocks a file known to be over the limit, and says why on a tap', async () => {
    state.items[0].downloadBytes = 600 * 1024 * 1024
    const { button, goTo } = open()
    expect(button.classes).toContain('ipp-share--blocked')
    expect(button.hint.textContent).toBe('')
    button.tap()
    await settle()
    expect(button.hint.textContent).toBe('Too large to share (limit 500 MB). Use the download button.')
    expect(fetch).not.toHaveBeenCalled()
    goTo(1)
    expect(button.classes.size).toBe(0)
    expect(button.hint.textContent).toBe('')
  })

  it('blocks a file that turns out to be over the limit', async () => {
    vi.stubGlobal('fetch', async () => new Response('x', {
      headers: { 'content-type': 'video/quicktime', 'content-disposition': attachmentDisposition('a.mov'), 'content-length': String(600 * 1024 * 1024) }
    }))
    const { button } = open()
    button.tap()
    await settle()
    expect(button.classes).toContain('ipp-share--blocked')
    expect(button.hint.textContent).toContain('Too large')
    expect(alert).not.toHaveBeenCalled()
  })

  it('says so when the file cannot be loaded', async () => {
    vi.stubGlobal('fetch', async () => new Response('gone', { status: 404 }))
    const { button } = open()
    button.tap()
    await settle()
    expect(alert).toHaveBeenCalledOnce()
    expect(button.classes.size).toBe(0)
  })
})
