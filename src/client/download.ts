// @WHAT: downloadFile — fetch one file in ranges, resumably and in parallel
// @PART:  client
// @ENTRY: downloadFile
//
// @FLOW:     DOWNLOAD_RANGES
// @CALLS:    GET url (Range: bytes=0-0 to learn size and version, then one request per missing part)
// @MUTATES:  the DownloadStore
// @BEHAVIOR: Needs no server code of ours, only a server that answers Range requests; one that does not is read in a single
//            request with no resume. Kept parts are used only if size, version tag and chunk size still match (or, with no
//            tag, if `id` will verify the result). A part with another tag means the file changed: everything starts over.
//            Retry, stall watchdog, offline wait, adaptive connections and turn taking are the ones uploads use.

import { DEFAULTS, ERR } from '../protocol';
import { contentId } from './content-id';
import { runPool } from './pool';
import { troubleBoard, waitingProgress, type Progress } from './progress';
import { retrying, type RetryRules } from './request';
import { memoryStore, type DownloadStore } from './store';
import { takeTurn } from './turns';
import { TransferError } from './transport';

export interface DownloadOptions extends RetryRules {
  url: string;
  /** Per-request headers (auth). Called for every request so tokens can refresh. */
  headers?: () => Record<string, string>;
  /** Where unfinished parts are kept. Default: in memory, for this call only. */
  store?: DownloadStore;
  /** Name of this download in the store. Default: the url (set it when the url carries a changing token). */
  key?: string;
  /** Content id (16 hex) the finished file must have. */
  id?: string;
  concurrency?: number | 'adaptive';
  maxConcurrency?: number;
  chunkBytes?: number;
  retries?: number;
  windowMs?: number;
  /** Abort and repeat a request that receives nothing for this long (ms). Default 8000; 0 disables. */
  stallMs?: number;
  signal?: AbortSignal;
  onProgress?: (p: Progress) => void;
  fetch?: typeof fetch;
  /** Test hook: replaces the real backoff wait. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Times a download starts over because the file changed under it. */
const MAX_RESTARTS = 3;

export async function downloadFile(o: DownloadOptions): Promise<Blob> {
  const key = o.key ?? o.url;
  const release = await takeTurn(`GET ${key}`, o.signal, () => o.onProgress?.(waitingProgress(0)));
  try {
    const store = o.store ?? memoryStore();
    for (let restarts = 0; ; restarts++) {
      try {
        return await downloadOnce(o, key, store);
      } catch (e) {
        if (!(e instanceof TransferError && e.code === 'file_changed') || restarts >= MAX_RESTARTS) throw e;
        await store.clear(key);
      }
    }
  } finally {
    release();
  }
}

interface Answer {
  status: number;
  headers: Headers;
  body: Blob;
}

/** One GET with the stall watchdog; `onBytes` counts what has arrived. */
async function get(o: DownloadOptions, range: string, signal: AbortSignal, onBytes: (n: number) => void): Promise<Answer> {
  const stallMs = o.stallMs ?? 8000;
  const ctl = new AbortController();
  const forward = () => ctl.abort();
  signal.addEventListener('abort', forward, { once: true });
  if (signal.aborted) ctl.abort();
  let stalled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    if (stallMs <= 0) return;
    clearTimeout(timer);
    timer = setTimeout(() => { stalled = true; ctl.abort(); }, stallMs);
  };
  arm();
  try {
    const res = await (o.fetch ?? fetch)(o.url, { headers: { ...o.headers?.(), Range: range }, cache: 'no-store', signal: ctl.signal });
    // 416 with "*/0" is how a server says the file is empty.
    const empty = res.status === 416 && res.headers.get('content-range') === 'bytes */0';
    if (res.status !== 200 && res.status !== 206 && !empty) throw new TransferError(res.status, 'request_failed');
    const parts: Uint8Array<ArrayBuffer>[] = [];
    let received = 0;
    const reader = empty ? undefined : res.body?.getReader();
    for (let chunk = await reader?.read(); chunk && !chunk.done; chunk = await reader!.read()) {
      parts.push(chunk.value as Uint8Array<ArrayBuffer>);
      received += chunk.value.length;
      arm();
      onBytes(received);
    }
    return { status: empty ? 200 : res.status, headers: res.headers, body: new Blob(parts, { type: res.headers.get('content-type') ?? '' }) };
  } catch (e) {
    ctl.abort(); // let go of the connection of a refused or half-read answer
    if (signal.aborted) throw new TransferError(0, 'cancelled');
    if (stalled) throw new TransferError(0, 'stalled', { phase: 'waiting' });
    if (e instanceof TransferError) throw e;
    throw new TransferError(0, 'network_error', { cause: String(e) });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', forward);
  }
}

