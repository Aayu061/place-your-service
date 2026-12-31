import { AsyncLocalStorage } from 'node:async_hooks';

/** Per request: whether a database or storage call ran out of time (middleware/errorHandler.ts turns that into a 504). */
const requestStore = new AsyncLocalStorage<{ timedOut: boolean }>();
/** A longer database limit for one piece of work. */
const longerLimit = new AsyncLocalStorage<number>();

export function runWithTimeoutTracking<T>(fn: () => T): T {
  return requestStore.run({ timedOut: false }, fn);
}

export function requestTimedOut(): boolean {
  return requestStore.getStore()?.timedOut ?? false;
}

/** For work whose answers are honestly large (exports, admin backup): its database calls may take `ms`. */
export function withDbTimeout<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  return longerLimit.run(ms, fn);
}

/**
 * Named AbortError on purpose: supabase-js repeats a failed read up to 3 times, except an aborted one. With any other
 * name a 15-second limit would become a minute.
 */
class CallTimeoutError extends Error {
  constructor(ms: number) {
    super(`No answer within ${ms} ms`);
    this.name = 'AbortError';
  }
}

const NO_BODY = new Set([204, 205, 304]);

/**
 * fetch with a time limit that covers the whole answer, body included. Paths under /storage/v1/ use storageMs, all
 * others dbMs. A caller's own abort signal keeps working.
 */
export function fetchWithTimeout(opts: { dbMs: number; storageMs: number }): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const ms = url.pathname.startsWith('/storage/v1/') ? opts.storageMs : longerLimit.getStore() ?? opts.dbMs;

    const controller = new AbortController();
    const timeout = new CallTimeoutError(ms);
    const timer = setTimeout(() => controller.abort(timeout), ms);
    const own = init?.signal ?? (input instanceof Request ? input.signal : null);
    const signal = own ? AbortSignal.any([own, controller.signal]) : controller.signal;

    try {
      const res = await fetch(input, { ...init, signal });
      // Read here, so a body that stops halfway is also covered by the limit.
      const body = await res.arrayBuffer();
      return new Response(NO_BODY.has(res.status) ? null : body, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    } catch (err) {
      const store = requestStore.getStore();
      if (store && signal.reason === timeout) store.timedOut = true;
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };
}
