// @WHAT: uploadPackage — send a set of content-addressed files plus a commit body, resumably and in parallel
// @PART:  client
// @ENTRY: uploadPackage
//
// @FLOW:     UPLOAD_PROTOCOL
// @CALLS:    POST /begin, PUT /files/:id, PUT /files/:id/chunk?offset&total, PUT / (commit), DELETE /upload
// @MUTATES:  none locally; the server's staging folder
// @BEHAVIOR: Calls for the same endpoint take turns (within one page or process). Each names itself with an `owner` made
//            from the files and the commit body, so the same upload gets its lock back after a dropped network or a closed
//            tab, and nobody else's lock is touched. If the server forgot the lock meanwhile (long pause, restart), the
//            call starts over with begin. Offline, it waits (see ./request). begin tells what the server already has, so complete files are skipped and partial files only get their
//            missing byte ranges. Work is cut into tasks (a small file, or one chunk of a big one) that run through a
//            pool whose size is fixed or chosen by AdaptiveController from the measured total rate. A request that makes
//            no progress for `stallMs` is aborted and retried on a fresh connection (measured on a real path: a request
//            would sit at 0 bytes for 15+ s while the next one on a new connection ran at full speed). A failed request
//            is retried with backoff when it was the network or a 5xx; a finished file whose hash does not match is
//            sent again once. Any final failure frees the server lock but keeps what arrived, so calling this again
//            with the same files resumes.

import { DEFAULTS, ERR, missingChunks, sumRanges, type BeginReply, type Range } from '../protocol';
import { runPool } from './pool';
import { troubleBoard, waitingProgress, type Progress } from './progress';
import { attempt, retrying, type RetryRules } from './request';
import { takeTurn } from './turns';
import { defaultTransport, TransferError, type Transport } from './transport';

export interface UploadFile {
  /** Content id (16 hex of SHA-256 for hash verification on the server, or any `[a-z0-9]{1,16}`). */
  id: string;
  blob: Blob;
}

export interface UploadOptions extends RetryRules {
  /** URL prefix of the engine's router, e.g. `/api/panggung/sessions/abc/deck`. */
  endpoint: string;
  files: UploadFile[];
  commit: { body: string | Blob; headers?: Record<string, string> };
  /** Per-request headers (auth). Called for every request so tokens can refresh. */
  headers?: () => Record<string, string>;
  /** A number fixes the pool size; 'adaptive' (default) lets AdaptiveController choose. */
  concurrency?: number | 'adaptive';
  maxConcurrency?: number;
  chunkBytes?: number;
  chunkedFromBytes?: number;
  retries?: number;
  windowMs?: number;
  /** Abort and retry a request whose body makes no progress for this long (ms). Default 8000; 0 disables. */
  stallMs?: number;
  signal?: AbortSignal;
  onProgress?: (p: Progress) => void;
  transport?: Transport;
  /** Test hook: replaces the real backoff wait. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

type Task = { file: UploadFile; range?: Range };

/** Times a call starts over with begin because the server no longer knows its lock. */
const MAX_RESTARTS = 3;

/** FNV-1a over what makes two calls "the same upload". Only tells uploads apart; it protects nothing. */
async function ownerOf(o: UploadOptions): Promise<string> {
  const commit = typeof o.commit.body === 'string' ? o.commit.body : await o.commit.body.text();
  const text = o.files.map((f) => `${f.id}:${f.blob.size}`).sort().join(',') + '|' + commit;
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i++) h = BigInt.asUintN(64, (h ^ BigInt(text.charCodeAt(i))) * 0x100000001b3n);
  return h.toString(16).padStart(16, '0');
}

export async function uploadPackage<R extends Record<string, unknown> = Record<string, unknown>>(o: UploadOptions): Promise<R> {
  const total = o.files.reduce((n, f) => n + f.blob.size, 0) + (typeof o.commit.body === 'string' ? o.commit.body.length : o.commit.body.size);
  const release = await takeTurn(o.endpoint, o.signal, () => o.onProgress?.(waitingProgress(total)));
  try {
    const owner = await ownerOf(o);
    const resets = new Set<string>(); // files whose hash check failed once already
    for (let restarts = 0; ; restarts++) {
      try {
        return await uploadOnce<R>(o, total, owner, resets);
      } catch (e) {
        if (!(e instanceof TransferError && e.code === ERR.uploadNotStarted) || restarts >= MAX_RESTARTS) throw e;
      }
    }
  } finally {
    release();
  }
}

