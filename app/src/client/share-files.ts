// Hands the selected items to the phone's own share sheet, which on an iPhone
// can save them straight to Photos. ShareRun holds the queue and has no DOM,
// so it can be tested on its own; the browser parts are below it.

import type { GalleryItem } from '../shared/types.js'

/** What one call to the share sheet may hold. */
export interface ShareLimits {
  maxFiles: number
  maxBytes: number
  /** Whether the browser shares this kind of file */
  accepts: (name: string) => boolean
}

export interface ShareHooks {
  limits: ShareLimits
  /** Fetch one item. Rejects when it can't be loaded or is over `maxBytes`. */
  load: (item: GalleryItem, limits: ShareLimits, signal: AbortSignal) => Promise<File>
  /** Open the share sheet; resolves once the visitor has picked something */
  share: (files: File[]) => Promise<void>
  /** Whether the visitor's last tap still counts, so the sheet may open without another */
  canShareNow: () => boolean
  onChange: () => void
  /** Called at the end with the items that weren't shared */
  onDone: (leftOut: GalleryItem[]) => void
}

/**
 * One "share" of a selection. Files are loaded a batch at a time, since they
 * are held in memory. A browser opens the sheet only shortly after a tap, so
 * when loading takes longer the batch waits, `ready`, for another tap.
 */
export class ShareRun {
  phase: 'loading' | 'ready' | 'sharing' = 'loading'
  /** Items loaded or passed over so far */
  loaded = 0
  private batch: Array<{ item: GalleryItem, file: File }> = []
  // Loaded, but didn't fit in the batch before
  private held: { item: GalleryItem, file: File } | null = null
  private leftOut: GalleryItem[] = []
  private readonly controller = new AbortController()

  constructor (readonly items: GalleryItem[], private readonly hooks: ShareHooks) {}

  /** Load the next batch, then open the sheet or wait for a tap. */
  async start (): Promise<void> {
    const { limits, load, canShareNow, onChange, onDone } = this.hooks
    this.phase = 'loading'
    this.batch = this.held ? [this.held] : []
    this.held = null
    onChange()
    while (this.loaded < this.items.length && this.batch.length < limits.maxFiles) {
      const item = this.items[this.loaded]
      const file = await load(item, limits, this.controller.signal).catch(() => null)
      if (this.cancelled) return
      this.loaded++
      if (!file || file.size > limits.maxBytes || !limits.accepts(file.name)) {
        this.leftOut.push(item)
      } else if (this.batch.reduce((sum, entry) => sum + entry.file.size, file.size) > limits.maxBytes) {
        this.held = { item, file }
        break
      } else {
        this.batch.push({ item, file })
      }
      onChange()
    }
    if (this.batch.length === 0) {
      onDone(this.leftOut)
      return
    }
    this.phase = 'ready'
    onChange()
    if (canShareNow()) await this.open(false)
  }

  /** The visitor tapped the button again: open the sheet if a batch is waiting. */
  async tap (): Promise<void> {
    if (this.phase === 'ready' && !this.cancelled) await this.open(true)
  }

  /** Stop loading and drop the files. */
  cancel (): void {
    this.controller.abort()
    this.batch = []
    this.held = null
  }

  private get cancelled (): boolean {
    return this.controller.signal.aborted
  }

  private async open (tapped: boolean): Promise<void> {
    this.phase = 'sharing'
    this.hooks.onChange()
    try {
      await this.hooks.share(this.batch.map(entry => entry.file))
    } catch (e) {
      if (this.cancelled) return
      // The sheet was dismissed, or the first tap was too long ago: keep the batch for another tap
      if (!tapped || (e instanceof Error && e.name === 'AbortError')) {
        this.phase = 'ready'
        this.hooks.onChange()
        return
      }
      // The browser refused these files
      this.leftOut.push(...this.batch.map(entry => entry.item))
    }
    if (this.cancelled) return
    if (this.held || this.loaded < this.items.length) await this.start()
    else this.hooks.onDone(this.leftOut)
  }
}

/** Types Chromium's share service takes. It refuses the whole call over any other, HEIC and RAW included. */
const CHROMIUM_TYPES = /\.(bmp|gif|jfif|jpe?g|png|tiff?|webp|m4v|mp4|mpe?g|ogv|webm)$/i

/**
 * Chromium refuses more than 10 files or 50 MB (share_service_impl.h). Safari
 * publishes no limit; the one here keeps a phone from running out of memory.
 */
export function shareLimits (chromium: boolean): ShareLimits {
  return chromium
    ? { maxFiles: 10, maxBytes: 50 * 1024 * 1024, accepts: name => CHROMIUM_TYPES.test(name) }
    : { maxFiles: 50, maxBytes: 200 * 1024 * 1024, accepts: () => true }
}

/** The name in IPP's own `attachment; filename*=UTF-8''...` header, or undefined. */
export function attachmentName (header: string | null): string | undefined {
  const encoded = header?.match(/^attachment;.*filename\*=UTF-8''([^;]+)/i)?.[1]
  if (!encoded) return undefined
  try { return decodeURIComponent(encoded) } catch (e) { return undefined }
}

/** Fetch an item's download as a File, named as the server names it. */
export async function loadShareFile (item: GalleryItem, limits: ShareLimits, signal: AbortSignal): Promise<File> {
  if (!item.downloadUrl) throw new Error('No download for this item')
  const controller = new AbortController()
  const res = await fetch(item.downloadUrl, { signal: AbortSignal.any([signal, controller.signal]) })
  const name = attachmentName(res.headers.get('content-disposition'))
  // Anything but an attachment is an error page. Files that can't be shared are not worth loading.
  if (!res.ok || !name || !limits.accepts(name) || Number(res.headers.get('content-length')) > limits.maxBytes) {
    controller.abort()
    throw new Error('Not a file that can be shared')
  }
  const blob = await res.blob()
  return new File([blob], name, { type: blob.type })
}

/** A phone or tablet whose browser can pass files to the share sheet. */
export function canShareFiles (): boolean {
  if (!window.matchMedia('(pointer: coarse)').matches || !navigator.canShare) return false
  return navigator.canShare({ files: [new File([''], 'photo.jpg', { type: 'image/jpeg' })] })
}
