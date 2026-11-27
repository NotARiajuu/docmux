import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DocError } from '../error.mjs';
import { convertPlan } from '../engine/convert.mjs';
import { CancellationToken } from '../engine/ir-merge.mjs';
import { ProgressCore } from '../progress/core.mjs';
import { plannedStages, stageWeightsFor } from '../engine/plan.mjs';
import { createJsonlProgressEmitter } from './jsonl.mjs';

/**
 * Local IPC service (`--serve`).
 *
 * Endpoint forms:
 *   unix:<path>          POSIX domain socket (mapped to a named pipe on Windows)
 *   tcp:127.0.0.1:PORT   loopback only; PORT 0 lets the OS choose
 *
 * Security: a one-time token is generated at startup and written to
 * --token-file (mode 0600). The first line on every connection must be
 *   {"cmd":"auth","token":"..."}
 * otherwise the connection is closed immediately.
 *
 * Concurrency semantics (also documented in README):
 *   - each job is independent; there is no shared parse cache by default
 *   - jobs are tracked in memory only; the engine never builds its own queue
 *   - the host owns scheduling, retries and backpressure
 */

const JOBS = new Map();

export async function createServeServer({ plan, registry, version }) {
  const spec = plan.global.socket;
  if (!spec) throw new DocError('usage_error', '--serve requires --socket unix:<path> or tcp:127.0.0.1:0', {});

  const token = crypto.randomBytes(24).toString('hex');
  if (plan.global.tokenFile) {
    fs.mkdirSync(path.dirname(path.resolve(plan.global.tokenFile)), { recursive: true });
    fs.writeFileSync(plan.global.tokenFile, token, { mode: 0o600 });
  }

  const { listen, address } = parseSocketSpec(spec);
  const server = net.createServer((socket) => handleConnection(socket, { token, registry, version, plan }));

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listen, address, resolve);
  });

  const actual = server.address();
  const listening = typeof actual === 'string'
    ? actual
    : `tcp:${actual.address}:${actual.port}`;
  process.stderr.write(JSON.stringify({ event: 'listening', v: 1, address: listening, token_file: plan.global.tokenFile ?? null }) + '\n');

  // Serve until the host closes stdin or sends SIGTERM.
  await new Promise((resolve) => {
    const stop = () => { server.close(() => resolve()); };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    if (!process.stdin.isTTY) {
      process.stdin.once('end', stop);
      process.stdin.once('close', stop);
      try { process.stdin.resume(); } catch { /* ignore */ }
    }
  });
}

function parseSocketSpec(spec) {
  if (spec.startsWith('unix:')) {
    const p = spec.slice('unix:'.length);
    if (process.platform === 'win32') {
      // Windows has no unix domain sockets in Node; map to a named pipe.
      const name = p.replace(/[\\/]/g, '-').replace(/[^a-zA-Z0-9_.-]/g, '_');
      return { listen: path.join('\\\\.\\pipe', name), address: null };
    }
    try { fs.unlinkSync(p); } catch { /* socket may not exist */ }
    return { listen: p, address: null };
  }
  const m = /^tcp:(127\.0\.0\.1|localhost|\[::1\]):(\d+)$/.exec(spec);
  if (!m) {
    throw new DocError('usage_error', `unsupported --socket "${spec}": only unix:<path> and tcp:127.0.0.1:PORT are allowed`, {});
  }
  const host = m[1] === 'localhost' ? '127.0.0.1' : m[1].replace(/^\[|\]$/g, '');
  return { listen: { host, port: Number(m[2]) }, address: null };
}

function handleConnection(socket, ctx) {
  let authed = false;
  let buffer = '';
  const conn = {
    socket,
    write: (obj) => { if (!socket.destroyed) socket.write(JSON.stringify(obj) + '\n'); },
    // Raw line sink for JSONL producers (they already stringify their events).
    raw: (s) => { if (!socket.destroyed) socket.write(s.endsWith('\n') ? s : s + '\n'); },
  };

  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        conn.write({ event: 'error', v: 1, code: 'usage_error', message: 'invalid JSON line' });
        continue;
      }
      if (!authed) {
        if (msg.cmd === 'auth' && msg.token === ctx.token) {
          authed = true;
          conn.write({ event: 'auth_ok', v: 1 });
        } else {
          conn.write({ event: 'error', v: 1, code: 'permission_error', message: 'authentication required' });
          socket.destroy();
          return;
        }
        continue;
      }
      handleCommand(msg, conn, ctx);
    }
  });
  socket.on('error', () => { /* connection resets are normal */ });
}

