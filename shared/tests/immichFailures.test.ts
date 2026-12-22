import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { fetchImmich, ImmichUnavailableError, immichUrlProblem } from '../src/immich/client'
import { fetchSharedLink } from '../src/immich/share'

/*
  Immich being down says nothing about a share. Read as "no such share" it
  locks the visitor out as a scanner; read as "wrong password" it locks them
  out of the share, and after enough visitors locks out everyone.
*/

const LINK = { key: 'real-key', type: 'INDIVIDUAL', assets: [], expiresAt: null }
let keys = 0
const freshKey = () => 'failure-key-' + (++keys)

/** Answer the login and the lookup with these, each built anew per call. */
function immich (answers: { login?: () => Response, me?: () => Response }) {
  const mock = vi.fn(async (url: string) => url.includes('/shared-links/login')
    ? (answers.login ?? (() => { throw new Error('no login expected') }))()
    : (answers.me ?? (() => Response.json(LINK)))())
  vi.stubGlobal('fetch', mock)
  return mock
}

beforeEach(() => {
  process.env.IMMICH_URL = 'http://immich.test'
  for (const fn of ['log', 'warn', 'error'] as const) vi.spyOn(console, fn).mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('fetchSharedLink', () => {
  it('rejects, rather than calling the share invalid, for a 5xx, a page or a cut-off body', async () => {
    const answers = [
      () => Response.json({ message: 'boom' }, { status: 500 }),
      () => new Response('<html>Bad gateway</html>', { status: 500, headers: { 'Content-Type': 'text/html' } }),
      () => new Response('{"key":"real', { headers: { 'Content-Type': 'application/json' } }),
      () => Response.json({ hello: 'world' }),
      () => Response.json(null)
    ]
    for (const me of answers) {
      immich({ me })
      await expect(fetchSharedLink(freshKey())).rejects.toThrow(ImmichUnavailableError)
    }
  })

  it('still calls an unknown key invalid, and a 4xx too', async () => {
    immich({ me: () => Response.json({ message: 'Invalid share key' }, { status: 401 }) })
    expect(await fetchSharedLink(freshKey())).toEqual({ valid: false })
    immich({ me: () => Response.json({ message: 'Bad request' }, { status: 400 }) })
    expect(await fetchSharedLink(freshKey())).toEqual({ valid: false })
  })

  it('closes a share whose expiry has passed or cannot be read', async () => {
    for (const expiresAt of ['2020-01-01T00:00:00.000Z', 'soon']) {
      immich({ me: () => Response.json({ ...LINK, expiresAt }) })
      expect(await fetchSharedLink(freshKey())).toEqual({ valid: false })
    }
    immich({ me: () => Response.json({ ...LINK, expiresAt: '2999-01-01T00:00:00.000Z' }) })
    expect((await fetchSharedLink(freshKey())).valid).toBe(true)
  })
})

describe('password login', () => {
  const locked = () => Response.json({ message: 'Password required' }, { status: 401 })

  it('does not turn an outage, a redirect or a missing token into a wrong password', async () => {
    const logins = [
      () => Response.json({}, { status: 500 }),
      () => new Response(null, { status: 302, headers: { Location: 'https://immich.test/' } }),
      () => Response.json({}, { status: 201 })
    ]
    for (const login of logins) {
      immich({ login, me: locked })
      await expect(fetchSharedLink(freshKey(), undefined, 'right')).rejects.toThrow(ImmichUnavailableError)
    }
  })

  it('reports a password Immich refused as required', async () => {
    immich({ login: () => Response.json({ message: 'Invalid password' }, { status: 401 }), me: locked })
    expect(await fetchSharedLink(freshKey(), undefined, 'wrong')).toEqual({ valid: true, passwordRequired: true })
  })
})

describe('fetchImmich', () => {
  const reset = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } })

  it('retries a GET over a dead pooled connection or a gateway error, and never a POST', async () => {
    vi.useFakeTimers()
    const mock = vi.fn()
      .mockRejectedValueOnce(reset())
      .mockResolvedValueOnce(new Response('', { status: 502 }))
      .mockResolvedValueOnce(new Response('photo'))
    vi.stubGlobal('fetch', mock)
    const got = fetchImmich('http://immich.test/api/assets/1')
    await vi.advanceTimersByTimeAsync(5000)
    expect(await (await got).text()).toBe('photo')

    mock.mockReset().mockRejectedValue(reset())
    await expect(fetchImmich('http://immich.test/api/x', { method: 'POST' })).rejects.toThrow(ImmichUnavailableError)
    expect(mock).toHaveBeenCalledTimes(1)
  })

  it('gives up on an Immich that accepts the connection and never answers', async () => {
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason))
    })))
    await expect(fetchImmich('http://immich.test/api/x', {}, 20)).rejects.toThrow(ImmichUnavailableError)
  })

  it('passes the caller\'s own abort on as it is', async () => {
    const controller = new AbortController()
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => { init.signal!.throwIfAborted() }))
    controller.abort()
    await expect(fetchImmich('http://immich.test/api/x', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('immichUrlProblem', () => {
  it('accepts a usable address and explains the usual mistakes', () => {
    for (const url of ['http://immich:2283', ' https://photos.example.com/ ', 'http://[::1]:2283', 'http://host/immich']) {
      expect(immichUrlProblem(url), url).toBeUndefined()
    }
    expect(immichUrlProblem('')).toMatch(/not set/)
    expect(immichUrlProblem('"http://immich:2283"')).toMatch(/quotes/)
    expect(immichUrlProblem('immich:2283')).toMatch(/must start with http/)
    expect(immichUrlProblem('http://immich:2283/api/')).toMatch(/\/api/)
    const secret = immichUrlProblem('http://user:hunter2@immich')
    expect(secret).toMatch(/password/)
    expect(secret).not.toContain('hunter2')
  })
})
