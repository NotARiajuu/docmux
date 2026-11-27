import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { parseArgs, USAGE } from './cli/parser.mjs';
import { DocError, isDocError } from './error.mjs';
import { createRegistry } from './bootstrap.mjs';
import { formatByExtension, canonicalFormat, ConverterRegistry } from './registry.mjs';
import { convertPlan } from './engine/convert.mjs';
import { plannedStages, stageWeightsFor } from './engine/plan.mjs';
import { CancellationToken, isPipeSpec } from './engine/ir-merge.mjs';
import { ProgressCore } from './progress/core.mjs';
import { ProgressEmitter, formatCliProgress, formatHumanProgress } from './progress/cli.mjs';
import { createJsonlProgressEmitter } from './integration/jsonl.mjs';
import { createServeServer } from './integration/serve.mjs';

export const VERSION = '0.1.0';

export async function main(argv) {
  let plan;
  try {
    plan = parseArgs(argv);
  } catch (err) {
    return fail(err, { errorJson: argv.includes('--error-json') });
  }

  if (plan.mode === 'help') { process.stdout.write(USAGE); return 0; }
  if (plan.mode === 'version') { process.stdout.write(`docmux ${VERSION}\n`); return 0; }

  let registry;
  try {
    registry = createRegistry();
  } catch (err) {
    return fail(err, { errorJson: plan.global.errorJson });
  }

  if (plan.mode === 'list-formats') return listFormats(plan, registry);
  if (plan.mode === 'capabilities') {
    process.stdout.write(JSON.stringify(registry.capabilities(), null, 2) + '\n');
    return 0;
  }
  if (plan.mode === 'serve') {
    try {
      await createServeServer({ plan, registry, version: VERSION });
      return 0;
    } catch (err) {
      return fail(err, { errorJson: plan.global.errorJson });
    }
  }

  return runConvert(plan, registry);
}

// ---------------------------------------------------------------------------
// discovery
// ---------------------------------------------------------------------------

function listFormats(plan, registry) {
  const formats = registry.listFormats();
  if (plan.global.human) {
    const rows = [['FORMAT', 'PARSER', 'RENDERER', 'LOSSY FIELDS', 'FEATURES']];
    for (const f of formats) {
      rows.push([
        f.name,
        statusCell(f.parser),
        statusCell(f.renderer),
        f.lossy.join(',') || '-',
        f.features.join(',') || '-',
      ]);
    }
    const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
    const table = rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i])).join('  ')).join('\n');
    process.stdout.write(table + '\n');
    // Unsupported entries must carry a discoverable reason (spec §2/§6), not
    // just the word "unsupported".
    for (const f of formats) {
      if (f.parser.status === 'unsupported') process.stdout.write(`  ${f.name}: input unsupported — ${f.parser.reason}\n`);
      if (f.renderer.status === 'unsupported') process.stdout.write(`  ${f.name}: output unsupported — ${f.renderer.reason}\n`);
    }
    return 0;
  }
  process.stdout.write(JSON.stringify({ version: 1, formats }, null, 2) + '\n');
  return 0;
}

function statusCell(slot) {
  if (slot.status === 'unsupported') return 'unsupported';
  return slot.status;
}

// ---------------------------------------------------------------------------
// conversion
// ---------------------------------------------------------------------------

