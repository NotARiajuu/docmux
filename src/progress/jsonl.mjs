/**
 * Integration form (JSONL, protocol v:1).
 *
 * Difference from the CLI form, asserted in tests:
 *   - `percent` is ALWAYS a 0..100 integer — hosts draw progress bars and must
 *     never receive N/A. When the CLI would print N/A, this renderer emits the
 *     estimated value and sets `estimated: true`.
 *   - events carry job_id/stage and a protocol version.
 */
export const PROTOCOL_VERSION = 1;

export function jobStartedEvent(jobId) {
  return { event: 'job_started', v: PROTOCOL_VERSION, job_id: jobId };
}

export function progressEvent(jobId, snapshot) {
  const percent = snapshot.percent == null ? snapshot.estimatedPercent : snapshot.percent;
  return {
    event: 'progress',
    v: PROTOCOL_VERSION,
    job_id: jobId,
    stage: snapshot.stage,
    percent: Math.max(0, Math.min(100, Math.round(percent))),
    estimated: Boolean(snapshot.estimated),
    done: snapshot.done,
    total: snapshot.total,
    unit: snapshot.unit,
    elapsed_ms: Math.max(0, Math.round(snapshot.elapsed_ms)),
  };
}

export function warningEvent(jobId, code, fields, message = null) {
  const ev = { event: 'warning', v: PROTOCOL_VERSION, job_id: jobId, code };
  if (fields && fields.length) ev.fields = [...fields];
  if (message) ev.message = message;
  return ev;
}

export function jobCompletedEvent(jobId, output, lossy) {
  return { event: 'job_completed', v: PROTOCOL_VERSION, job_id: jobId, output, lossy: Boolean(lossy) };
}

export function jobFailedEvent(jobId, code, exit, message) {
  return { event: 'job_failed', v: PROTOCOL_VERSION, job_id: jobId, code, exit, message };
}

export function jobCancelledEvent(jobId) {
  return { event: 'job_cancelled', v: PROTOCOL_VERSION, job_id: jobId };
}
