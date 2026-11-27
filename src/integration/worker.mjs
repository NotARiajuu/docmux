import { parentPort, workerData } from 'node:worker_threads';
import { createRegistry } from '../bootstrap.mjs';
import { ProgressCore } from '../progress/core.mjs';
import { plannedStages, stageWeightsFor } from '../engine/plan.mjs';
import { convertPlan } from '../engine/convert.mjs';
import { CancellationToken } from '../engine/ir-merge.mjs';
import * as ev from '../progress/jsonl.mjs';
import { DocError, isDocError } from '../error.mjs';

/**
 * Integration-mode conversion worker.
 *
 * Why a worker: native parsers/renderers are CPU-bound and synchronous, so the
 * main event loop cannot observe `stdin` EOF (the stdio cancellation channel)
 * while they run. Running the conversion here keeps the main thread free to
 * watch stdin and the timeout, so cancellation lands within milliseconds and
 * `job_cancelled` + exit 9 is emitted even in the middle of a long render.
 *
 * Events are posted to the parent, which owns the event sink (stdout or
 * `--events pipe:N`) and therefore the single writer.
 */
const { plan, jobId, sab } = workerData;
const flag = new Int32Array(sab);

const registry = createRegistry({ env: process.env });
const planned = plannedStages(plan, registry);
const core = new ProgressCore({
  weights: plan.global.weights ?? stageWeightsFor(planned),
  planned,
  estimateDurationMs: plan.global.estimateDurationMs,
});

const cancel = new CancellationToken().attachFlag(sab);

let lastPercent = -1;
let lastEmitAt = 0;

function postEvent(e) { post({ type: 'event', ev: e }); }

function post(o) {
  try { parentPort.postMessage(o); } catch { /* parent gone */ }
}

function emitProgress(force = false) {
  const snap = core.snapshot();
  const e = ev.progressEvent(jobId, snap);
  const now = Date.now();
  const changed = e.percent !== lastPercent;
  if (!force && !(changed && now - lastEmitAt >= 50) && now - lastEmitAt < 200) return;
  lastPercent = e.percent;
  lastEmitAt = now;
  postEvent(e);
}

const hooks = {
  onWarning: (w) => postEvent(ev.warningEvent(jobId, w.code, w.fields, w.message)),
  onParsed: () => {},
  onStage: () => emitProgress(true),
  onProgress: () => emitProgress(false),
};

const ticker = setInterval(() => emitProgress(false), 200);
if (ticker.unref) ticker.unref();

postEvent(ev.jobStartedEvent(jobId));

try {
  const result = await convertPlan({ plan, registry, core, cancel, hooks });
  emitProgress(true);
  postEvent(ev.jobCompletedEvent(jobId, result.output, result.lossy));
  post({ type: 'done', code: 0 });
} catch (err) {
  const de = isDocError(err) ? err : new DocError('generic', err?.message ?? String(err), { cause: err });
  if (de.kind === 'cancelled') {
    postEvent(ev.jobCancelledEvent(jobId));
    post({ type: 'done', code: 9 });
  } else {
    postEvent(ev.jobFailedEvent(jobId, de.kind, de.exitCode, de.message));
    post({ type: 'done', code: de.exitCode });
  }
}