async function runConvert(plan, registry) {
  const g = plan.global;

  // ---- output channel isolation (integration mode) -----------------------
  const eventsUrl = g.events ?? (g.integration ? 'stdout' : null);
  const outputIsStdout = isStdoutTarget(plan.output?.path);

  if (g.events && !g.integration) {
    return fail(new DocError(
      'usage_error',
      '--events only applies with --integration jsonl (there is no event stream in plain CLI mode)',
      {},
    ), { errorJson: g.errorJson });
  }

  if (g.integration && !g.events && outputIsStdout) {
    return fail(new DocError(
      'usage_error',
      'in --integration jsonl mode stdout is reserved for the event stream; write the document to a file or -o pipe:N (N>=3), or redirect events with --events pipe:N',
      {},
    ), { errorJson: g.errorJson });
  }
  if (g.integration && g.events && isPipeSpec(g.events)) {
    const m = /^pipe:(\d+)$/.exec(g.events);
    if (m && Number(m[1]) < 3) {
      return fail(new DocError('usage_error', `--events must use pipe:N with N>=3 (got ${g.events})`, {}), { errorJson: g.errorJson });
    }
  }

  // ---- sinks -------------------------------------------------------------
  let progressSink = null;
  let eventsSink = null;
  try {
    if (eventsUrl) eventsSink = openSink(eventsUrl);
    if (!g.integration) {
      if (g.progress) progressSink = openSink(g.progress);
      else if (!g.noProgress && !g.errorJson) {
        // --error-json promises a machine-only stderr, so the default human
        // progress line is suppressed (an explicit -progress still applies).
        const tty = Boolean(process.stderr.isTTY);
        progressSink = {
          write: (s) => { process.stderr.write(tty ? `\r${s.replace(/\n$/, '')}` : s); },
          close: () => { if (tty) process.stderr.write('\n'); },
        };
      }
    }
  } catch (err) {
    return fail(new DocError('permission_error', `cannot open output sink: ${err.message}`, { cause: err }), { errorJson: g.errorJson });
  }

  const jobId = g.jobId ?? `job_${Math.random().toString(16).slice(2, 10)}`;

  // Integration mode runs the conversion in a worker so the main thread stays
  // free to watch stdin/timeout (see src/integration/worker.mjs).
  if (g.integration && !g.dryRun) {
    return runIntegrationMode({ plan, registry, eventsSink });
  }

  const planned = plannedStages(plan, registry);
  const core = new ProgressCore({
    weights: g.weights ?? stageWeightsFor(planned),
    planned,
    estimateDurationMs: g.estimateDurationMs ?? Number(process.env.DOCMUX_ESTIMATE_DURATION_MS ?? 60000),
  });

  const cancel = new CancellationToken();
  const cleanup = wireCancellation(plan, cancel);

  let reporter = null;
  let emitter = null;

  // --dry-run must not execute anything, so no progress emitter is started.
  if (progressSink && !g.dryRun) {
    const human = !g.progress;
    emitter = new ProgressEmitter({
      core,
      write: (s) => progressSink.write(s),
      format: human ? (snap) => formatHumanProgress(snap) : (snap, ctx) => formatCliProgress(snap, ctx),
      input: plan.inputs.map((i) => i.path).join(',') || 'N/A',
      output: plan.output?.path ?? 'N/A',
      heartbeatMs: 400,
    });
    emitter.start();
  }

  const hooks = {
    onWarning: (w) => {
      if (reporter) reporter.warning(w);
      if (!g.errorJson) process.stderr.write(formatWarningHuman(w) + '\n');
      process.stderr.write(JSON.stringify({ level: 'warning', code: w.code, ...(w.fields?.length ? { fields: w.fields } : {}), ...(w.message ? { message: w.message } : {}) }) + '\n');
    },
    onParsed: () => {},
    onStage: () => { if (emitter) emitter.emit(true); },
    // In-loop progress: CPU-bound parsers never yield to the event loop, so the
    // emitter timer cannot fire. Emit from the report() hook as well.
    onProgress: () => { if (emitter) emitter.emit(false); },
  };

  try {
    if (g.dryRun) {
      const planJson = describePlan(plan, registry);
      process.stdout.write(JSON.stringify(planJson, null, 2) + '\n');
      if (emitter) emitter.stop(!g.integration);
      cleanup();
      return 0;
    }

    const result = await convertPlan({ plan, registry, core, cancel, hooks });

    if (emitter) emitter.stop(!g.integration);
    if (reporter) reporter.completed(result.output, result.lossy);
    cleanup();
    return 0;
  } catch (err) {
    const de = isDocError(err) ? err : new DocError('generic', err?.message ?? String(err), { cause: err });
    if (emitter) emitter.stop(false);
    cleanup();

    if (de.kind === 'cancelled') {
      if (reporter) reporter.cancelled();
      if (!g.errorJson) process.stderr.write(de.toHuman() + '\n');
      process.stderr.write(JSON.stringify(de.toJSON()) + '\n');
      return 9;
    }
    return fail(de, { errorJson: g.errorJson, reporter });
  } finally {
    try { progressSink?.close(); } catch { /* ignore */ }
  }
}

