import { describe, it, expect, afterEach, vi } from 'vitest'
import { ConfigError, loadConfig } from '../src/config/loader'
import { getConfigOption } from '../src/config/access'
import { envNameFor, OPTIONS } from '../src/config/schema'
import { setLogLevel } from '../src/utils/log'

/** Load config from exactly these variables (not the test process's env). */
function loadEnv (env: Record<string, string>) {
  return loadConfig({ env })
}

afterEach(() => {
  vi.restoreAllMocks()
  loadConfig({ env: {} })
  setLogLevel('info')
})

describe('env names', () => {
  it('derives upper snake case from the dotted path', () => {
    expect(envNameFor('ipp.gallery.singleImage')).toBe('IPP_GALLERY_SINGLE_IMAGE')
    expect(envNameFor('ipp.showMetadata.exif.dateTimeOriginal')).toBe('IPP_SHOW_METADATA_EXIF_DATE_TIME_ORIGINAL')
    expect(envNameFor('ipp.upload.maxFileSize')).toBe('IPP_UPLOAD_MAX_FILE_SIZE')
    expect(envNameFor('ipp.showMetadata.location.gps')).toBe('IPP_SHOW_METADATA_LOCATION_GPS')
  })

  it('gives every option a unique variable that does not clash with runtime ones', () => {
    const names = OPTIONS.map(o => o.env)
    expect(new Set(names).size).toBe(names.length)
    expect(names).not.toContain('IPP_PORT')
    expect(names).not.toContain('IPP_CONFIG')
  })

  it('has a default that its own parser accepts, for every option', () => {
    for (const o of OPTIONS) {
      const raw = typeof o.default === 'string' ? o.default : JSON.stringify(o.default)
      const parsed = o.parse(raw)
      expect(parsed, o.env).toEqual({ ok: true, value: o.default })
    }
  })
})

