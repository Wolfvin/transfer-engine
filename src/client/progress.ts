// @WHAT: What a running transfer reports to its caller, and how several troubled requests become one state
// @PART:  client
// @ENTRY: troubleBoard

import type { Trouble } from './request';

export interface Progress {
  done: number;
  total: number;
  /** Bytes that did not need transferring (already on the other side). Included in `done`. */
  reused: number;
  connections: number;
  /** Total bytes/sec over the last window (0 until the first window ends). */
  bytesPerSec: number;
  /** `waiting`: behind an earlier transfer of the same target. `paused`: offline. */
  state: 'waiting' | 'transferring' | 'retrying' | 'paused';
  /** Failed tries of the request in trouble (0 when none is). */
  failures: number;
  /** Code of the latest error while retrying or paused. */
  error?: string;
}

export const waitingProgress = (total: number): Progress => ({ done: 0, total, reused: 0, connections: 0, bytesPerSec: 0, state: 'waiting', failures: 0 });

/** Collects the trouble of parallel requests; `changed` runs whenever the overall standing may differ. */
export function troubleBoard(changed: () => void) {
  const troubles = new Map<symbol, Trouble>();
  return {
    get troubled(): boolean {
      return troubles.size > 0;
    },
    standing(): Pick<Progress, 'state' | 'failures' | 'error'> {
      const all = [...troubles.values()];
      const worst = all.find((t) => t.state === 'paused') ?? all[0];
      return worst ? { state: worst.state, failures: worst.failures, error: worst.error?.code } : { state: 'transferring', failures: 0 };
    },
    /** The `onTrouble` of one request. */
    watcher(): (t: Trouble | undefined) => void {
      const me = Symbol();
      return (t) => {
        if (t) troubles.set(me, t);
        else if (!troubles.delete(me)) return;
        changed();
      };
    },
  };
}
