import { spawn } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Integration test for `--serve` (local IPC):
 *   - token file handshake
 *   - capabilities query
 *   - submit / query / cancel
 *   - graceful shutdown when the host closes stdin
 */

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const BIN = path.join(ROOT, 'bin', 'docmux.mjs');
const BUILD = path.join(ROOT, 'build');

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

export async function runServeTest() {
  fs.mkdirSync(BUILD, { recursive: true });
  const tokenFile = path.join(BUILD, 'serve-token.txt');
  try { fs.unlinkSync(tokenFile); } catch { /* none */ }

  const child = spawn(process.execPath, [
    BIN, '--serve', '--socket', 'tcp:127.0.0.1:0', '--token-file', tokenFile,
  ], {
    cwd: ROOT,
    env: { ...process.env, DOCMUX_TEST_BACKEND: '1', DOCMUX_STUB_DURATION_MS: '3000' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const stderrLines = [];
  let stderrBuf = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk;
    let idx;
    while ((idx = stderrBuf.indexOf('\n')) >= 0) {
      const line = stderrBuf.slice(0, idx).trim();
      stderrBuf = stderrBuf.slice(idx + 1);
      if (line) stderrLines.push(line);
    }
  });

  let address;
  try {
    address = await waitForListening(stderrLines, 15000);
  } catch (err) {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
    throw err;
  }
  try {
    return await runAgainstServer({ address, tokenFile, child });
  } finally {
    // Never leave a server process behind when an assertion fails.
    if (child.exitCode == null) {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
  }
}

async function runAgainstServer({ address, tokenFile, child }) {
  const m = /^tcp:(.+):(\d+)$/.exec(address);
  assert(m, `unexpected listen address ${address}`);

  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  assert(token.length === 48, `token length ${token.length} != 48`);

  const socket = net.connect({ host: m[1], port: Number(m[2]) });
  socket.setEncoding('utf8');
  // The server shuts down at the end of this test; a late RST must not turn
  // into an unhandled 'error' event on the client socket.
  socket.on('error', () => { /* expected during teardown */ });
  const incoming = [];
  let sockBuf = '';
  socket.on('data', (chunk) => {
    sockBuf += chunk;
    let idx;
    while ((idx = sockBuf.indexOf('\n')) >= 0) {
      const line = sockBuf.slice(0, idx).trim();
      sockBuf = sockBuf.slice(idx + 1);
      if (!line) continue;
      try { incoming.push(JSON.parse(line)); } catch { /* ignore non-JSON */ }
    }
  });

  const send = (obj) => socket.write(JSON.stringify(obj) + '\n');

  // 1. authentication is mandatory
  send({ cmd: 'auth', token });
  const authOk = await waitFor(incoming, (e) => e.event === 'auth_ok', 5000, 'auth_ok');
  assert(authOk.event === 'auth_ok', 'expected auth_ok');

  // 2. capabilities are queryable over IPC
  send({ cmd: 'capabilities' });
  const caps = await waitFor(incoming, (e) => e.event === 'capabilities', 5000, 'capabilities');
  assert(Array.isArray(caps.formats) && caps.formats.length >= 12, 'capabilities.formats missing');

  // 3. submit a quick native job
  const out1 = path.join(BUILD, 'serve-out.html');
  try { fs.unlinkSync(out1); } catch { /* none */ }
  send({
    cmd: 'submit',
    job: { job_id: 'job_quick', inputs: [{ path: 'test/fixtures/sample.md' }], output: { path: out1, format: 'html' } },
  });
  await waitFor(incoming, (e) => e.job_id === 'job_quick' && e.event === 'job_completed', 10000, 'job_completed(job_quick)');
  assert(fs.existsSync(out1) && fs.statSync(out1).size > 0, 'quick job produced no output');

  send({ cmd: 'query', job_id: 'job_quick' });
  const status = await waitFor(incoming, (e) => e.event === 'job_status' && e.job_id === 'job_quick', 5000, 'job_status');
  assert(status.status === 'completed', `job status ${status.status}`);

  // 4. submit a slow delegated job and cancel it from the host
  const out2 = path.join(BUILD, 'serve-cancel.pdf');
  send({
    cmd: 'submit',
    job: {
      job_id: 'job_slow',
      inputs: [{ path: 'test/fixtures/sample.docx' }],
      output: { path: out2, format: 'pdf' },
      options: { estimate_duration_ms: 4000 },
    },
  });
  await waitFor(incoming, (e) => e.job_id === 'job_slow' && e.event === 'progress' && e.percent >= 20, 10000, 'progress>=20');
  const cancelAt = Date.now();
  send({ cmd: 'cancel', job_id: 'job_slow' });
  const cancelled = await waitFor(incoming, (e) => e.job_id === 'job_slow' && e.event === 'job_cancelled', 2000, 'job_cancelled');
  const cancelMs = Date.now() - cancelAt;
  assert(cancelled.event === 'job_cancelled', 'expected job_cancelled');
  assert(cancelMs <= 500, `cancel took ${cancelMs}ms (>500ms)`);

  // 5. closing stdin shuts the server down
  socket.end();
  child.stdin.end();
  const exitCode = await waitForExit(child, 8000);
  assert(exitCode === 0, `serve exited with ${exitCode}`);

  return { address, cancelMs, formats: caps.formats.length };
}

function waitForListening(lines, timeoutMs) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const timer = setInterval(() => {
      for (const line of lines) {
        if (!line.startsWith('{')) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.event === 'listening') { clearInterval(timer); resolve(ev.address); return; }
        } catch { /* ignore */ }
      }
      if (Date.now() - t0 > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`server did not announce listening within ${timeoutMs}ms`));
      }
    }, 20);
  });
}

function waitFor(list, predicate, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const timer = setInterval(() => {
      const found = list.find(predicate);
      if (found) { clearInterval(timer); resolve(found); return; }
      if (Date.now() - t0 > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`timed out waiting for ${label} after ${timeoutMs}ms; got ${JSON.stringify(list.slice(-5))}`));
      }
    }, 10);
  });
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`process did not exit within ${timeoutMs}ms`)), timeoutMs);
    child.once('exit', (code) => { clearTimeout(timer); resolve(code ?? 0); });
  });
}

// Direct execution: `node test/e2e/serve.mjs`
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  runServeTest().then(
    (r) => { process.stdout.write(`serve ok ${JSON.stringify(r)}\n`); },
    (e) => { process.stderr.write(`serve FAIL ${e.message}\n`); process.exitCode = 1; },
  );
}