describe('loadConfig from env', () => {
  it('uses the schema defaults with no variables set', () => {
    loadEnv({})
    expect(getConfigOption('ipp.allowDownload')).toBe(0)
    expect(getConfigOption('ipp.downloadedFilename')).toBe(2)
    expect(getConfigOption('ipp.gallery.singleVideo')).toBe(true)
    expect(getConfigOption('ipp.showMetadata.location.webLink')).toBe(true)
    expect(getConfigOption('ipp.responseHeaders')).toEqual({ 'Cache-Control': 'public, max-age=86400' })
  })

  it('parses booleans in the usual spellings', () => {
    for (const [raw, value] of [['true', true], ['FALSE', false], ['1', true], ['0', false], ['yes', true], ['off', false]] as const) {
      loadEnv({ IPP_GALLERY_SINGLE_IMAGE: raw })
      expect(getConfigOption('ipp.gallery.singleImage'), raw).toBe(value)
    }
  })

  it('parses numbers to numbers, so strict comparisons at call sites work', () => {
    loadEnv({ IPP_ALLOW_DOWNLOAD: '2', IPP_SHARE_CACHE_TIME: ' 30 ', IPP_UPLOAD_CHUNK_SIZE: '2.5' })
    expect(getConfigOption('ipp.allowDownload')).toBe(2)
    expect(getConfigOption('ipp.shareCacheTime')).toBe(30)
    expect(getConfigOption('ipp.upload.chunkSize')).toBe(2.5)
  })

  it('parses enums, JSON objects and the mixed-type options', () => {
    loadEnv({
      IPP_MAX_ZOOM_QUALITY: 'fullsize',
      IPP_LIGHTBOX_OPTIONS: '{"wheelToZoom": true}',
      IPP_GALLERY_GROUP_BY_DATE: 'day',
      IPP_CUSTOM_INVALID_RESPONSE: 'drop'
    })
    expect(getConfigOption('ipp.maxZoomQuality')).toBe('fullsize')
    expect(getConfigOption('ipp.lightbox.options')).toEqual({ wheelToZoom: true })
    expect(getConfigOption('ipp.gallery.groupByDate')).toBe('day')
    expect(getConfigOption('ipp.customInvalidResponse')).toBeNull()

    loadEnv({ IPP_CUSTOM_INVALID_RESPONSE: '403', IPP_GALLERY_GROUP_BY_DATE: 'true' })
    expect(getConfigOption('ipp.customInvalidResponse')).toBe(403)
    expect(getConfigOption('ipp.gallery.groupByDate')).toBe(true)

    loadEnv({ IPP_CUSTOM_INVALID_RESPONSE: 'https://example.com' })
    expect(getConfigOption('ipp.customInvalidResponse')).toBe('https://example.com')
  })

  it('keeps an empty value for text options, and treats it as unset for others', () => {
    loadEnv({ IPP_UPLOAD_URL: '', IPP_UPLOAD_NOTICE: '', IPP_ALLOW_DOWNLOAD: '' })
    expect(getConfigOption('ipp.uploadUrl')).toBe('')
    expect(getConfigOption('ipp.upload.notice')).toBe('')
    expect(getConfigOption('ipp.allowDownload')).toBe(0)
  })

  it('warns and keeps the default for an invalid value', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    loadEnv({ IPP_ALLOW_DOWNLOAD: '5', IPP_SHARE_CACHE_TIME: 'soon', IPP_RESPONSE_HEADERS: '[1]', IPP_MOTION_PHOTOS: 'maybe' })
    expect(getConfigOption('ipp.allowDownload')).toBe(0)
    expect(getConfigOption('ipp.shareCacheTime')).toBe(120)
    expect(getConfigOption('ipp.responseHeaders')).toHaveProperty('Cache-Control')
    expect(getConfigOption('ipp.motionPhotos')).toBe(true)
    const lines = warn.mock.calls.map(c => String(c[0]))
    expect(lines.some(l => l.includes('IPP_ALLOW_DOWNLOAD="5" is invalid (expected one of 0, 1, 2)'))).toBe(true)
    expect(lines.some(l => l.includes('IPP_SHARE_CACHE_TIME="soon" is invalid'))).toBe(true)
    expect(lines.some(l => l.includes('IPP_RESPONSE_HEADERS'))).toBe(true)
    expect(lines.some(l => l.includes('IPP_MOTION_PHOTOS'))).toBe(true)
  })

  it('warns about unknown IPP_ variables and suggests the likely option', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    loadEnv({ IPP_GALERY_SINGLE_IMAGE: 'true', IPP_PORT: '3000', IPP_TOTALLY_MADE_UP_THING: 'x' })
    const lines = warn.mock.calls.map(c => String(c[0]))
    expect(lines.some(l => l.includes('Unknown variable IPP_GALERY_SINGLE_IMAGE') && l.includes('Did you mean IPP_GALLERY_SINGLE_IMAGE?'))).toBe(true)
    expect(lines.some(l => l.includes('IPP_TOTALLY_MADE_UP_THING') && !l.includes('Did you mean'))).toBe(true)
    expect(lines.some(l => l.includes('IPP_PORT'))).toBe(false)
  })

  it('refuses to start with a legacy JSON config variable', () => {
    expect(() => loadEnv({ CONFIG: '{"ipp":{}}' })).toThrow(ConfigError)
    expect(() => loadEnv({ IPP_CONFIG: '/app/config.json' })).toThrow(/IPP_CONFIG set, but this build reads no JSON config/)
    expect(() => loadEnv({ CONFIG: '' })).not.toThrow()
  })

  it('applies test overrides as raw values on top of env', () => {
    loadConfig({ env: { IPP_ALLOW_DOWNLOAD: '1' }, overrides: { ipp: { allowDownload: 'weird', lightbox: { options: { a: 1 } } } } })
    expect(getConfigOption('ipp.allowDownload')).toBe('weird')
    expect(getConfigOption('ipp.lightbox.options')).toEqual({ a: 1 })
  })

  it('returns the call-site default for a path that is not an option', () => {
    loadEnv({})
    expect(getConfigOption('ipp.noSuchThing', 'fallback')).toBe('fallback')
  })
})

