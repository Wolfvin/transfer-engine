// @WHAT: Transfers of the same target take turns, within one page or process
// @PART:  client
// @ENTRY: takeTurn

import { TransferError } from './transport';

/** Last caller in line per target. */
const lines = new Map<string, Promise<void>>();

/** Resolves when earlier calls for `key` are done; returns the function that lets the next one in. */
export async function takeTurn(key: string, signal: AbortSignal | undefined, onWait: () => void): Promise<() => void> {
  const ahead = lines.get(key);
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const tail = (ahead ?? Promise.resolve()).then(() => mine);
  lines.set(key, tail);
  void tail.then(() => { if (lines.get(key) === tail) lines.delete(key); });
  if (ahead) {
    onWait();
    await new Promise<void>((resolve) => {
      void ahead.then(resolve);
      signal?.addEventListener('abort', () => resolve(), { once: true });
      if (signal?.aborted) resolve();
    });
  }
  if (signal?.aborted) {
    release();
    throw new TransferError(0, 'cancelled');
  }
  return release;
}
