// Hands the selected items, or the one open in the lightbox, to the phone's own
// share sheet, which on an iPhone can save them straight to Photos. ShareRun
// holds the queue and has no DOM, so it can be tested on its own; the browser
// parts are below it.

import type { GalleryItem } from '../shared/types.js'

/** What one call to the share sheet may hold. */
export interface ShareLimits {
  maxFiles: number
  /** Bytes one call may hold; a larger single file goes alone, up to `maxFileBytes` */
  maxBytes: number
  maxFileBytes: number
  /** Whether the browser shares this kind of file */
  accepts: (name: string, type: string) => boolean
}

/** A file over `maxFileBytes`. */
export class TooLargeError extends Error {}

export interface ShareHooks {
  limits: ShareLimits
  /**
   * Fetch one item. Rejects when it can't be loaded, with a TooLargeError when
   * it is over `maxFileBytes`. `onProgress` gets how much has arrived, 0 to 1.
   */
  load: (item: GalleryItem, limits: ShareLimits, signal: AbortSignal, onProgress: (part: number) => void) => Promise<File>
  /** Open the share sheet; resolves once the visitor has picked something */
  share: (files: File[]) => Promise<void>
  /** Whether the visitor's last tap still counts, so the sheet may open without another */
  canShareNow: () => boolean
  onChange: () => void
  /** Called at the end with the items that weren't shared, and how many of those were too large */
  onDone: (leftOut: GalleryItem[], tooLarge: number) => void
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
  /** How much of the file now loading has arrived, in percent; 0 when that isn't known */
  percent = 0
  private batch: Array<{ item: GalleryItem, file: File }> = []
  // Loaded, but didn't fit in the batch before
  private held: { item: GalleryItem, file: File } | null = null
  private leftOut: GalleryItem[] = []
  private tooLarge = 0
  private readonly controller = new AbortController()

  constructor (readonly items: GalleryItem[], private readonly hooks: ShareHooks) {}

