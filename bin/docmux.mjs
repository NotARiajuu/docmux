#!/usr/bin/env node
import { main } from '../src/main.mjs';

/**
 * Explicit flush-then-exit: the stdio-integration cancellation watcher runs in
 * a worker thread blocked on readSync(0); such a thread is not reliably
 * interruptible on Windows, so waiting for a natural event-loop drain can hang
 * the process after the job is finished. Flushing stdout/stderr first keeps
 * the event stream complete.
 */
function exitAfterFlush(code) {
  let pending = 2;
  const done = () => { if (--pending === 0) process.exit(code); };
  try { process.stdout.write('', done); } catch { done(); }
  try { process.stderr.write('', done); } catch { done(); }
  // Safety net: never hang if a stream callback is dropped.
  const t = setTimeout(() => process.exit(code), 2000);
  if (t.unref) t.unref();
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; exitAfterFlush(code); },
  (err) => {
    // Last-resort guard: never let an unexpected throw produce a bare stack trace.
    const message = err && err.stack ? err.stack : String(err);
    process.stderr.write(`[error] internal_error: ${message}\n`);
    process.exitCode = 1;
    exitAfterFlush(1);
  },
);
