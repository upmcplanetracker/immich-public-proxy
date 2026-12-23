/*
  Work that outlives the request that started it: an upload whose visitor has
  hung up while Immich stores it, a notification sent after the reply. No open
  connection stands for it, so shutdown has to be told to wait.
*/
const pending = new Set<Promise<unknown>>()

/** Have shutdown wait for `work`, up to `IPP_SHUTDOWN_TIMEOUT`. Returns `work`. */
export function finishBeforeExit<T> (work: Promise<T>): Promise<T> {
  pending.add(work)
  const done = () => { pending.delete(work) }
  work.then(done, done)
  return work
}

/** How many of those have yet to settle. */
export function backgroundWorkCount (): number {
  return pending.size
}

/** Resolves once everything passed to `finishBeforeExit` has settled, including work added meanwhile. */
export async function backgroundWork (): Promise<void> {
  while (pending.size) await Promise.allSettled([...pending])
}
