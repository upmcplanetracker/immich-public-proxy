import { describe, it, expect, afterEach, vi } from 'vitest'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { countMetric, renderMetrics, startMetrics } from '../src/metrics'
import { runtimeEnvProblems } from '../src/runtime'

afterEach(() => { vi.restoreAllMocks() })

/** A port nothing is listening on. */
async function freePort (): Promise<string> {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, resolve))
  const { port } = server.address() as AddressInfo
  await new Promise(resolve => server.close(resolve))
  return String(port)
}

describe('metrics', () => {
  it('has every series at 0 before its first event, then counts', () => {
    expect(renderMetrics('upload', '1.2.3')).toContain('ipp_uploads_total{result="failed"} 0\n')
    countMetric('ipp_uploads_total', 'failed')
    countMetric('ipp_upload_bytes_total', '', 500)
    const text = renderMetrics('upload', '1.2.3')
    expect(text).toContain('ipp_uploads_total{result="failed"} 1\n')
    expect(text).toContain('ipp_upload_bytes_total 500\n')
    expect(text).toContain('ipp_build_info{component="upload",version="1.2.3"} 1\n')
    // Each line is a comment or `name{labels} number`
    for (const line of text.trimEnd().split('\n')) expect(line).toMatch(/^(# (HELP|TYPE) \w+ .+|\w+(\{[^}]*\})? \d+)$/)
  })

  it('is off unless a port is set', () => {
    for (const raw of ['', undefined, 'yes', '0', '70000']) expect(startMetrics('ipp', '1', raw)).toBeUndefined()
    expect(runtimeEnvProblems({ IPP_METRICS_PORT: 'yes' })[0]).toMatch(/^IPP_METRICS_PORT/)
  })

  it('answers /metrics only', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const port = await freePort()
    const server = startMetrics('ipp', '1', port)!
    await new Promise(resolve => server.once('listening', resolve))
    const base = 'http://127.0.0.1:' + port
    const res = await fetch(base + '/metrics')
    expect(res.headers.get('content-type')).toContain('version=0.0.4')
    expect(await res.text()).toContain('ipp_lockouts_total{limit="unknown_links"}')
    expect((await fetch(base + '/')).status).toBe(404)
    expect((await fetch(base + '/metrics', { method: 'POST' })).status).toBe(404)
    server.closeAllConnections()
    server.close()
  })

  it('leaves the service running when its port is taken', async () => {
    const lines: string[] = []
    vi.spyOn(console, 'error').mockImplementation((line: string) => { lines.push(line) })
    const taken = createServer()
    await new Promise<void>(resolve => taken.listen(0, resolve))
    startMetrics('ipp', '1', String((taken.address() as AddressInfo).port))
    await vi.waitFor(() => expect(lines[0]).toMatch(/Metrics are not available/))
    taken.close()
  })
})
