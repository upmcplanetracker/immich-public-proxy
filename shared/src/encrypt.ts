import crypto from 'crypto'

/**
 * An encrypted value as stored in the session cookie. All fields are hex.
 * `tag` is the AES-GCM authentication tag: a payload whose ciphertext, IV or
 * tag was altered fails to decrypt instead of decrypting to garbage.
 */
export interface EncryptedPayload {
  iv: string
  cr: string
  tag: string
}

/** Shortest `IPP_SESSION_SECRET` accepted; `openssl rand -hex 32` gives 64 characters. */
const MIN_SECRET_LENGTH = 32

/** What is wrong with `IPP_SESSION_SECRET`, or undefined when it is unset or usable. */
export function sessionSecretProblem (raw = process.env.IPP_SESSION_SECRET): string | undefined {
  const length = (raw || '').trim().length
  return length && length < MIN_SECRET_LENGTH
    ? 'IPP_SESSION_SECRET is shorter than ' + MIN_SECRET_LENGTH + ' characters and is ignored; visitors have to unlock shares again after a restart.'
    : undefined
}

/**
 * A 256-bit key for one purpose. Derived from `IPP_SESSION_SECRET` when it is
 * set, so unlocks survive a restart; otherwise random, so a restart
 * invalidates every one.
 */
export function sessionKey (purpose: string): Buffer {
  const secret = (process.env.IPP_SESSION_SECRET || '').trim()
  if (!secret || sessionSecretProblem(secret)) return crypto.randomBytes(32)
  return Buffer.from(crypto.hkdfSync('sha256', secret, '', 'ipp ' + purpose, 32))
}

const key = sessionKey('unlock encryption')
const algorithm = 'aes-256-gcm'
// 96-bit IV, the size GCM is specified for
const IV_BYTES = 12

/**
 * Encrypt text for the session cookie (AES-256-GCM, fresh random IV).
 * Returns empty fields if encryption fails, which `decrypt` rejects.
 */
export function encrypt (text: string): EncryptedPayload {
  try {
    const iv = crypto.randomBytes(IV_BYTES)
    const cipher = crypto.createCipheriv(algorithm, key, iv)
    const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
    return {
      iv: iv.toString('hex'),
      cr: encrypted.toString('hex'),
      tag: cipher.getAuthTag().toString('hex')
    }
  } catch (e) { }
  return { iv: '', cr: '', tag: '' }
}

/**
 * Decrypt a payload from the session cookie. Returns '' for anything that
 * does not authenticate: tampered, truncated, from another process, or not
 * a payload at all.
 */
export function decrypt (payload: EncryptedPayload): string {
  try {
    const iv = Buffer.from(payload.iv, 'hex')
    const tag = Buffer.from(payload.tag, 'hex')
    if (iv.length !== IV_BYTES || tag.length !== 16) return ''
    const decipher = crypto.createDecipheriv(algorithm, key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(Buffer.from(payload.cr, 'hex')), decipher.final()]).toString('utf8')
  } catch (e) { }
  return ''
}
