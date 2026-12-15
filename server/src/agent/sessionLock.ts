// Per-session FIFO queue: operations on the same session run one at a time, in arrival order,
// so overlapping voice transcripts, double taps and edits can't interleave or overwrite each other.
// Different sessions don't block each other. A failing operation never blocks the ones queued behind it.

const tails = new Map<string, Promise<unknown>>();

export function withSessionLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const previous = tails.get(sessionId) ?? Promise.resolve();
  const run = previous.then(fn, fn); // run after the previous one settles, whether it succeeded or failed
  const tail = run.catch(() => undefined);
  tails.set(sessionId, tail);
  tail.then(() => {
    if (tails.get(sessionId) === tail) tails.delete(sessionId); // don't leak finished sessions
  });
  return run;
}
