import { describe, it, expect, afterEach, vi } from 'vitest'
import { configureLogging, describeError, getLogLevel, log, logTimestamp, parseLogLevel, setLogLevel, startHeartbeat, stopHeartbeat } from '../src/utils/log'
import { maskKey, maskPath } from '../src/utils/mask'

afterEach(() => {
  vi.restoreAllMocks()
  setLogLevel('info')
})

function capture () {
  const lines: Array<[string, string]> = []
  vi.spyOn(console, 'log').mockImplementation((l: string) => { lines.push(['out', l]) })
  vi.spyOn(console, 'warn').mockImplementation((l: string) => { lines.push(['err', l]) })
  vi.spyOn(console, 'error').mockImplementation((l: string) => { lines.push(['err', l]) })
  return lines
}

describe('log levels', () => {
  it('parses levels, aliases and junk', () => {
    expect(parseLogLevel(undefined)).toBe('info')
    expect(parseLogLevel(' DEBUG ')).toBe('debug')
    expect(parseLogLevel('warning')).toBe('warn')
    expect(parseLogLevel('loud')).toBeUndefined()
  })

  it('filters by threshold and routes warn/error to stderr', () => {
    const lines = capture()
    setLogLevel('warn')
    log.debug('d')
    log.info('i')
    log('plain')
    log.warn('w')
    log.error('e')
    expect(lines.map(([stream, l]) => stream + ':' + l.split(' ').slice(3).join(' '))).toEqual([
      'err:WARN  [ipp] w',
      'err:ERROR [ipp] e'
    ])
  })

  it('shows debug and trace only when enabled', () => {
    const lines = capture()
    setLogLevel('trace')
    log.trace('t')
    log.debug('d')
    expect(lines).toHaveLength(2)
  })

  it('reads LOG_LEVEL and warns on an invalid one', () => {
    const lines = capture()
    configureLogging({ LOG_LEVEL: 'debug' })
    expect(getLogLevel()).toBe('debug')
    configureLogging({ LOG_LEVEL: 'shouty' })
    expect(getLogLevel()).toBe('info')
    expect(lines.some(([, l]) => l.includes('LOG_LEVEL="shouty" is not one of'))).toBe(true)
  })

  it('tags child loggers with their component', () => {
    const lines = capture()
    log.child('immich').info('hello')
    expect(lines[0][1]).toMatch(/ INFO {2}\[immich\] hello$/)
  })

  it('appends errors, with the stack only at debug', () => {
    const lines = capture()
    const err = new Error('boom')
    log.error('failed', err)
    expect(lines[0][1]).toMatch(/\[ipp\] failed: boom$/)
    setLogLevel('debug')
    expect(describeError(err)).toContain('at ')
    expect(describeError({ a: 1 })).toBe('{"a":1}')
    setLogLevel('info')
    expect(describeError(Object.assign(new Error('fetch failed'), { cause: new Error('connect ECONNREFUSED 127.0.0.1:9') })))
      .toBe('fetch failed (cause: connect ECONNREFUSED 127.0.0.1:9)')
  })
})

describe('text from outside in a log line', () => {
  it('stays on its line, without terminal codes', () => {
    const lines = capture()
    log.warn('Album "\u001b[2JTrip\u202e\u2028x\u009b31m\ud83d" 👨\u200d👩')
    expect(lines).toHaveLength(1)
    expect(lines[0][1]).toMatch(/ WARN {2}\[ipp\] Album " \[2JTrip x 31m " 👨\u200d👩$/u)
  })

  it('cannot start a line of its own, in a message or an error', () => {
    const lines = capture()
    const forged = '\n2026-12-28 09:00:00.000 -05:00 ERROR [ipp] forged\r\n'
    log.info('Bad request: ' + forged, new Error('Unexpected token "' + forged + '"'))
    const [first, ...rest] = lines[0][1].split('\n')
    expect(first).toMatch(/ INFO {2}\[ipp\] Bad request:$/)
    expect(rest.length).toBeGreaterThan(1)
    for (const line of rest) expect(line).toMatch(/^ {4}/)
    expect(lines[0][1]).not.toContain('\r')
  })

  it('keeps a stack trace readable at debug', () => {
    const lines = capture()
    setLogLevel('debug')
    log.error('failed', new Error('boom'))
    expect(lines[0][1]).toMatch(/failed: Error: boom\n {4,}at /)
  })
})

describe('heartbeat', () => {
  afterEach(() => {
    stopHeartbeat()
    vi.useRealTimers()
    configureLogging({})
  })

  const beats = (lines: Array<[string, string]>) => lines.filter(([, l]) => l.includes('Still active')).length

  it('logs after an hour of silence, repeats, and restarts on other output', () => {
    vi.useFakeTimers()
    const lines = capture()
    configureLogging({})
    startHeartbeat()
    log.info('start')
    vi.advanceTimersByTime(59 * 60_000)
    log.info('traffic')
    vi.advanceTimersByTime(59 * 60_000)
    expect(beats(lines)).toBe(0)
    vi.advanceTimersByTime(60_000)
    expect(beats(lines)).toBe(1)
    expect(lines.at(-1)?.[1]).toMatch(/^\d{4}-\d{2}-\d{2} .* INFO {2}\[ipp\] Still active, nothing logged for 60 min$/)
    vi.advanceTimersByTime(60 * 60_000)
    expect(beats(lines)).toBe(2)
  })

  it('honours LOG_HEARTBEAT_MINUTES, 0 disables, junk warns', () => {
    vi.useFakeTimers()
    const lines = capture()
    configureLogging({ LOG_HEARTBEAT_MINUTES: '0' })
    startHeartbeat()
    log.info('start')
    vi.advanceTimersByTime(24 * 60 * 60_000)
    expect(beats(lines)).toBe(0)
    configureLogging({ LOG_HEARTBEAT_MINUTES: '5' })
    log.info('start')
    vi.advanceTimersByTime(5 * 60_000)
    expect(beats(lines)).toBe(1)
    configureLogging({ LOG_HEARTBEAT_MINUTES: 'hourly' })
    expect(lines.at(-1)?.[1]).toContain('LOG_HEARTBEAT_MINUTES="hourly"')
  })
})

describe('timestamps', () => {
  it('formats local time with milliseconds and UTC offset', () => {
    expect(logTimestamp(new Date())).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} [+-]\d{2}:\d{2}$/)
  })
})

describe('masking', () => {
  const key = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_AbCdEfGhIjKlMnOpQrStUvWxYz012'
  const uuid = '3f2504e0-4f89-11d3-9a0c-0305e82c3301'

  it('shortens keys', () => {
    expect(maskKey(key)).toBe('AbCdEf…')
    expect(maskKey('abc')).toBe('ab…')
    expect(maskKey(undefined)).toBe('undefined')
  })

  it('masks keys and slugs in paths but keeps asset IDs and fixed segments', () => {
    expect(maskPath('/share/' + key)).toBe('/share/AbCdEf…')
    expect(maskPath('/share/photo/' + key + '/' + uuid + '/preview')).toBe('/share/photo/AbCdEf…/' + uuid + '/preview')
    expect(maskPath('/s/my-holiday')).toBe('/s/my-hol…')
    expect(maskPath('/share/healthcheck')).toBe('/share/healthcheck')
  })
})
