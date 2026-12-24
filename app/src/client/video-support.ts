// Says so when the browser can't show a video. Which formats play depends on
// the browser and the computer: Chrome and Edge on Windows often lack the HEVC
// that iPhones record, and without this the player only stalls or stays black.

import { state } from './state.js'

/** The player's wrapper in a video slide, or null for any other element. */
function playerOf (target: EventTarget | null): HTMLElement | null {
  return target instanceof Element ? target.closest<HTMLElement>('.pswp__video-wrap') : null
}

function showUnplayable (player: HTMLElement) {
  if (player.querySelector('.ipp-unplayable')) return
  const notice = document.createElement('div')
  notice.className = 'ipp-unplayable'
  notice.setAttribute('role', 'status')
  const text = document.createElement('p')
  text.textContent = 'This video can\'t be played in this browser.'
  notice.appendChild(text)
  const item = state.items[Number(player.dataset.index)]
  if (item?.downloadUrl && state.lightboxConfig.showDownload) {
    const link = document.createElement('a')
    link.href = item.downloadUrl
    link.download = item.downloadFilename || ''
    link.textContent = 'Download it instead'
    notice.appendChild(link)
  }
  player.appendChild(notice)
}

/**
 * Watch every video slide, for as long as the page is open. Media events don't
 * bubble, so they are caught on their way down from the document.
 */
export function watchVideoSupport () {
  // On the `<source>`: nothing it offers can be played, or it can't be fetched
  document.addEventListener('error', e => {
    const player = playerOf(e.target)
    if (player && (e.target instanceof HTMLSourceElement || e.target instanceof HTMLVideoElement)) showUnplayable(player)
  }, true)
  // Sound without a picture: the browser knows the container but not the video in it
  document.addEventListener('loadedmetadata', e => {
    const player = playerOf(e.target)
    if (player && e.target instanceof HTMLVideoElement && e.target.videoWidth === 0) showUnplayable(player)
  }, true)
}
