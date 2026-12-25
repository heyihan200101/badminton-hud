/** Wait for p, but give up as soon as the user stops. */
export function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * Model runs still going on from a job the user stopped. Models must not run at the same time,
 * so a new job waits for them (Stop itself doesn't wait: one run can take seconds on slow machines).
 */
let pending: Promise<unknown> = Promise.resolve();

export const modelIdle = () => pending;

/** Run a model; the next job waits until this is finished, even if this one is abandoned. */
export function modelRun<T>(job: Promise<T>, signal: AbortSignal): Promise<T> {
  pending = Promise.allSettled([pending, job]).then(() => undefined);
  return abortable(job, signal);
}

export const toError = (err: unknown) => (err instanceof Error ? err : new Error(typeof err === 'string' ? err : JSON.stringify(err)));