/** One pass from begin to commit. */
async function uploadOnce<R extends Record<string, unknown>>(o: UploadOptions, total: number, owner: string, resets: Set<string>): Promise<R> {
  const transport = o.transport ?? defaultTransport();
  const chunkBytes = o.chunkBytes ?? DEFAULTS.chunkBytes;
  const chunkedFrom = o.chunkedFromBytes ?? DEFAULTS.chunkedFromBytes;
  const retries = o.retries ?? 5;
  const stallMs = transport.reportsProgress ? (o.stallMs ?? 8000) : 0; // without progress events a slow upload would look stalled
  const sleep = o.sleep;

  const inner = new AbortController();
  const abort = () => inner.abort();
  o.signal?.addEventListener('abort', abort, { once: true });
  if (o.signal?.aborted) abort();
  const signal = inner.signal;

  const send = async (method: 'POST' | 'PUT' | 'DELETE', path: string, body?: Blob | string, extra: Record<string, string> = {}, onBytes?: (n: number) => void) => {
    const url = `${o.endpoint}${path}${path.includes('?') ? '&' : '?'}owner=${owner}`;
    const r = await attempt(transport, { method, url, headers: { ...o.headers?.(), ...extra }, body, onBytes, signal }, { stallMs, signal });
    if (r.status < 200 || r.status >= 300) throw new TransferError(r.status, typeof r.json.error === 'string' ? r.json.error : 'request_failed', r.json);
    return r.json;
  };
  let report = () => {};
  const board = troubleBoard(() => report());
  // Every request of the protocol is safe to repeat (files and chunks are written at fixed names/offsets; the commit is validated again).
  const withRetry = <T>(fn: () => Promise<T>): Promise<T> => retrying(fn, {
    retries, signal, sleep, idempotent: true, shouldRetry: o.shouldRetry, retryDelay: o.retryDelay, network: o.network, onTrouble: board.watcher(),
  });

  let locked = false; // only the call that got the lock may give it back
  try {
    report = () => o.onProgress?.({ done: 0, total, reused: 0, connections: 0, bytesPerSec: 0, ...board.standing() });
    const begin = (await withRetry(() => send('POST', '/begin'))) as unknown as BeginReply;
    locked = true;

    // ---- plan: skip what the server has, cut the rest into tasks
    let reused = 0;
    const big: Task[] = [];
    const small: Task[] = [];
    const chunksOf = (file: UploadFile): Task[] => {
      const size = file.blob.size;
      const have = begin.partialTotal[file.id] === size ? (begin.partial[file.id] ?? []) : [];
      return missingChunks(size, have, chunkBytes).map((range) => ({ file, range }));
    };
    for (const f of o.files) {
      const size = f.blob.size;
      if (begin.have[f.id] === size) reused += size;
      else if (size < chunkedFrom) small.push({ file: f });
      else {
        const have = begin.partialTotal[f.id] === size ? (begin.partial[f.id] ?? []) : [];
        reused += sumRanges(have);
        big.push(...chunksOf(f));
      }
    }
    const tasks = [...big, ...small];

    // ---- progress and throughput
    let finished = reused;
    const inFlight = new Map<Task, number>();
    let bytesPerSec = 0;
    let connections = 0;
    const doneBytes = () => finished + [...inFlight.values()].reduce((n, v) => n + v, 0);
    report = () => o.onProgress?.({ done: doneBytes(), total, reused, connections, bytesPerSec, ...board.standing() });
    report();

    const runTask = async (task: Task) => {
      const { file, range } = task;
      const onBytes = (n: number) => { inFlight.set(task, n); };
      try {
        if (!range) {
          await withRetry(() => send('PUT', `/files/${file.id}`, file.blob, { 'Content-Type': 'application/octet-stream' }, onBytes));
        } else {
          const [start, end] = range;
          await withRetry(() => send('PUT', `/files/${file.id}/chunk?offset=${start}&total=${file.blob.size}`, file.blob.slice(start, end), { 'Content-Type': 'application/octet-stream' }, onBytes));
        }
        finished += range ? range[1] - range[0] : file.blob.size;
      } catch (e) {
        if (e instanceof TransferError && e.code === ERR.hashMismatch && !resets.has(file.id)) {
          resets.add(file.id); // the server dropped the bad copy: send the whole file again, once
          tasks.push(...missingChunks(file.blob.size, [], chunkBytes).map((r) => ({ file, range: r })));
          return;
        }
        throw e;
      } finally {
        inFlight.delete(task);
      }
    };

    await runPool({
      tasks,
      run: runTask,
      concurrency: o.concurrency,
      maxConcurrency: o.maxConcurrency,
      windowMs: o.windowMs,
      doneBytes,
      troubled: () => board.troubled,
      abort,
      onTick: (running, rate) => { connections = running; bytesPerSec = rate; report(); },
    });

    // ---- commit
    const reply = await withRetry(() => send('PUT', '/', o.commit.body, o.commit.headers ?? {}));
    report();
    return reply as R;
  } catch (e) {
    // Free the lock but keep the staging folder: the next call with the same files resumes. If this request cannot get
    // through either, that next call still gets in, because it carries the same owner.
    if (locked) await transport.request({ method: 'DELETE', url: `${o.endpoint}/upload?owner=${owner}`, headers: { ...o.headers?.() } }).catch(() => undefined);
    throw o.signal?.aborted ? new TransferError(0, 'cancelled') : e;
  } finally {
    o.signal?.removeEventListener('abort', abort);
  }
}
