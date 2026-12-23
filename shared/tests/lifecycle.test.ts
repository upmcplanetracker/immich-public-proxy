import { describe, it, expect, afterEach, vi } from 'vitest'
import express from 'express'
import { Agent, createServer, get } from 'http'
import type { AddressInfo } from 'net'
import { sessionKey } from '../src/encrypt'
import { listenPort } from '../src/healthcheck'
import { listen, publicBaseUrl, runtimeEnvProblems } from '../src/runtime'
import { backgroundWork, finishBeforeExit } from '../src/utils/background'
import { sanitize } from '../src/utils/sanitize'
import { cachedPromise, TtlLruCache } from '../src/utils/ttlLruCache'

// Startup, restart and shutdown, and the environment they read

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('listen', () => {
  it('exits with an error when the port is taken, rather than report that it is listening', async () => {
    const lines: string[] = []
    for (const fn of ['log', 'warn', 'error'] as const) vi.spyOn(console, fn).mockImplementation((l: string) => { lines.push(l) })
    const taken = createServer()
    await new Promise<void>(resolve => taken.listen(0, resolve))
    vi.stubEnv('IPP_PORT', String((taken.address() as AddressInfo).port))
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })))
    const events = ['uncaughtException', 'unhandledRejection', 'SIGTERM', 'SIGINT'] as const
    const before = events.map(event => process.listeners(event as never))

    const exited = new Promise(resolve => {
      vi.spyOn(process, 'exit').mockImplementation(((code: number) => { resolve(code) }) as never)
    })
    listen(express(), 'Test service')
    expect(await exited).toBe(1)
    expect(lines.some(line => /Could not listen/.test(line))).toBe(true)

    events.forEach((event, i) => {
      for (const listener of process.listeners(event as never)) {
        if (!before[i].includes(listener as never)) process.removeListener(event, listener as never)
      }
    })
    taken.close()
  })

  it('on SIGTERM lets a request finish, then closes its kept-alive connection rather than wait for the proxy to', async () => {
    for (const fn of ['log', 'warn', 'error'] as const) vi.spyOn(console, fn).mockImplementation(() => {})
    vi.stubEnv('IPP_PORT', '45871')
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })))
    const events = ['uncaughtException', 'unhandledRejection', 'SIGTERM', 'SIGINT'] as const
    const before = events.map(event => process.listeners(event as never))
    const exited = new Promise(resolve => {
      vi.spyOn(process, 'exit').mockImplementation(((code: number) => { resolve(code) }) as never)
    })
    const app = express()
    app.get('/', (_req, res) => { setTimeout(() => res.send('done'), 300) })
    const server = listen(app, 'Test service')
    await new Promise(resolve => server.once('listening', resolve))
    // A proxy in front keeps idle connections for up to two minutes
    expect(server.keepAliveTimeout).toBeGreaterThan(120_000)

    const agent = new Agent({ keepAlive: true })
    const body = new Promise<string>((resolve, reject) => {
      get({ host: '127.0.0.1', port: 45871, agent }, res => {
        let text = ''
        res.on('data', part => { text += part }).on('end', () => resolve(text))
      }).on('error', reject)
    })
    await new Promise(resolve => setTimeout(resolve, 100))
    const started = Date.now()
    process.listeners('SIGTERM').at(-1)!('SIGTERM')
    expect(await body).toBe('done')
    expect(await exited).toBe(0)
    expect(Date.now() - started).toBeLessThan(3000)

    agent.destroy()
    events.forEach((event, i) => {
      for (const listener of process.listeners(event as never)) {
        if (!before[i].includes(listener as never)) process.removeListener(event, listener as never)
      }
    })
  })
})

