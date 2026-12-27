// @WHAT: One resilient HTTP request — stall watchdog + retry with backoff — usable on its own for ordinary single-request
//        uploads (a form post, one photo) and as the building block of uploadPackage
// @PART:  client
// @ENTRY: watchdog, attempt, retrying, resilientRequest, browserNetwork
//
// @BEHAVIOR: A request that makes no progress for `stallMs` is aborted and retried on a fresh connection (measured on a real
//            path: a request sat at 0 bytes for 15+ s while the next one on a new connection ran at full speed). Progress means
//            bytes leaving the socket, so a slow-but-moving upload is never touched; once the whole body is sent the
//            server gets twice the grace to answer. Stall detection needs a transport that reports progress (XHR, Node);
//            with `fetch` it is off, because a slow upload would look stalled.
//
//            Retrying is only as safe as the request: PUT/DELETE/GET are retried on network errors, stalls and 5xx. A POST that
//            may already have been processed is NOT retried after its body was fully sent (that would duplicate it), only when it
//            stalled while still sending (the server cannot have the whole body) or was refused with 429 (it did not take it).
//            Pass `idempotent: true` to override.
//
//            While the network is offline nothing is sent and no retry is spent: the call waits until it is back, or until
//            `signal` aborts it. A POST that must not be repeated still is not repeated after the wait.

import { TransferError, type Reply, type RequestInit2, type Transport } from './transport';

export interface AttemptOptions {
  stallMs: number;
  signal?: AbortSignal;
}

/**
 * Aborts its own `signal` when `arm` is not called again within the given time, or when the caller's signal aborts.
 * `stalled` tells the two apart. A time of 0 never fires.
 */
export function watchdog(outer?: AbortSignal) {
  const ctl = new AbortController();
  const forward = () => ctl.abort();
  outer?.addEventListener('abort', forward, { once: true });
  if (outer?.aborted) ctl.abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dog = {
    signal: ctl.signal,
    stalled: false,
    abort: forward,
    arm(ms: number) {
      if (ms <= 0) return;
      clearTimeout(timer);
      timer = setTimeout(() => { dog.stalled = true; ctl.abort(); }, ms);
    },
    stop() {
      clearTimeout(timer);
      outer?.removeEventListener('abort', forward);
    },
  };
  return dog;
}

/** One request with the watchdog. Throws `TransferError('stalled', { phase })`; `phase` says whether it hung while sending or waiting for the answer. */
export async function attempt(transport: Transport, init: RequestInit2, o: AttemptOptions): Promise<Reply> {
  const body = init.body;
  const size = body === undefined ? 0 : typeof body === 'string' ? body.length : typeof Blob !== 'undefined' && body instanceof Blob ? body.size : -1; // -1: unknown (FormData)
  const dog = watchdog(o.signal);
  let sent = size === 0;
  const arm = () => {
    if (transport.reportsProgress) dog.arm(sent ? o.stallMs * 2 : o.stallMs);
  };
  arm();
  try {
    return await transport.request({
      ...init,
      signal: dog.signal,
      onBytes: (n) => {
        if (size >= 0 && n >= size) sent = true;
        arm();
        init.onBytes?.(n);
      },
      onSent: () => { sent = true; arm(); init.onSent?.(); },
    });
  } catch (e) {
    if (dog.stalled && !o.signal?.aborted) throw new TransferError(0, 'stalled', { phase: sent ? 'waiting' : 'sending' });
    throw e;
  } finally {
    dog.stop();
  }
}

export interface NetworkState {
  isOnline(): boolean;
  /** Calls `listener` when the network comes back; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

/** What the browser says. Where it says nothing (Node) the network counts as online. */
export const browserNetwork: NetworkState = {
  isOnline: () => typeof navigator === 'undefined' || navigator.onLine !== false,
  subscribe: (listener) => {
    if (typeof addEventListener !== 'function') return () => undefined;
    addEventListener('online', listener);
    return () => removeEventListener('online', listener);
  },
};

const untilOnline = (network: NetworkState, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const done = () => {
    off();
    signal?.removeEventListener('abort', done);
    resolve();
  };
  const off = network.subscribe(done);
  signal?.addEventListener('abort', done, { once: true });
  if (network.isOnline() || signal?.aborted) done(); // it may have come back before we subscribed
});

/** What a request is going through right now; `undefined` = nothing special. */
export interface Trouble {
  state: 'retrying' | 'paused';
  /** Failed tries so far. */
  failures: number;
  error?: TransferError;
}

