// @WHAT: Runs a list of transfer tasks on a fixed or adaptive number of connections
// @PART:  client
// @ENTRY: runPool

import { AdaptiveController } from './adaptive';

export interface PoolOptions<T> {
  /** `run` may push more tasks while the pool is running. */
  tasks: T[];
  run(task: T): Promise<void>;
  /** A number fixes the pool size; 'adaptive' (default) lets AdaptiveController choose. */
  concurrency?: number | 'adaptive';
  maxConcurrency?: number;
  windowMs?: number;
  /** Bytes transferred so far; the throughput is measured from it. */
  doneBytes(): number;
  /** While true the rate says nothing about the link and is not fed to the controller. */
  troubled(): boolean;
  /** Called on the first failure, to stop the other tasks. */
  abort(): void;
  onTick(connections: number, bytesPerSec: number): void;
}

export async function runPool<T>(o: PoolOptions<T>): Promise<void> {
  const windowMs = o.windowMs ?? 1500;
  const controller = new AdaptiveController({ max: o.maxConcurrency ?? 8, start: 1 });
  const fixed = typeof o.concurrency === 'number' ? Math.max(1, Math.floor(o.concurrency)) : null;
  let limit = fixed ?? controller.limit;
  let running = 0;
  let bytesPerSec = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      let failed = false;
      const pump = () => {
        if (failed) return;
        while (running < limit && o.tasks.length > 0) {
          const task = o.tasks.shift()!;
          running++;
          o.run(task).then(
            () => { running--; o.onTick(running, bytesPerSec); pump(); },
            (e) => { running--; failed = true; o.abort(); reject(e); },
          );
        }
        if (o.tasks.length === 0 && running === 0) resolve();
      };
      let lastAt = Date.now();
      let lastBytes = o.doneBytes();
      timer = setInterval(() => {
        const now = Date.now();
        const bytes = o.doneBytes();
        bytesPerSec = Math.max(0, ((bytes - lastBytes) / Math.max(1, now - lastAt)) * 1000);
        lastBytes = bytes;
        lastAt = now;
        if (fixed === null && o.tasks.length + running > 1 && !o.troubled()) {
          limit = controller.observe(bytesPerSec);
          pump();
        }
        o.onTick(running, bytesPerSec);
      }, windowMs);
      pump();
    });
  } finally {
    if (timer) clearInterval(timer);
  }
}