describe('environment', () => {
  it('uses 3000 for anything that is not a port number', () => {
    for (const raw of ['', 'abc', '0', '-1', '99999', '80.5', undefined]) expect(listenPort(raw)).toBe(3000)
    expect(listenPort('8080')).toBe(8080)
  })

  it('names each mistake, and nothing when all is well', () => {
    expect(runtimeEnvProblems({ TZ: 'America/New_York', IPP_PORT: '3003', PUBLIC_BASE_URL: 'https://photos.example.com' })).toEqual([])
    expect(runtimeEnvProblems({ TZ: ':UTC' })).toEqual([])
    const problems = runtimeEnvProblems({ TZ: 'America/NewYork', IPP_PORT: '99999', PUBLIC_BASE_URL: '"https://x"', IPP_SESSION_SECRET: 'short-one' })
    expect(problems.map(p => p.split(/[= ]/)[0])).toEqual(['IPP_PORT', 'TZ', 'PUBLIC_BASE_URL', 'IPP_SESSION_SECRET'])
    expect(problems.join()).not.toContain('short-one')
  })
})

describe('publicBaseUrl', () => {
  it('drops spaces and trailing slashes, which would double the slash in every link', () => {
    vi.stubEnv('PUBLIC_BASE_URL', ' https://photos.example.com// ')
    expect(publicBaseUrl()).toBe('https://photos.example.com')
    vi.stubEnv('PUBLIC_BASE_URL', '')
    expect(publicBaseUrl()).toBeUndefined()
  })
})

describe('sessionKey', () => {
  it('is the same after a restart with IPP_SESSION_SECRET, and differs by purpose', () => {
    vi.stubEnv('IPP_SESSION_SECRET', 'x'.repeat(32))
    expect(sessionKey('a')).toEqual(sessionKey('a'))
    expect(sessionKey('a')).not.toEqual(sessionKey('b'))
    expect(sessionKey('a')).toHaveLength(32)
  })

  it('is random without a secret, or with one too short to be safe', () => {
    for (const secret of ['', 'short']) {
      vi.stubEnv('IPP_SESSION_SECRET', secret)
      expect(sessionKey('a')).not.toEqual(sessionKey('a'))
    }
  })
})

describe('backgroundWork', () => {
  it('waits for everything handed over, failures and late additions included', async () => {
    const done: string[] = []
    const work = async (name: string, ms: number) => {
      await new Promise(resolve => setTimeout(resolve, ms))
      done.push(name)
    }
    finishBeforeExit(work('first', 5).then(() => { finishBeforeExit(work('second', 5)) }))
    finishBeforeExit(Promise.reject(new Error('lost'))).catch(() => {})
    await backgroundWork()
    expect(done).toEqual(['first', 'second'])
  })
})

describe('sanitize', () => {
  it('never leaves half an emoji, which encodeURIComponent throws on', () => {
    const name = sanitize('a'.repeat(253) + '😀')
    expect(() => encodeURIComponent(name)).not.toThrow()
    expect(sanitize('party 🎉')).toBe('party 🎉')
  })

  it('removes a trailing run of dots and spaces, and only that', () => {
    expect(sanitize('a. b.. . ')).toBe('a. b')
    expect(sanitize('a. .', '_')).toBe('a_')
  })

  it('handles a long run of dots inside a name in linear time', () => {
    const started = performance.now()
    sanitize('.'.repeat(200_000) + 'x')
    // Quadratic matching took over 10 seconds here; linear takes a few milliseconds
    expect(performance.now() - started).toBeLessThan(1000)
  })
})

describe('cachedPromise', () => {
  it('does not evict the entry that replaced a slow failure', async () => {
    const cache = new TtlLruCache<Promise<string>>({ ttlMs: 5, max: 10 })
    let fail!: (e: Error) => void
    const slow = cachedPromise(cache, 'k', () => new Promise((_resolve, reject) => { fail = reject }))
    await new Promise(resolve => setTimeout(resolve, 10))
    cache.set('k', Promise.resolve('fresh'))
    fail(new Error('late'))
    await slow.catch(() => {})
    expect(await cache.get('k')).toBe('fresh')
  })
})
