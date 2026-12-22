/**
 * Milliseconds on a clock that only moves forward, for lifetimes and windows.
 * `Date.now()` jumps when NTP corrects a host that booted with the wrong time:
 * backwards, it would keep cached shares and lockouts alive for that long.
 */
export function monotonicNow (): number {
  return performance.now()
}
