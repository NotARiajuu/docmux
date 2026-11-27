import { ProgressCore } from './core.mjs';

/**
 * CLI form: structured `key=value` lines written to a sink (stderr, pipe:N or
 * a file). `percent` and `total` stay `N/A` when they cannot be known — this is
 * the documented difference from the integration form.
 */
export function formatCliProgress(snapshot, { input = 'N/A', output = 'N/A', final = false } = {}) {
  const fmtNum = (v) => (v == null || !Number.isFinite(v) ? 'N/A' : String(Math.round(v)));
  const fmtPercent = (v) => (v == null ? 'N/A' : String(v));
  const fmtThroughput = (v) => (v == null || !Number.isFinite(v) ? 'N/A' : `${v.toFixed(1)}/s`);
  return [
    `progress=${final ? 'end' : 'continue'}`,
    `input=${input}`,
    `output=${output}`,
    `stage=${snapshot.stage}`,
    `unit=${snapshot.unit}`,
    `done=${fmtNum(snapshot.done)}`,
    `total=${fmtNum(snapshot.total)}`,
    `percent=${fmtPercent(snapshot.percent)}`,
    `estimated=${snapshot.estimated ? 'true' : 'false'}`,
    `throughput=${fmtThroughput(snapshot.throughput)}`,
    `elapsed_ms=${Math.max(0, Math.round(snapshot.elapsed_ms))}`,
  ].join('\n');
}

/** Human-readable one-line progress (default when no -progress is given). */
export function formatHumanProgress(snapshot, { input = 'N/A', output = 'N/A' } = {}) {
  const pct = snapshot.percent == null ? '~' + snapshot.estimatedPercent + '%' : snapshot.percent + '%';
  const total = snapshot.total == null ? '?' : snapshot.total;
  const thr = snapshot.throughput == null ? '' : ` ${snapshot.throughput.toFixed(0)}${snapshot.unit}/s`;
  return `${snapshot.stage} ${pct} ${snapshot.done}/${total} ${snapshot.unit}${thr}`;
}

/**
 * Drives a ProgressCore and a sink. Guarantees:
 *   - an event on every percent change
 *   - at least one event every `heartbeatMs` (default 400ms, < 500ms contract)
 *   - a final `progress=end` event
 */
export class ProgressEmitter {
  constructor({
    core = new ProgressCore(),
    write,
    format = (snap, ctx) => formatCliProgress(snap, ctx),
    input = 'N/A',
    output = 'N/A',
    heartbeatMs = 400,
    now = () => Date.now(),
  } = {}) {
    this.core = core;
    this.write = write;
    this.format = format;
    this.input = input;
    this.output = output;
    this.heartbeatMs = Math.min(Math.max(heartbeatMs, 100), 500);
    this.now = now;
    this.lastEmitAt = 0;
    this.lastPercent = null;
    this.lastEstimatedPercent = -1;
    this.timer = null;
    this.stopped = false;
  }

  start() {
    if (this.timer) return;
    this.emit(true); // initial event so hosts see a stage immediately
    this.timer = setInterval(() => this.emit(false), Math.min(200, this.heartbeatMs));
    if (this.timer.unref) this.timer.unref();
  }

  emit(force = false) {
    if (this.stopped) return;
    const snap = this.core.snapshot();
    const now = this.now();
    const pctChanged =
      snap.percent !== this.lastPercent || snap.estimatedPercent !== this.lastEstimatedPercent;
    const due = now - this.lastEmitAt >= this.heartbeatMs;
    const minSpacing = now - this.lastEmitAt >= 50; // never more than 20Hz
    // Contract: always send on a percent change, but coalesce bursts produced by
    // CPU-bound loops into at most one event per 50ms.
    if (!force && !(pctChanged && minSpacing) && !due) return;
    this.lastPercent = snap.percent;
    this.lastEstimatedPercent = snap.estimatedPercent;
    this.lastEmitAt = now;
    this.write(this.format(snap, { input: this.input, output: this.output, final: false }) + '\n');
  }

  stop(final = true) {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (final) {
      const snap = this.core.snapshot();
      this.write(this.format(snap, { input: this.input, output: this.output, final: true }) + '\n');
    }
  }
}