/**
 * stdio integration mode (`--integration jsonl`).
 *
 * The document conversion runs in a worker thread; this thread only:
 *   - forwards the worker's events to the single event sink,
 *   - watches the cancellation channels (stdin EOF, SIGTERM/SIGINT, timeout),
 *   - returns the worker's exit code.
 * The cancellation flag lives in a SharedArrayBuffer so the worker's
 * synchronous conversion loop observes it within milliseconds.
 */
async function runIntegrationMode({ plan, registry, eventsSink }) {
  const g = plan.global;
  const jobId = g.jobId ?? `job_${Math.random().toString(16).slice(2, 10)}`;
  const sab = new SharedArrayBuffer(4);
  const flag = new Int32Array(sab);
  const trip = (reason) => {
    if (Atomics.load(flag, 0) === 1) return;
    Atomics.store(flag, 0, 1);
    void reason;
  };

  const worker = new Worker(new URL('./integration/worker.mjs', import.meta.url), {
    workerData: { plan, jobId, sab },
  });

  const offs = [];
  const stdinIsInput = plan.inputs.some((i) => i.path === '-' || i.path === 'pipe:0');
  if (!stdinIsInput) {
    const onEnd = () => trip('stdin closed');
    process.stdin.on('end', onEnd);
    process.stdin.on('close', onEnd);
    process.stdin.on('error', onEnd);
    try { process.stdin.resume(); } catch { /* stdin already gone */ }
    offs.push(() => {
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('close', onEnd);
      process.stdin.removeListener('error', onEnd);
      try { process.stdin.pause(); } catch { /* ignore */ }
    });
  }
  const onSignal = () => trip('signal');
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  offs.push(() => {
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
  });
  if (g.timeoutMs) {
    const t = setTimeout(() => trip('timeout'), g.timeoutMs);
    if (t.unref) t.unref();
    offs.push(() => clearTimeout(t));
  }

  const code = await new Promise((resolve) => {
    worker.on('exit', (c) => {
    });
    worker.on('message', (m) => {
      if (m && m.type === 'event') {
        eventsSink.write(JSON.stringify(m.ev) + '\n');
        if (m.ev.event === 'job_failed' && !g.errorJson) {
          process.stderr.write(`[error] ${m.ev.code}: ${m.ev.message}\n`);
        }
        return;
      }
      if (m && m.type === 'done') resolve(m.code);
    });
    worker.on('error', (err) => {
      eventsSink.write(JSON.stringify({
        event: 'job_failed', v: 1, job_id: jobId, code: 'generic', exit: 1,
        message: err?.message ?? String(err),
      }) + '\n');
      resolve(1);
    });
  });

  for (const off of offs) { try { off(); } catch { /* ignore */ } }
  try { await worker.terminate(); } catch { /* worker may already be gone */ }
  return code;
}

function isStdoutTarget(p) {
  return p === '-' || p === 'pipe:1';
}

function wireCancellation(plan, cancel) {
  const offs = [];
  const onSignal = () => cancel.cancel('signal');
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  offs.push(() => {
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
  });

  const stdinIsInput = plan.inputs.some((i) => i.path === '-' || i.path === 'pipe:0');
  // stdio integration mode watches stdin in runIntegrationMode (worker-based),
  // because the conversion loop there is synchronous and would block this loop.
  if (plan.global.integration && !stdinIsInput && plan.global.serve === false) {
    // no-op: kept as a documentation anchor for the CLI path
  }

  return () => { for (const off of offs) { try { off(); } catch { /* ignore */ } } };
}

