import { AlbumType, countMetric, describeError, log as rootLog, SharedLink, title } from '@ipp/core'
import { formatSize } from './shared/upload'
import { notifyConfig } from './config'

const log = rootLog.child('notify')

/*
  Optional upload notification: one JSON POST per stored file to
  `ipp.upload.notifyUrl`, for ntfy, Gotify, Home Assistant and the like.
  The payload never carries the share key, slug or password.
*/

export interface UploadNotification {
  title: string
  message: string
  data: {
    event: 'upload'
    time: string
    share: { type: 'album' | 'individual', id: string, title: string }
    file: { name: string, size: number, type: string }
    asset: { id: string, status: 'created' | 'duplicate' }
    /** The visitor's name as stored in the filename, or empty when none was given. */
    uploader: string
  }
}

/**
 * Build the notification body for one stored file. `title` and `message` are
 * top level so a receiver expecting a flat shape shows something readable
 * with no mapping; everything structured lives under `data`.
 */
export function buildNotification (
  share: SharedLink,
  file: { name: string, size: number, type: string },
  asset: { id: string, status: 'created' | 'duplicate' },
  uploader = ''
): UploadNotification {
  const isAlbum = share.type === AlbumType.album
  const shareTitle = title(share)
  const sender = uploader ? ` by ${uploader}` : ''
  return {
    title: 'Photo sent to ' + shareTitle,
    message: `${file.name} (${formatSize(file.size)}) was uploaded to ${shareTitle}${sender}.`,
    data: {
      event: 'upload',
      time: new Date().toISOString(),
      share: {
        type: isAlbum ? 'album' : 'individual',
        // An album share is named by its album, an individual share by the link
        id: (isAlbum ? share.album?.id : share.id) || '',
        title: shareTitle
      },
      file,
      asset,
      uploader
    }
  }
}

/** Pauses before the second and third attempts. */
const RETRY_DELAYS_MS = [2000, 10_000]

/**
 * Post the notification, if one is configured, trying up to three times when
 * the receiver is down, slow or busy. Failures are logged and swallowed. Only
 * the URL's host is logged, because ntfy topics and Gotify tokens live in the
 * URL. A receiver that timed out after taking the message gets it again;
 * `data.asset.id` tells the two apart.
 */
export async function sendNotification (notification: UploadNotification): Promise<void> {
  const config = notifyConfig()
  if (!config) return
  const target = 'Upload notification to ' + hostOf(config.url)
  for (let attempt = 0; ; attempt++) {
    let problem: string
    try {
      const res = await fetch(config.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...config.headers },
        body: JSON.stringify(notification),
        // Followed, a 301 or 302 turns the POST into a GET: an empty message that looks delivered
        redirect: 'manual',
        signal: AbortSignal.timeout(config.timeoutMs)
      })
      await res.body?.cancel()
      if (res.ok) {
        log.debug(target + ' sent')
        return
      }
      problem = ' answered ' + res.status
      if (res.status >= 300 && res.status < 400) problem += ', a redirect; set IPP_UPLOAD_NOTIFY_URL to the address it points at'
      if (res.status < 500 && res.status !== 408 && res.status !== 429) {
        countMetric('ipp_upload_notifications_lost_total')
        log.warn(target + problem)
        return
      }
    } catch (e) {
      problem = ' failed: ' + describeError(e)
    }
    if (attempt >= RETRY_DELAYS_MS.length) {
      countMetric('ipp_upload_notifications_lost_total')
      log.warn(target + problem + '. Giving up on ' + notification.data.file.name)
      return
    }
    log.debug(target + problem + '. Trying again')
    await new Promise(resolve => setTimeout(resolve, RETRY_DELAYS_MS[attempt]))
  }
}

function hostOf (url: string): string {
  try {
    return new URL(url).host
  } catch {
    return 'an invalid URL'
  }
}
