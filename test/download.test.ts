import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { contentId, downloadFile, memoryStore, TransferError } from '../src/client';

const noWait = async () => undefined;
const sameBytes = async (blob: Blob, data: Buffer) => assert.ok(Buffer.from(await blob.arrayBuffer()).equals(data), 'bytes differ');

describe('client: downloadFile against a real static server', () => {
  const root = mkdtempSync(join(tmpdir(), 'transfer-engine-dl-'));
  const data = randomBytes(5 * 64 * 1024 + 123); // 6 parts of 64 KiB
  let server: import('node:http').Server;
  let url = '';
  before(async () => {
    writeFileSync(join(root, 'a.bin'), data);
    writeFileSync(join(root, 'empty.bin'), '');
    const app = express();
    app.use(express.static(root));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  });

  const base = () => ({ url: `${url}/a.bin`, chunkBytes: 64 * 1024, sleep: noWait, retries: 1 });
  const rangeOf = (init?: RequestInit) => (init?.headers as Record<string, string>).Range!;
  /** Records the ranges asked for and fails the chosen ones. */
  const spy = (fail?: (range: string) => boolean) => {
    const ranges: string[] = [];
    const send: typeof fetch = async (input, init) => {
      const range = rangeOf(init);
      ranges.push(range);
      if (fail?.(range)) throw new TypeError('down');
      return fetch(input, init);
    };
    return { ranges, fetch: send };
  };

  it('fetches the parts in parallel and returns exactly the bytes, verified by content id', async () => {
    const seen: number[] = [];
    const blob = await downloadFile({ ...base(), id: await contentId(new Blob([new Uint8Array(data)])), concurrency: 3, onProgress: (p) => seen.push(p.done) });
    await sameBytes(blob, data);
    assert.equal(seen.at(-1), data.length);
  });

  it('after a failure the next call asks only for what is missing', async () => {
    const store = memoryStore();
    const first = spy((r) => r === `bytes=${3 * 65536}-${4 * 65536 - 1}`);
    await assert.rejects(downloadFile({ ...base(), store, fetch: first.fetch, concurrency: 1 }), (e: unknown) => e instanceof TransferError && e.code === 'network_error');
    const second = spy();
    await sameBytes(await downloadFile({ ...base(), store, fetch: second.fetch, concurrency: 1 }), data);
    assert.equal(second.ranges.length, 1 + 3); // the probe and parts 3, 4, 5
    assert.equal(await store.load(`${url}/a.bin`), null);
  });

  it('parts of an older version are not mixed into a new one', async () => {
    const store = memoryStore();
    await store.begin(`${url}/a.bin`, { total: data.length, tag: 'W/"old"', chunkBytes: 65536 });
    await store.put(`${url}/a.bin`, 0, new Blob([new Uint8Array(65536)]));
    await sameBytes(await downloadFile({ ...base(), store }), data);
  });

  it('a file that changes in the middle makes the download start over', async () => {
    let changed = false;
    const send: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      if (changed || rangeOf(init) !== 'bytes=65536-131071') return res;
      changed = true;
      return new Response(res.body, { status: 206, headers: { etag: 'W/"other"' } });
    };
    await sameBytes(await downloadFile({ ...base(), fetch: send, concurrency: 1 }), data);
    assert.ok(changed);
  });

  it('a server without range support is read in one request', async () => {
    let calls = 0;
    const send: typeof fetch = async () => { calls++; return new Response(new Uint8Array(data)); };
    await sameBytes(await downloadFile({ ...base(), fetch: send }), data);
    assert.equal(calls, 1);
  });

  it('an empty file is an empty blob', async () => {
    assert.equal((await downloadFile({ ...base(), url: `${url}/empty.bin` })).size, 0);
  });

  it('a wrong content id is refused', async () => {
    await assert.rejects(downloadFile({ ...base(), id: '0000000000000000' }), (e: unknown) => e instanceof TransferError && e.code === 'hash_mismatch');
  });

  it('a silent connection is dropped and the part asked for again', async () => {
    let hung = false;
    const send: typeof fetch = (input, init) => {
      if (hung || rangeOf(init) === 'bytes=0-0') return fetch(input, init);
      hung = true;
      return new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('aborted'))));
    };
    await sameBytes(await downloadFile({ ...base(), fetch: send, stallMs: 80, concurrency: 1 }), data);
    assert.ok(hung);
  });

  it('offline: waits for the network; cancel ends the wait', async () => {
    let online = true;
    const listeners = new Set<() => void>();
    const network = { isOnline: () => online, subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; } };
    const dropOnce = () => {
      let dropped = false;
      return spy((r) => {
        if (dropped || r === 'bytes=0-0') return false;
        dropped = true;
        online = false;
        return true;
      });
    };
    await sameBytes(await downloadFile({
      ...base(), network, retries: 0, fetch: dropOnce().fetch, concurrency: 1,
      onProgress: (p) => { if (p.state === 'paused') setTimeout(() => { online = true; for (const l of [...listeners]) l(); }, 20); },
    }), data);

    const ctl = new AbortController();
    await assert.rejects(
      downloadFile({ ...base(), network, fetch: dropOnce().fetch, signal: ctl.signal, onProgress: (p) => { if (p.state === 'paused') ctl.abort(); } }),
      (e: unknown) => e instanceof TransferError && e.code === 'cancelled',
    );
  });
});
