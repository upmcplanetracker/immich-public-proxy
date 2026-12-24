// A password-protected share locks itself again an hour after it was unlocked,
// also under a gallery that is still open.

import { state } from './state.js'

/**
 * Whether the visitor may still download from this share. When it has locked
 * again the page reloads, which brings up the password prompt: a download
 * would fail without saying why.
 */
export async function stillUnlocked (): Promise<boolean> {
  const url = state.items[0]?.downloadUrl
  if (!state.passwordProtected || !url) return true
  try {
    const res = await fetch(url, { method: 'HEAD', cache: 'no-store' })
    if (res.status !== 401) return true
  } catch (e) {
    return true // offline or a restart; let the download itself tell
  }
  window.location.reload()
  return false
}
