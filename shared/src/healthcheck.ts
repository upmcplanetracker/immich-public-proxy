/*
  Container healthcheck, run as `node dist/healthcheck.js` by each app's own
  entry point. Imports nothing, so it starts fast and doesn't load the app.
  Replaces curl, which the images no longer ship.
*/

/** How long the app may take to answer before the check fails. */
const TIMEOUT_MS = 4000

/** The port the app listens on: `IPP_PORT`, or 3000 when it is unset or not a port number. */
export function listenPort (raw = process.env.IPP_PORT): number {
  return portNumber(raw) ?? 3000
}

/** `raw` as a port number, or undefined when it is unset or not one. */
export function portNumber (raw: string | undefined): number | undefined {
  const port = Number(raw)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined
}

/**
 * Ask the app on `IPP_PORT` (default 3000) for `path` and exit 0 on a 2xx,
 * 1 on anything else, a timeout or a refused connection.
 */
export function probeHealth (path: string): void {
  const port = listenPort()
  fetch('http://127.0.0.1:' + port + path, { signal: AbortSignal.timeout(TIMEOUT_MS) })
    .then(res => process.exit(res.ok ? 0 : 1))
    .catch(() => process.exit(1))
}