describe('values damaged by systemd Environment= word splitting', () => {
  it('rejects a CSP cut at its first space, keeping the working default', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    loadEnv({ IPP_CONTENT_SECURITY_POLICY: 'default-src' })
    expect(getConfigOption('ipp.contentSecurityPolicy')).toContain("default-src 'self'")
    expect(String(warn.mock.calls[0][0])).toMatch(/has no sources.*Environment= lines/)
  })

  it('still accepts valueless CSP directives', () => {
    loadEnv({ IPP_CONTENT_SECURITY_POLICY: "default-src 'self'; upgrade-insecure-requests" })
    expect(getConfigOption('ipp.contentSecurityPolicy')).toBe("default-src 'self'; upgrade-insecure-requests")
  })

  it('rejects a trust-proxy list cut after its first comma', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    loadEnv({ IPP_TRUST_PROXY: 'loopback,' })
    expect(getConfigOption('ipp.trustProxy')).toBe('loopback, linklocal, uniquelocal')
    expect(String(warn.mock.calls[0][0])).toContain('ends with a comma')
  })

  it('rejects values that would crash or break every response', () => {
    const problems: Array<[string, string, string]> = [
      ['IPP_TRUST_PROXY', '300.0.0.1', 'ipp.trustProxy'],
      ['IPP_TRUST_PROXY', '10.0.0.0/33', 'ipp.trustProxy'],
      ['IPP_TRUST_PROXY', ':::', 'ipp.trustProxy'],
      ['IPP_CONTENT_SECURITY_POLICY', 'default-src \u2018self\u2019', 'ipp.contentSecurityPolicy'],
      ['IPP_RESPONSE_HEADERS', '{"Bad Name": "x"}', 'ipp.responseHeaders'],
      ['IPP_RESPONSE_HEADERS', '{"X-A": "line\\nbreak"}', 'ipp.responseHeaders'],
      ['IPP_RESPONSE_HEADERS', '{"X-A": {"nested": true}}', 'ipp.responseHeaders'],
      ['IPP_CUSTOM_INVALID_RESPONSE', '100', 'ipp.customInvalidResponse'],
      ['IPP_CUSTOM_INVALID_RESPONSE', 'https://', 'ipp.customInvalidResponse'],
      ['IPP_SHUTDOWN_TIMEOUT', '9999999', 'ipp.shutdownTimeout'],
      ['IPP_UPLOAD_NOTIFY_TIMEOUT', '0', 'ipp.upload.notifyTimeout']
    ]
    for (const [name, value, path] of problems) {
      loadConfig({ env: { [name]: value } })
      expect(getConfigOption(path), name + '=' + value).toEqual(OPTIONS.find(o => o.path === path)!.default)
    }
  })

  it('keeps a header given as a number instead of dropping it', () => {
    loadConfig({ env: { IPP_UPLOAD_NOTIFY_HEADERS: '{"X-Priority": 5}' } })
    expect(getConfigOption('ipp.upload.notifyHeaders')).toEqual({ 'X-Priority': '5' })
  })

  it('never logs a refused header value, which may be a token', () => {
    const lines: string[] = []
    vi.spyOn(console, 'warn').mockImplementation((line: string) => { lines.push(line) })
    loadConfig({ env: { IPP_UPLOAD_NOTIFY_HEADERS: '{"Authorization": "s3cret\\n"}' } })
    expect(lines).toHaveLength(1)
    expect(lines[0]).not.toContain('s3cret')
  })

  it('explains JSON whose quotes were stripped', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    loadEnv({ IPP_RESPONSE_HEADERS: '{Cache-Control:public, max-age=2592000}' })
    expect(String(warn.mock.calls[0][0])).toContain('stripped of quotes')
  })

  it('validates the expiry date locale against dayjs', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    loadEnv({ IPP_GALLERY_EXPIRY_DATE_LOCALE: 'de' })
    expect(getConfigOption('ipp.gallery.expiryDateLocale')).toBe('de')
    loadEnv({ IPP_GALLERY_EXPIRY_DATE_LOCALE: 'true' })
    expect(getConfigOption('ipp.gallery.expiryDateLocale')).toBe('')
    expect(warn).toHaveBeenCalled()
  })
})

describe('service addresses', () => {
  it('refuses a webhook URL that fetch cannot send to, without logging it', () => {
    const lines: string[] = []
    const warn = vi.spyOn(console, 'warn').mockImplementation((l: string) => { lines.push(l) })
    for (const url of ['https://user:hunter2@ntfy.test/topic', 'ntfy.test/hunter2', 'ftp://ntfy.test/hunter2']) {
      loadConfig({ env: { IPP_UPLOAD_NOTIFY_URL: url } })
      expect(getConfigOption('ipp.upload.notifyUrl')).toBe('')
    }
    expect(lines).toHaveLength(3)
    expect(lines.join()).toContain('IPP_UPLOAD_NOTIFY_HEADERS')
    expect(lines.join()).not.toContain('hunter2')
    loadConfig({ env: { IPP_UPLOAD_NOTIFY_URL: 'https://ntfy.test/topic' } })
    expect(getConfigOption('ipp.upload.notifyUrl')).toBe('https://ntfy.test/topic')
    warn.mockRestore()
  })

  it('warns about an upload address that would hide the button', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const url of ['upload', '//evil.test', 'photos.test/upload']) {
      loadConfig({ env: { IPP_UPLOAD_URL: url } })
      expect(getConfigOption('ipp.uploadUrl')).toBe('/upload')
    }
    expect(warn).toHaveBeenCalledTimes(3)
    for (const url of ['', '/send', 'https://upload.test']) {
      loadConfig({ env: { IPP_UPLOAD_URL: url } })
      expect(getConfigOption('ipp.uploadUrl')).toBe(url)
    }
    warn.mockRestore()
  })
})