const tagOf = (headers: Headers) => headers.get('etag') ?? headers.get('last-modified') ?? '';

/** One pass over the file as it is now. */
async function downloadOnce(o: DownloadOptions, key: string, store: DownloadStore): Promise<Blob> {
  const chunkBytes = o.chunkBytes ?? DEFAULTS.chunkBytes;
  const inner = new AbortController();
  const abort = () => inner.abort();
  o.signal?.addEventListener('abort', abort, { once: true });
  if (o.signal?.aborted) abort();
  const signal = inner.signal;

  let total = 0;
  let reused = 0;
  let finished = 0;
  let connections = 0;
  let bytesPerSec = 0;
  const inFlight = new Map<number, number>();
  const doneBytes = () => finished + [...inFlight.values()].reduce((n, v) => n + v, 0);
  const board = troubleBoard(() => report());
  const report = () => o.onProgress?.({ done: doneBytes(), total, reused, connections, bytesPerSec, ...board.standing() });
  const withRetry = <T>(fn: () => Promise<T>): Promise<T> => retrying(fn, {
    retries: o.retries ?? 5, signal, sleep: o.sleep, idempotent: true,
    shouldRetry: o.shouldRetry, retryDelay: o.retryDelay, network: o.network, onTrouble: board.watcher(),
  });

  const verified = async (blob: Blob) => {
    if (o.id && (await contentId(blob)) !== o.id) {
      await store.clear(key);
      throw new TransferError(0, ERR.hashMismatch);
    }
    await store.clear(key);
    return blob;
  };

  try {
    const probe = await withRetry(() => get(o, 'bytes=0-0', signal, (n) => { inFlight.set(0, n); report(); }));
    inFlight.clear();
    if (probe.status === 200) { // no range support: this answer is the whole file
      total = finished = probe.body.size;
      report();
      return await verified(probe.body);
    }
    total = Number(probe.headers.get('content-range')?.split('/')[1]);
    // Across origins the server must expose Content-Range (and ETag) to the page.
    if (!Number.isSafeInteger(total) || total < 1) throw new TransferError(206, 'range_unreadable');
    const tag = tagOf(probe.headers);
    const type = probe.body.type;

    const size = (start: number) => Math.min(chunkBytes, total - start);
    const parts = new Map<number, Blob>();
    const saved = await store.load(key);
    if (saved && saved.total === total && saved.tag === tag && saved.chunkBytes === chunkBytes && (tag || o.id)) {
      for (const [start, part] of saved.parts) if (part.size === size(start)) parts.set(start, part);
    } else {
      await store.begin(key, { total, tag, chunkBytes });
    }
    for (const part of parts.values()) reused += part.size;
    finished = reused;
    report();

    const tasks: number[] = [];
    for (let start = 0; start < total; start += chunkBytes) if (!parts.has(start)) tasks.push(start);

    await runPool({
      tasks,
      concurrency: o.concurrency,
      maxConcurrency: o.maxConcurrency,
      windowMs: o.windowMs,
      doneBytes,
      troubled: () => board.troubled,
      abort,
      onTick: (running, rate) => { connections = running; bytesPerSec = rate; report(); },
      run: async (start) => {
        const length = size(start);
        try {
          const part = await withRetry(async () => {
            const a = await get(o, `bytes=${start}-${start + length - 1}`, signal, (n) => { inFlight.set(start, n); });
            if (a.status !== 206 || tagOf(a.headers) !== tag) throw new TransferError(409, 'file_changed');
            if (a.body.size !== length) throw new TransferError(0, 'network_error'); // cut short
            return a.body;
          });
          await store.put(key, start, part);
          parts.set(start, part);
          finished += length;
        } finally {
          inFlight.delete(start);
        }
      },
    });

    report();
    return await verified(new Blob([...parts].sort(([a], [b]) => a - b).map(([, part]) => part), { type }));
  } catch (e) {
    throw o.signal?.aborted ? new TransferError(0, 'cancelled') : e;
  } finally {
    o.signal?.removeEventListener('abort', abort);
  }
}
