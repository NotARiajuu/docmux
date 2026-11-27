import { ProgressEmitter } from '../progress/cli.mjs';
import {
  jobStartedEvent, progressEvent, warningEvent, jobCompletedEvent, jobFailedEvent, jobCancelledEvent,
} from '../progress/jsonl.mjs';

/**
 * JSONL integration surface (protocol v:1). The host consumes stdout (or
 * --events pipe:N) as a line-oriented event stream; unknown fields must be
 * ignored by hosts, breaking changes bump `v`.
 */
export class JsonlReporter {
  constructor({ jobId, write }) {
    this.jobId = jobId;
    this.write = write;
  }

  emit(ev) {
    this.write(JSON.stringify(ev) + '\n');
  }

  started() { this.emit(jobStartedEvent(this.jobId)); }
  progress(snapshot) { this.emit(progressEvent(this.jobId, snapshot)); }
  warning(w) { this.emit(warningEvent(this.jobId, w.code ?? 'generic', w.fields, w.message)); }
  completed(output, lossy) { this.emit(jobCompletedEvent(this.jobId, output, lossy)); }
  failed(err) { this.emit(jobFailedEvent(this.jobId, err.kind, err.exitCode, err.message)); }
  cancelled() { this.emit(jobCancelledEvent(this.jobId)); }
}

/** ProgressEmitter whose sink is the JSONL event stream. */
export function createJsonlProgressEmitter({ jobId, write, core, input, output }) {
  const reporter = new JsonlReporter({ jobId, write });
  const emitter = new ProgressEmitter({
    core,
    write,
    format: (snap) => JSON.stringify(progressEvent(jobId, snap)),
    input,
    output,
    heartbeatMs: 300,
  });
  return { emitter, reporter };
}
