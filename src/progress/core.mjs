/**
 * ProgressCore — THE single progress implementation.
 *
 * Both output forms (CLI key=value, integration JSONL) render the same
 * snapshot; they must never re-derive progress. The only difference is that
 * the CLI keeps `null` (meaning N/A) while the integration renderer replaces
 * it with `estimatedPercent` (hosts need a 0..100 integer, never N/A).
 *
 * Invariants (asserted by tests):
 *   - `percent` never decreases for one job (monotonic guard)
 *   - `estimatedPercent` is always a 0..100 integer and never decreases
 *   - `estimated` is true while any started, unfinished stage has no total,
 *     and may flip back to false once precise stages take over
 */

export const STAGE_ORDER = Object.freeze(['parse', 'delegate', 'render', 'finalize']);

export const DEFAULT_WEIGHTS = Object.freeze({
  parse: 0.35,
  delegate: 0.15,
  render: 0.45,
  finalize: 0.05,
});

function clamp01(x) {
  if (!Number.isFinite(x)) return 0;
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

export class ProgressCore {
  /**
   * @param {{weights?: Record<string, number>, estimateDurationMs?: number, now?: () => number}} [opts]
   */
  constructor(opts = {}) {
    this.weights = { ...DEFAULT_WEIGHTS, ...(opts.weights ?? {}) };
    // Only stages that this job will actually run count towards the total.
    // Without this a native conversion would cap at 85% because the unused
    // `delegate` weight never starts.
    const requested = Array.isArray(opts.planned) && opts.planned.length ? opts.planned : STAGE_ORDER;
    this.planned = STAGE_ORDER.filter((s) => requested.includes(s));
    const sum = this.planned.reduce((a, s) => a + (this.weights[s] ?? 0), 0);
    if (!(sum > 0)) throw new Error('progress: stage weights must sum to a positive value');
    this.normalized = Object.fromEntries(this.planned.map((s) => [s, (this.weights[s] ?? 0) / sum]));

    this.estimateDurationMs = Number(opts.estimateDurationMs ?? 60000);
    this.now = opts.now ?? (() => Date.now());

    this.t0 = this.now();
    this.states = Object.fromEntries(
      STAGE_ORDER.map((s) => [s, {
        started: false,
        finished: false,
        done: 0,
        total: null,
        unit: 'node',
        beganAt: null,
        endedAt: null,
      }]),
    );
    this.currentStage = null;
    this.lastPercent = -1; // last precise integer emitted (for the monotonic guard)
    this.lastEstimatedPercent = -1;
  }

  beginStage(stage, { total = null, unit = 'node' } = {}) {
    if (!STAGE_ORDER.includes(stage)) throw new Error(`progress: unknown stage "${stage}"`);
    const st = this.states[stage];
    st.started = true;
    st.finished = false;
    st.beganAt = this.now();
    st.endedAt = null;
    st.total = total == null ? null : Math.max(0, Number(total));
    if (unit) st.unit = unit;
    this.currentStage = stage;
    return this;
  }

  setDone(stage, done) {
    const st = this.states[stage];
    if (!st.started) this.beginStage(stage);
    st.done = Math.max(0, Number(done) || 0);
    if (st.total != null && st.done > st.total) st.total = st.done;
    this.currentStage = stage;
    return this;
  }

  addDone(stage, delta) {
    const st = this.states[stage];
    return this.setDone(stage, (st?.done ?? 0) + (Number(delta) || 0));
  }

  endStage(stage, { done = null } = {}) {
    const st = this.states[stage];
    if (!st.started) this.beginStage(stage);
    if (done != null) st.done = Number(done);
    if (st.total != null) st.done = st.total;
    st.finished = true;
    st.endedAt = this.now();
    this.currentStage = stage;
    return this;
  }

  finish() {
    for (const s of STAGE_ORDER) {
      const st = this.states[s];
      if (st.started && !st.finished) this.endStage(s);
    }
    return this;
  }

  /** Fraction in [0,1] including time-based estimates for unknown totals. */
  _fraction(now, { allowEstimate }) {
    let sum = 0;
    for (const s of this.planned) {
      const st = this.states[s];
      if (!st.started) continue;
      const w = this.normalized[s] ?? 0;
      if (st.finished) {
        sum += w;
        continue;
      }
      if (st.total != null && st.total > 0) {
        sum += w * clamp01(st.done / st.total);
      } else if (allowEstimate) {
        const began = st.beganAt ?? this.t0;
        const elapsed = Math.max(0, now - began);
        const frac = clamp01(elapsed / Math.max(1, this.estimateDurationMs));
        // time-based estimates never reach 100% — they cap just below
        sum += w * Math.min(frac, 0.99);
      }
    }
    return clamp01(sum);
  }

  /**
   * @returns {{
   *   stage: string, unit: string, done: number, total: number|null,
   *   percent: number|null, estimatedPercent: number, estimated: boolean,
   *   throughput: number|null, elapsed_ms: number
   * }}
   */
  snapshot() {
    const now = this.now();
    const active = this.planned.filter((s) => this.states[s].started && !this.states[s].finished);
    const estimated = active.some((s) => this.states[s].total == null);

    const frac = this._fraction(now, { allowEstimate: true });
    const estimatedPercentRaw = Math.round(clamp01(frac) * 100);
    this.lastEstimatedPercent = Math.max(this.lastEstimatedPercent, estimatedPercentRaw);

    let percent = null;
    if (!estimated) {
      const raw = Math.round(clamp01(this._fraction(now, { allowEstimate: false })) * 100);
      // monotonic guard: same job must never report a smaller percent
      const guarded = Math.max(this.lastPercent < 0 ? 0 : this.lastPercent, raw);
      this.lastPercent = guarded;
      percent = Math.min(guarded, 100);
    }

    const stage = this.currentStage ?? (STAGE_ORDER.find((s) => this.states[s].started) ?? 'parse');
    const st = this.states[stage];
    const elapsed_ms = now - this.t0;
    const throughput = st.done > 0 && elapsed_ms > 0 ? st.done / (elapsed_ms / 1000) : null;

    return {
      stage,
      unit: st.unit,
      done: st.done,
      total: st.total,
      percent,
      estimatedPercent: Math.min(this.lastEstimatedPercent, 100),
      estimated,
      throughput,
      elapsed_ms,
    };
  }
}
