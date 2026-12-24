import { NextFunction, Request, Response } from 'express-serve-static-core'
import { getConfigOption } from './config/access'
import { addNoStoreHeaders } from './http'
import { ImmichUnavailableError } from './immich/client'
import { countMetric } from './metrics'
import { log } from './utils/log'
import { maskPath } from './utils/mask'

/** The public contract of a 404 handler, kept stable for operator replacements. */
export type InvalidRequestHandler = (res: Response, defaultResponse: number | string | null, logMessage?: string) => void

/**
 * Respond to any request that the app would otherwise serve content for but
 * cannot (bad share key, password failure, unknown asset, etc.). Behavior is
 * driven by `ipp.customInvalidResponse` config; if unset, falls back to
 * `defaultResponse` (typically 404).
 *
 * Accepted values for the configured response (and `defaultResponse`):
 *   - `number` - HTTP status code to send with an empty body.
 *   - `null`   - drop the TCP connection without sending anything.
 *   - `string` starting with `http` - 302 redirect to that URL.
 *   - anything else - send an empty 404 (the ultimate fallback).
 *
 * IPP ships the same logic in `app/src/invalidRequestHandler.ts`, which
 * operators may replace by a volume mount, and registers it at startup. Keep
 * the two in step.
 */
export const defaultInvalidRequestHandler: InvalidRequestHandler = (res, defaultResponse, logMessage = '') => {
  let method = getConfigOption('ipp.customInvalidResponse', false)
  if (method === false) {
    // No custom method specified, use the default
    method = defaultResponse
  }
  logMessage = logMessage ? ' - ' + logMessage : ''

  if (typeof method === 'number') {
    // Respond with an HTTP status code
    log.child('http').debug('Return status ' + method + logMessage)
    res.status(method).send()
  } else if (method === null) {
    // Drop the connection without responding
    log.child('http').debug('Dropping connection' + logMessage)
    res.destroy()
  } else if (typeof method === 'string' && method.startsWith('http')) {
    // Redirect to another URL
    log.child('http').debug('Redirecting to ' + method + logMessage)
    res.redirect(method)
  } else {
    // Fallback to 404
    log.child('http').debug('Return status 404' + logMessage)
    res.status(404).send()
  }
}

let handler: InvalidRequestHandler = defaultInvalidRequestHandler

/**
 * Replace the handler that `respondToInvalidRequest` calls. Each app calls
 * this once at startup if it ships its own handler file.
 */
export function setInvalidRequestHandler (fn: InvalidRequestHandler): void {
  handler = fn
}

/**
 * Answer an invalid request through the registered handler. Every caller, in
 * core and in the apps, goes through here so a replacement applies everywhere.
 *
 * Never cacheable: routes apply `ipp.responseHeaders` (a 30-day public TTL by
 * default) before they know the request is valid.
 */
export function respondToInvalidRequest (res: Response, defaultResponse: number | string | null, logMessage = ''): void {
  addNoStoreHeaders(res)
  handler(res, defaultResponse, logMessage)
}

/**
 * The 4xx status Express or its body parser gave an error: a URL that can't be
 * decoded, a malformed or oversized body. The sender's mistake, so not worth an
 * ERROR line each time a scanner makes it.
 */
function badRequestStatus (err: unknown): number | undefined {
  const status = (err as { status?: unknown } | null)?.status
  return err instanceof Error && typeof status === 'number' && status >= 400 && status < 500 ? status : undefined
}

/** Seconds a visitor is told to wait when Immich could not be asked. */
const UNAVAILABLE_RETRY_SECONDS = 5

/**
 * Terminal Express error middleware. Logs the error server-side, then applies the
 * same privacy policy as any other invalid request. Immich being unavailable is
 * a 503 rather than a 404: the share may be fine, and a client can try again.
 *
 * Once headers are out, the connection is dropped. Ending the response would
 * complete it, and the visitor would keep a truncated file as a whole one.
 */
export function errorHandler (err: unknown, req: Request, res: Response, _next: NextFunction): void {
  const clientError = badRequestStatus(err)
  if (clientError && !res.headersSent) {
    respondToInvalidRequest(res, clientError, 'Bad request for ' + maskPath(req.path) + ': ' + (err as Error).message)
    return
  }
  const unavailable = err instanceof ImmichUnavailableError
  if (unavailable) log.warn('Immich unavailable for ' + req.method + ' ' + maskPath(req.path) + ': ' + err.message)
  else log.error('Error handling ' + req.method + ' ' + maskPath(req.path), err)
  if (res.headersSent) {
    if (!res.writableEnded) res.destroy()
    return
  }
  if (unavailable) {
    countMetric('ipp_immich_unavailable_total')
    res.set('Retry-After', String(UNAVAILABLE_RETRY_SECONDS))
    respondToInvalidRequest(res, 503, 'Immich unavailable for ' + maskPath(req.path))
    return
  }
  respondToInvalidRequest(res, 404, 'Unhandled error for ' + maskPath(req.path))
}
