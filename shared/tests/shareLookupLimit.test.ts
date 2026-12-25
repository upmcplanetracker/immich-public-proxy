import { describe, it, expect, beforeEach } from 'vitest'
import { loadConfig } from '../src/config/loader'
import { KeyType } from '../src/types'
import { setLogLevel } from '../src/utils/log'
import { limitedShareLookup, refuseShareLookup } from '../src/utils/shareLookupLimit'

const req = (ip: string) => ({ ip }) as never

beforeEach(() => {
  setLogLevel('error')
})

const found = async () => ({ valid: true })
const missing = async () => ({ valid: false })

/** Seconds a visitor at `ip` has to wait before looking up a link, or 0. */
const wait = async (ip: string, key = 'known') =>
  (await limitedShareLookup(req(ip), key, KeyType.key, found)).retryAfter ?? 0
const miss = (ip: string, key = 'unknown') => limitedShareLookup(req(ip), key, KeyType.key, missing)

/** Lookups that stay open until `answer` is called with what Immich says. */
function slowImmich () {
  let answer!: (valid: boolean) => void
  const reply = new Promise<{ valid: boolean }>(resolve => { answer = valid => resolve({ valid }) })
  const asked: string[] = []
  return {
    answer,
    asked,
    lookUp: (ip: string, key: string, keyType = KeyType.key) => limitedShareLookup(req(ip), key, keyType, () => { asked.push(key); return reply })
  }
}

describe('unknown share limit', () => {
  it('refuses lookups from an address past IPP_INVALID_SHARE_LIMIT misses, for up to a minute', async () => {
    loadConfig({ env: { IPP_INVALID_SHARE_LIMIT: '3' } })
    for (let i = 0; i < 3; i++) {
      expect(await wait('192.0.2.10')).toBe(0)
      await miss('192.0.2.10')
    }
    const seconds = await wait('192.0.2.10')
    expect(seconds).toBeGreaterThan(1)
    expect(seconds).toBeLessThanOrEqual(60)
    expect(await wait('192.0.2.11')).toBe(0)
  })

  it('counts an IPv6 /64 as one visitor, and is off at 0', async () => {
    loadConfig({ env: { IPP_INVALID_SHARE_LIMIT: '2' } })
    await miss('2001:db8:5:6::1')
    await miss('2001:db8:5:6::2')
    expect(await wait('2001:db8:5:6::3')).toBeGreaterThan(0)

    loadConfig({ env: { IPP_INVALID_SHARE_LIMIT: '0' } })
    await Promise.all(Array.from({ length: 10 }, (_, n) => miss('192.0.2.50', 'k' + n)))
    expect(await wait('192.0.2.50')).toBe(0)
  })

  it('asks Immich no more often for guesses sent all at once', async () => {
    loadConfig({ env: { IPP_INVALID_SHARE_LIMIT: '3' } })
    const immich = slowImmich()
    const guesses = Array.from({ length: 50 }, (_, n) => immich.lookUp('192.0.2.20', 'guess-' + n))
    expect(immich.asked).toHaveLength(3)
    immich.answer(false)
    const results = await Promise.all(guesses)
    expect(results.filter(result => result.retryAfter === 1)).toHaveLength(47)
    expect(await wait('192.0.2.20')).toBeGreaterThan(1)
  })

  it('counts misses and open lookups together', async () => {
    loadConfig({ env: { IPP_INVALID_SHARE_LIMIT: '3' } })
    await miss('192.0.2.21')
    await miss('192.0.2.21')
    const immich = slowImmich()
    const open = immich.lookUp('192.0.2.21', 'a')
    expect(await wait('192.0.2.21', 'b')).toBe(1)
    expect(await wait('192.0.2.22', 'b')).toBe(0)
    immich.answer(true)
    await open
    expect(await wait('192.0.2.21', 'b')).toBe(0)
  })

  it('lets one gallery ask for all its thumbnails at once', async () => {
    loadConfig({ env: { IPP_INVALID_SHARE_LIMIT: '3' } })
    const immich = slowImmich()
    const thumbnails = Array.from({ length: 200 }, () => immich.lookUp('192.0.2.23', 'album'))
    expect(immich.asked).toHaveLength(200)
    immich.answer(true)
    expect((await Promise.all(thumbnails)).every(result => result.retryAfter === undefined)).toBe(true)
    expect(await wait('192.0.2.23')).toBe(0)
  })

  it('does not count a lookup Immich could not answer, and frees its place', async () => {
    loadConfig({ env: { IPP_INVALID_SHARE_LIMIT: '1' } })
    const down = () => limitedShareLookup(req('192.0.2.24'), 'x', KeyType.key, async () => { throw new Error('ECONNREFUSED') })
    await expect(down()).rejects.toThrow('ECONNREFUSED')
    await expect(down()).rejects.toThrow('ECONNREFUSED')
    expect(await wait('192.0.2.24')).toBe(0)
  })

  it('answers 429 with Retry-After and no-store', () => {
    const headers: Record<string, string> = {}
    let status = 0
    const res = {
      set (name: string, value: string) { headers[name] = value; return this },
      status (code: number) { status = code; return this },
      send () { return this }
    }
    refuseShareLookup(res as never, 42)
    expect(status).toBe(429)
    expect(headers['Retry-After']).toBe('42')
    expect(headers['Cache-Control']).toContain('no-store')
  })
})