export interface RetryRules {
  /** Replaces the default decision of which failures to repeat. It cannot make a non-idempotent request unsafe to repeat. */
  shouldRetry?: (failureCount: number, error: TransferError) => boolean;
  /** Replaces the default backoff (1 s → 8 s). `failureCount` starts at 0. */
  retryDelay?: (failureCount: number, error: TransferError) => number;
  /** Test hook: replaces the real backoff wait. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Default: the browser's online/offline events. */
  network?: NetworkState;
}

export interface RetryOptions extends RetryRules {
  retries: number;
  onTrouble?: (trouble: Trouble | undefined) => void;
  signal?: AbortSignal;
  /** The request is safe to repeat even if the first try reached the server. */
  idempotent: boolean;
}

const realSleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

export function isRetryable(e: unknown, idempotent: boolean): boolean {
  if (!(e instanceof TransferError)) return false;
  if (e.status === 429) return true; // refused, not processed: safe to repeat
  if (e.code === 'stalled') return idempotent || e.extra.phase === 'sending';
  if (e.code === 'network_error') return idempotent;
  return e.status >= 500 || e.status === 408 ? idempotent : false;
}

/**
 * Runs `fn` again after retryable failures, with backoff 1 s → 8 s; a stalled request is retried at once (the first 3 times).
 * Offline, it waits instead and starts counting afresh.
 */
export async function retrying<T>(fn: () => Promise<T>, o: RetryOptions): Promise<T> {
  const sleep = o.sleep ?? realSleep;
  const network = o.network ?? browserNetwork;
  let n = 0;
  let last: TransferError | undefined;
  try {
    for (;;) {
      if (!network.isOnline()) {
        o.onTrouble?.({ state: 'paused', failures: n, error: last });
        await untilOnline(network, o.signal);
        if (o.signal?.aborted) throw new TransferError(0, 'cancelled');
        o.onTrouble?.(last && { state: 'retrying', failures: n, error: last });
      }
      try {
        return await fn();
      } catch (e) {
        if (o.signal?.aborted) throw new TransferError(0, 'cancelled');
        if (!(e instanceof TransferError)) throw e;
        const wanted = o.shouldRetry ? o.shouldRetry(n, e) && (o.idempotent || isRetryable(e, false)) : isRetryable(e, o.idempotent);
        if (!wanted) throw e;
        last = e;
        if (!network.isOnline()) {
          n = 0; // losing the network is not the server's failure
          continue;
        }
        if (n >= o.retries) throw e;
        o.onTrouble?.({ state: 'retrying', failures: n + 1, error: e });
        const atOnce = !o.retryDelay && e.code === 'stalled' && n < 3;
        if (!atOnce) await sleep(o.retryDelay ? o.retryDelay(n, e) : Math.min(8000, 1000 * 2 ** n), o.signal);
        n++;
      }
    }
  } finally {
    o.onTrouble?.(undefined);
  }
}

export interface ResilientRequestOptions extends RetryRules {
  /** Told when the request is waiting for the network or being repeated, and `undefined` when that is over. */
  onTrouble?: (trouble: Trouble | undefined) => void;
  transport: Transport;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  url: string;
  headers?: Record<string, string> | (() => Record<string, string>);
  body?: Blob | string | FormData;
  onBytes?: (sent: number) => void;
  signal?: AbortSignal;
  /** Default 8000; 0 disables the watchdog. */
  stallMs?: number;
  /** Default 5. */
  retries?: number;
  /** Default: true for GET/PUT/DELETE, false for POST. */
  idempotent?: boolean;
}

/** An ordinary single request (a form post, one photo) with the watchdog and safe retries. Resolves with the JSON body of a 2xx answer. */
export async function resilientRequest(o: ResilientRequestOptions): Promise<Record<string, unknown>> {
  const idempotent = o.idempotent ?? o.method !== 'POST';
  return retrying(async () => {
    const headers = typeof o.headers === 'function' ? o.headers() : (o.headers ?? {});
    const r = await attempt(o.transport, { method: o.method, url: o.url, headers, body: o.body as RequestInit2['body'], onBytes: o.onBytes, signal: o.signal }, { stallMs: o.stallMs ?? 8000, signal: o.signal });
    if (r.status < 200 || r.status >= 300) throw new TransferError(r.status, typeof r.json.error === 'string' ? r.json.error : 'request_failed', r.json);
    return r.json;
  }, {
    retries: o.retries ?? 5, signal: o.signal, sleep: o.sleep, idempotent,
    shouldRetry: o.shouldRetry, retryDelay: o.retryDelay, network: o.network, onTrouble: o.onTrouble,
  });
}
