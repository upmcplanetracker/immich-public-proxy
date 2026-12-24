// Says so when the browser can't show a video. Which formats play depends on
// the browser and the computer: Chrome and Edge on Windows often lack the HEVC
// that iPhones record, and without this the player only stalls or stays black.

import { state } from './state.js'

/** The player's wrapper in a video slide, or null for any other element. */
function playerOf (target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>('.pswp__video-wrap') : null
}

/**
 * Whether the player has found out that it has no picture to show: nothing on
 * offer could be loaded, or there is sound but no picture, as the browser
 * knows the container and not the video in it.
 */
export function hasNoPicture (video: Pick<HTMLVideoElement, 'networkState' | 'readyState' | 'videoWidth'>): boolean {
  const NETWORK_NO_SOURCE = 3
  const HAVE_METADATA = 1
  return video.networkState === NETWORK_NO_SOURCE || (video.readyState >= HAVE_METADATA && video.videoWidth === 0)
}

function notice (index: number): HTMLElement {
  const el = document.createElement('div')
  el.className = 'ipp-unplayable'
  el.setAttribute('role', 'status')
  const text = document.createElement('p')
  text.textContent = 'This video couldn\'t be played. Your browser may not support its format.'
  el.appendChild(text)
  const item = state.items[index]
  if (item?.downloadUrl && state.lightboxConfig.showDownload) {
    const link = document.createElement('a')
    link.href = item.downloadUrl
    link.download = item.downloadFilename || ''
    link.textContent = 'Download it instead'
    el.appendChild(link)
  }
  return el
}

/** Show the message over a player, or take it away again, as the video now stands. */
function checkPlayer (player: HTMLElement | null) {
  const video = player?.querySelector('video')
  if (!player || !video) return
  const shown = player.querySelector('.ipp-unplayable')
  if (!hasNoPicture(video)) shown?.remove()
  else if (!shown) player.appendChild(notice(Number(player.dataset.index)))
}

/**
 * Watch the video slides of `lightbox`. PhotoSwipe builds a slide before it
 * puts it on the page, and a video can load in between, so each is also
 * checked as it is added.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function watchVideoSupport (lightbox: any) {
  lightbox.on('contentAppend', ({ content }: { content: { element?: HTMLElement } }) => {
    const element = content.element
    // The event comes just before the element is added
    if (element) queueMicrotask(() => checkPlayer(element.querySelector('.pswp__video-wrap') ?? playerOf(element)))
  })
  // Media events don't bubble, so they are caught on their way down. A failed
  // `<source>` reports its error before the player's own state follows.
  for (const type of ['error', 'loadedmetadata', 'resize']) {
    document.addEventListener(type, e => {
      const player = playerOf(e.target)
      if (player) setTimeout(() => checkPlayer(player))
    }, true)
  }
}