  /** Load the next batch, then open the sheet or wait for a tap. */
  async start (): Promise<void> {
    const { limits, load, canShareNow, onChange, onDone } = this.hooks
    this.phase = 'loading'
    this.batch = this.held ? [this.held] : []
    this.held = null
    onChange()
    while (this.loaded < this.items.length && this.batch.length < limits.maxFiles && this.batchBytes < limits.maxBytes) {
      const item = this.items[this.loaded]
      const file = await load(item, limits, this.controller.signal, part => this.progress(part)).catch((e: unknown) => {
        if (e instanceof TooLargeError) this.tooLarge++
        return null
      })
      if (this.cancelled) return
      this.loaded++
      this.percent = 0
      if (!file || !limits.accepts(file.name, file.type)) {
        this.leftOut.push(item)
      } else if (this.batch.length > 0 && this.batchBytes + file.size > limits.maxBytes) {
        this.held = { item, file }
        break
      } else {
        this.batch.push({ item, file })
      }
      onChange()
    }
    if (this.batch.length === 0) {
      onDone(this.leftOut, this.tooLarge)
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

  private progress (part: number): void {
    const percent = Math.min(100, Math.floor(part * 100))
    if (this.cancelled || percent === this.percent) return
    this.percent = percent
    this.hooks.onChange()
  }

  private get batchBytes (): number {
    return this.batch.reduce((sum, entry) => sum + entry.file.size, 0)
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
    else this.hooks.onDone(this.leftOut, this.tooLarge)
  }
}

/*
  The photo and video types Chromium's share service takes (share_service_impl.cc).
  It checks the name and the type, and refuses the whole call over one file that
  fails either. HEIC, RAW and MOV are not among them, nor is M4V under the type Immich sends.
*/
const CHROMIUM_NAMES = /\.(avif|bmp|gif|jfif|jpe?g|png|tiff?|webp|mp4|mpe?g|ogv|webm)$/i
const CHROMIUM_TYPES = /^(image\/(avif|bmp|gif|jpeg|png|tiff|webp)|video\/(mp4|mpeg|ogg|webm))$/i

const MB = 1024 * 1024

/**
 * Chromium refuses more than 10 files or 50 MB (share_service_impl.h). Safari
 * publishes no limit; the ones here keep a phone from running out of memory.
 */
export function shareLimits (chromium: boolean): ShareLimits {
  return chromium
    ? { maxFiles: 10, maxBytes: 50 * MB, maxFileBytes: 50 * MB, accepts: (name, type) => CHROMIUM_NAMES.test(name) && CHROMIUM_TYPES.test(type) }
    : { maxFiles: 50, maxBytes: 200 * MB, maxFileBytes: 500 * MB, accepts: () => true }
}

/** Why a file over the limit isn't shared. The limit is this page's or the browser's, not the phone's. */
export function tooLargeText ({ maxFileBytes }: ShareLimits): string {
  return 'Too large to share (limit ' + maxFileBytes / MB + ' MB)'
}

/** The name in IPP's own `attachment; filename*=UTF-8''...` header, or undefined. */
export function attachmentName (header: string | null): string | undefined {
  const encoded = header?.match(/^attachment;.*filename\*=UTF-8''([^;]+)/i)?.[1]
  if (!encoded) return undefined
  try { return decodeURIComponent(encoded) } catch (e) { return undefined }
}

/** Fetch an item's download as a File, named as the server names it. */
export async function loadShareFile (item: GalleryItem, limits: ShareLimits, signal: AbortSignal, onProgress: (part: number) => void): Promise<File> {
  if (!item.downloadUrl) throw new Error('No download for this item')
  const res = await fetch(item.downloadUrl, { signal })
  const type = (res.headers.get('content-type') || '').split(';')[0].trim()
  const name = attachmentName(res.headers.get('content-disposition'))
  const total = Number(res.headers.get('content-length'))
  // Anything but an attachment is an error page. Files that can't be shared are not worth loading.
  const problem = !res.ok || !name || !limits.accepts(name, type)
    ? new Error('Not a file that can be shared')
    : total > limits.maxFileBytes ? new TooLargeError() : null
  if (problem || !name) {
    await res.body?.cancel()
    throw problem
  }
  const parts = await readBody(res, limits.maxFileBytes, bytes => { if (total) onProgress(bytes / total) })
  return new File(parts, name, { type })
}

/**
 * Read a response to the end, reporting the bytes so far. What has arrived is
 * put into blobs as it comes, which the browser can keep outside the page's
 * own memory: a phone closes a page that holds a large video twice.
 */
async function readBody (res: Response, maxBytes: number, onBytes: (bytes: number) => void): Promise<Blob[]> {
  if (!res.body) return [await res.blob()]
  const reader = res.body.getReader()
  const blobs: Blob[] = []
  let chunks: Array<Uint8Array<ArrayBuffer>> = []
  let pending = 0
  let bytes = 0
  while (true) {
    const { done, value } = await reader.read()
    if (value) {
      chunks.push(value)
      pending += value.length
      bytes += value.length
    }
    if (bytes > maxBytes) {
      await reader.cancel()
      throw new TooLargeError()
    }
    if (done || pending > 8 * MB) {
      blobs.push(new Blob(chunks))
      chunks = []
      pending = 0
    }
    if (done) return blobs
    onBytes(bytes)
  }
}

/** The hooks that are the same wherever a share starts: this browser's limits, and its share sheet. */
export function browserShareHooks (): Pick<ShareHooks, 'limits' | 'load' | 'share' | 'canShareNow'> {
  return {
    // Only Chromium has userAgentData
    limits: shareLimits('userAgentData' in navigator),
    load: loadShareFile,
    share: files => navigator.share({ files }),
    canShareNow: () => !!navigator.userActivation?.isActive
  }
}

/** A phone or tablet whose browser can pass files to the share sheet. */
export function canShareFiles (): boolean {
  if (!window.matchMedia('(pointer: coarse)').matches || !navigator.canShare) return false
  return navigator.canShare({ files: [new File([''], 'photo.jpg', { type: 'image/jpeg' })] })
}
