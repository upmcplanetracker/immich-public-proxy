// Downloads several items as separate files, one download link after another.
// No DOM here, so the queue can be tested on its own.

import type { GalleryItem } from '../shared/types.js'

/**
 * Pause between two downloads. Browsers can drop downloads that are started in
 * one burst.
 */
export const SAVE_INTERVAL_MS = 500

/** More separate files than this and the visitor is asked first. */
export const CONFIRM_FILES = 50

export interface SaveFilesHooks {
  /** Start one download */
  save: (item: GalleryItem) => void
  /** Called after each start with how many have started so far */
  onProgress: (started: number) => void
  /** Wait between two downloads */
  wait: () => Promise<void>
  /** Checked before each download; true stops the queue */
  cancelled: () => boolean
}

/**
 * Start a download for each item, in order, with a pause between them. It
 * paces the starts only: a page can't see when a download has finished.
 */
export async function saveFiles (items: GalleryItem[], { save, onProgress, wait, cancelled }: SaveFilesHooks): Promise<void> {
  for (const [index, item] of items.entries()) {
    if (index > 0) await wait()
    if (cancelled()) return
    save(item)
    onProgress(index + 1)
  }
}
