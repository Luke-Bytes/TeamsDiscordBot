import { test } from "./test";

type Scheduled = { due: number; run: () => void };

/**
 * Advance virtual time to the next scheduled timeout only after promise
 * continuations have settled. Use only with fully mocked I/O, never real
 * process, filesystem or network deadlines. The runner watchdog stays real.
 */
export async function withVirtualTimers<T>(work: () => Promise<T>): Promise<T> {
  const originalSet = global.setTimeout;
  const originalClear = global.clearTimeout;
  const originalNow = Date.now;
  const immediate = global.setImmediate;
  let now = originalNow();
  let sequence = 0;
  const pending = new Map<number, Scheduled>();
  let done = false;
  let result: T;
  let failure: unknown;
  let failed = false;
  Date.now = () => now;
  global.setTimeout = ((
    callback: (...args: any[]) => void,
    ms = 0,
    ...args: any[]
  ) => {
    const id = ++sequence;
    pending.set(id, {
      due: now + Math.max(1, ms),
      run: () => callback(...args),
    });
    return id;
  }) as unknown as typeof setTimeout;
  global.clearTimeout = ((id: number) => {
    pending.delete(id);
  }) as typeof clearTimeout;
  try {
    void Promise.resolve()
      .then(work)
      .then(
        (value) => {
          result = value;
          done = true;
        },
        (error) => {
          failure = error;
          failed = true;
          done = true;
        }
      );
    while (!done) {
      await new Promise<void>((resolve) => immediate(resolve));
      if (done) break;
      const next = [...pending].sort((a, b) => a[1].due - b[1].due)[0];
      if (!next)
        throw new Error("Virtual timer test stalled without a pending timer");
      const [id, timer] = next;
      pending.delete(id);
      now = timer.due;
      timer.run();
    }
    if (failed) throw failure;
    return result!;
  } finally {
    global.setTimeout = originalSet;
    global.clearTimeout = originalClear;
    Date.now = originalNow;
  }
}

export function virtualTimerTest(
  name: string,
  work: () => Promise<void>
): void {
  test(name, () => withVirtualTimers(work));
}
