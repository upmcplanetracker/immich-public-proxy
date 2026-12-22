import { createServer, Server } from 'http'
import { isImmichReachable } from './immich/client'
import { portNumber } from './healthcheck'
import { log } from './utils/log'

/*
  Prometheus metrics, off unless `IPP_METRICS_PORT` is set. They get a port of
  their own because the main one is public: whatever a reverse proxy forwards
  there, it cannot reach these by mistake. Nothing here names a share, a
  visitor or a file.
*/

interface Counter {
  help: string
  label?: string
  /** Every label value, so each series exists at 0 before its first event. */
  values: Map<string, number>
}

function counter (help: string, label?: string, values: string[] = ['']): Counter {
  return { help, label, values: new Map(values.map(value => [value, 0])) }
}

const COUNTERS = {
  ipp_uploads_total: counter('Visitor uploads sent on to Immich, by how they ended.', 'result', ['created', 'duplicate', 'failed', 'cancelled']),
  ipp_upload_bytes_total: counter('Bytes of visitor uploads Immich confirmed.'),
  ipp_upload_notifications_lost_total: counter('Upload notifications given up on.'),
  ipp_immich_unavailable_total: counter('Requests answered as unavailable because Immich gave no usable answer.'),
  ipp_wrong_passwords_total: counter('Wrong share passwords entered.'),
  ipp_lockouts_total: counter('Times a limit was reached: one visitor or everyone on a share password, or a visitor on unknown links.', 'limit',
    ['password_visitor', 'password_share', 'unknown_links'])
}

export type MetricName = keyof typeof COUNTERS

/** Add to a counter. `labelValue` is one of the values listed for it above. */
export function countMetric (name: MetricName, labelValue = '', amount = 1): void {
  const { values } = COUNTERS[name]
  values.set(labelValue, (values.get(labelValue) ?? 0) + amount)
}

/** Text in a label value, escaped as the exposition format asks. */
const escapeLabel = (text: string) => text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')

/** Every metric in the Prometheus text format. */
export function renderMetrics (component: string, version: string): string {
  const out: string[] = []
  const metric = (name: string, type: 'counter' | 'gauge', help: string, samples: Array<[string, number]>) => {
    out.push('# HELP ' + name + ' ' + help, '# TYPE ' + name + ' ' + type)
    for (const [labels, value] of samples) out.push(name + labels + ' ' + value)
  }
  for (const [name, { help, label, values }] of Object.entries(COUNTERS)) {
    metric(name, 'counter', help, [...values].map(([value, count]) => [label ? '{' + label + '="' + escapeLabel(value) + '"}' : '', count]))
  }
  const reachable = isImmichReachable()
  // Left out until the first call: neither 0 nor 1 would be true
  if (reachable !== undefined) metric('ipp_immich_up', 'gauge', 'Whether Immich answered the last time it was asked.', [['', reachable ? 1 : 0]])
  metric('ipp_build_info', 'gauge', 'Always 1; the labels say what is running.',
    [['{component="' + escapeLabel(component) + '",version="' + escapeLabel(version) + '"}', 1]])
  metric('process_start_time_seconds', 'gauge', 'Start time of the process, in seconds since the epoch.', [['', Math.round(Date.now() / 1000 - process.uptime())]])
  metric('process_resident_memory_bytes', 'gauge', 'Resident memory of the process.', [['', process.memoryUsage.rss()]])
  return out.join('\n') + '\n'
}

/**
 * Serve `GET /metrics` on `IPP_METRICS_PORT`, when that is set. A port that
 * cannot be opened is logged and nothing more: losing metrics is no reason to
 * stop serving photos.
 */
export function startMetrics (component: string, version: string, raw = process.env.IPP_METRICS_PORT): Server | undefined {
  const port = portNumber(raw)
  if (!port) return undefined
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url?.split('?')[0] !== '/metrics') {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(renderMetrics(component, version))
  })
  server.on('error', e => log.error('Metrics are not available on port ' + port, e))
  server.listen(port, () => log.info('Metrics on port ' + port + ' at /metrics'))
  return server
}
