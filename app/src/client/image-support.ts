// Says why photos stay blank when the browser can't show JPEG XL. Immich can
// make its thumbnails and previews in that format and has no other to offer:
// Chrome shows it from version 155 (October 2026), Safari from 17.

import { state } from './state.js'

const MESSAGE = 'This browser can\'t show these photos, which are in the JPEG XL format. Update it, or try another browser.'

/** A JPEG XL picture of one pixel, 17 bytes. */
const SAMPLE = 'data:image/jxl;base64,/woIAAAMABKIAgC4AF3lEgA='

/** Whether this browser can decode JPEG XL. */
function canShowJpegXl (): Promise<boolean> {
  return new Promise(resolve => {
    const img = new Image()
    img.onload = () => resolve(img.naturalWidth > 0)
    img.onerror = () => resolve(false)
    img.src = SAMPLE
  })
}

/** Whether the server sends this picture as JPEG XL. */
async function isJpegXl (url: string): Promise<boolean> {
  const res = await fetch(url, { method: 'HEAD' })
  return res.ok && /^image\/jxl\b/i.test(res.headers.get('content-type') || '')
}

/**
 * Whether a picture failed for its format, rather than for the network or the
 * server. Not remembered while the answer is no: the next one may differ, as
 * thumbnails and previews can have different formats.
 */
let unsupported: Promise<boolean> | undefined
export function failedForItsFormat (url: string): Promise<boolean> {
  if (unsupported) return unsupported
  const check = isJpegXl(url).then(async jxl => jxl && !await canShowJpegXl()).catch(() => false)
  unsupported = check
  check.then(yes => { if (!yes) unsupported = undefined })
  return check
}

/** One line above the gallery. */
function showBanner () {
  if (!state.container || document.getElementById('format-note')) return
  const note = document.createElement('p')
  note.id = 'format-note'
  note.setAttribute('role', 'status')
  note.textContent = MESSAGE
  state.container.before(note)
}

/** Watch the thumbnails, and the photos opened in `lightbox`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function watchImageSupport (lightbox: any) {
  // Error events don't bubble, so they are caught on their way down
  state.container?.addEventListener('error', e => {
    if (e.target instanceof HTMLImageElement && !document.getElementById('format-note')) {
      failedForItsFormat(e.target.src).then(yes => { if (yes) showBanner() })
    }
  }, true)
  lightbox.addFilter('contentErrorElement', (element: HTMLElement, content: { data?: { src?: string } }) => {
    if (content.data?.src) failedForItsFormat(content.data.src).then(yes => { if (yes) element.innerText = MESSAGE })
    return element
  })
}