function handleCommand(msg, conn, ctx) {
  switch (msg.cmd) {
    case 'capabilities': {
      conn.write({ event: 'capabilities', v: 1, ...ctx.registry.capabilities() });
      return;
    }
    case 'submit': {
      const job = msg.job ?? {};
      if (!job.job_id) job.job_id = `job_${crypto.randomBytes(4).toString('hex')}`;
      if (JOBS.has(job.job_id)) {
        conn.write({ event: 'error', v: 1, code: 'usage_error', message: `job ${job.job_id} already exists` });
        return;
      }
      runJob(job, conn, ctx);
      return;
    }
    case 'query': {
      const state = JOBS.get(msg.job_id);
      if (!state) {
        conn.write({ event: 'error', v: 1, code: 'usage_error', message: `unknown job ${msg.job_id}` });
        return;
      }
      conn.write({ event: 'job_status', v: 1, job_id: msg.job_id, status: state.status, output: state.output ?? null });
      return;
    }
    case 'cancel': {
      const state = JOBS.get(msg.job_id);
      if (!state) {
        conn.write({ event: 'error', v: 1, code: 'usage_error', message: `unknown job ${msg.job_id}` });
        return;
      }
      state.cancel.cancel('host cancel');
      return;
    }
    default:
      conn.write({ event: 'error', v: 1, code: 'usage_error', message: `unknown cmd "${msg.cmd}"` });
  }
}

async function runJob(job, conn, ctx) {
  const cancel = new CancellationToken();
  const state = { status: 'running', cancel, output: null };
  JOBS.set(job.job_id, state);

  const inputs = (job.inputs ?? []).map((i) => (typeof i === 'string' ? { path: i } : { path: i.path, format: i.format ?? null }));
  const output = job.output ? (typeof job.output === 'string' ? { path: job.output } : { path: job.output.path, format: job.output.format ?? null }) : null;
  const options = job.options ?? {};

  const jobPlan = {
    mode: 'convert',
    inputs,
    output,
    global: {
      ...ctx.plan.global,
      progress: null,
      noProgress: true,
      integration: null,
      events: null,
      dryRun: false,
      strictLossy: Boolean(options.strict_lossy),
      weights: options.progress_weights ?? null,
      estimateDurationMs: options.estimate_duration_ms ?? null,
      timeoutMs: options.timeout_ms ?? null,
    },
  };

  if (options.timeout_ms) {
    const t = setTimeout(() => cancel.cancel('timeout'), options.timeout_ms);
    if (t.unref) t.unref();
  }

  const plannedForJob = plannedStages(jobPlan, ctx.registry);
  const core = new ProgressCore({
    weights: jobPlan.global.weights ?? stageWeightsFor(plannedForJob),
    planned: plannedForJob,
    estimateDurationMs: jobPlan.global.estimateDurationMs ?? 60000,
  });
  const { emitter, reporter } = createJsonlProgressEmitter({
    jobId: job.job_id,
    write: (s) => conn.raw(s.trimEnd()),
    core,
    input: inputs.map((i) => i.path).join(','),
    output: output?.path ?? 'N/A',
  });

  reporter.started();
  emitter.start();

  try {
    const result = await convertPlan({
      plan: jobPlan,
      registry: ctx.registry,
      core,
      cancel,
      hooks: { onWarning: (w) => reporter.warning(w), onParsed: () => {}, onStage: () => emitter.emit(true) },
    });
    emitter.stop(false);
    state.status = 'completed';
    state.output = result.output;
    reporter.completed(result.output, result.lossy);
  } catch (err) {
    emitter.stop(false);
    const de = err instanceof DocError ? err : new DocError('generic', err?.message ?? String(err), { cause: err });
    if (de.kind === 'cancelled') {
      state.status = 'cancelled';
      reporter.cancelled();
    } else {
      state.status = 'failed';
      reporter.failed(de);
    }
  } finally {
    if (state.status !== 'running') {
      // keep the record for `query`; drop after a while to bound memory
      setTimeout(() => JOBS.delete(job.job_id), 60000).unref?.();
    }
  }
}