function describePlan(plan, registry) {
  const inputs = plan.inputs.map((i) => {
    const fmt = i.format ?? formatByExtension(i.path);
    const parser = fmt ? registry.resolveParser(fmt) : null;
    return {
      path: i.path,
      format: canonicalFormat(fmt) ?? fmt ?? null,
      format_source: i.format ? 'explicit' : fmt ? 'extension' : 'sniff-at-runtime',
      parser: parser ? ConverterRegistry.statusOf(parser) : 'unsupported',
      parser_reason: parser ? ConverterRegistry.reasonOf(parser) : 'format unknown until runtime sniff',
    };
  });

  const outFmt = plan.output?.format ?? formatByExtension(plan.output?.path ?? '');
  const renderer = outFmt ? registry.resolveRenderer(outFmt) : null;

  const lossyFields = new Set();
  for (const i of inputs) {
    // Infer the format exactly as the engine will, so --dry-run reports the
    // true expected lossy fields for extension-inferred inputs too.
    const fmt = i.format ?? formatByExtension(i.path);
    const d = fmt ? registry.formatDetails(fmt) : null;
    if (d) for (const f of d.lossy) lossyFields.add(f);
  }
  if (outFmt) {
    const d = registry.formatDetails(outFmt);
    if (d) for (const f of d.lossy) lossyFields.add(f);
  }

  const command = ['docmux'];
  for (const i of plan.inputs) { if (i.format) command.push('-f', i.format); command.push('-i', i.path); }
  if (plan.output) { if (plan.output.format) command.push('-f', plan.output.format); command.push(plan.output.path); }

  return {
    dry_run: true,
    inputs,
    output: plan.output ? {
      path: plan.output.path,
      format: canonicalFormat(outFmt) ?? outFmt ?? null,
      format_source: plan.output.format ? 'explicit' : outFmt ? 'extension' : 'none',
      renderer: renderer ? ConverterRegistry.statusOf(renderer) : 'unsupported',
      renderer_reason: renderer ? ConverterRegistry.reasonOf(renderer) : 'no output format',
    } : null,
    expected_lossy_fields: [...lossyFields].sort(),
    strict_lossy: plan.global.strictLossy,
    command,
  };
}

// ---------------------------------------------------------------------------
// sinks / reporting
// ---------------------------------------------------------------------------

function openSink(url) {
  if (url === 'stdout' || url === 'pipe:1') {
    return { write: (s) => process.stdout.write(s), close: () => {} };
  }
  if (url === 'stderr' || url === 'pipe:2') {
    return { write: (s) => process.stderr.write(s), close: () => {} };
  }
  const m = /^pipe:(\d+)$/.exec(url);
  if (m) {
    const fd = Number(m[1]);
    return { write: (s) => writeFd(fd, Buffer.from(s)), close: () => {} };
  }
  const fd = fs.openSync(url, 'w');
  return { write: (s) => writeFd(fd, Buffer.from(s)), close: () => { try { fs.closeSync(fd); } catch { /* ignore */ } } };
}

function writeFd(fd, buf) {
  let off = 0;
  try {
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
  } catch (err) {
    if (err && (err.code === 'EBADF' || err.code === 'EINVAL')) {
      throw new DocError('usage_error', `pipe:${fd} is not an open file descriptor (channel conflict)`);
    }
    throw new DocError('permission_error', `cannot write pipe:${fd}: ${err.code ?? err.message}`, { cause: err });
  }
}

function formatWarningHuman(w) {
  const fields = w.fields?.length ? ` fields=${w.fields.join(',')}` : '';
  const msg = w.message ? ` — ${w.message}` : '';
  return `[warning] ${w.code}:${fields}${msg}`;
}

function fail(err, { errorJson = false, reporter = null } = {}) {
  const de = isDocError(err) ? err : new DocError('generic', err?.message ?? String(err), { cause: err });
  if (reporter) reporter.failed(de);
  if (!errorJson) process.stderr.write(de.toHuman() + '\n');
  process.stderr.write(JSON.stringify(de.toJSON()) + '\n');
  return de.exitCode;
}
