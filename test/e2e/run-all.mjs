#!/usr/bin/env node
/**
 * End-to-end verification for docmux â€?the six required scenarios.
 *
 *  1. native path (md -> html) with `-progress pipe:2`, both parse and render
 *  2. delegated path (docx -> pdf) with stage=delegate heartbeats
 *  3. lossy path (odt -> md): warning + exit 0, --strict-lossy -> exit 8
 *  4. pipe + IR round-trip (md -> ir -> html) equals the direct conversion
 *  5. host integration (--integration jsonl): events, monotonic percent,
 *     close stdin at >=50% -> job_cancelled within 500ms, exit 9
 *  6. estimated percent path (docx -> pdf delegate): estimated:true grows
 *     monotonically and ends with job_completed
 *
 * Run: node test/e2e/run-all.mjs
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const BIN = path.join(ROOT, 'bin', 'docmux.mjs');
const FIX = path.join(ROOT, 'test', 'fixtures');
const OUT = path.join(ROOT, 'build', 'e2e');

const results = [];
function record(name, ok, details = '') {
  results.push({ name, ok, details });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${name}${details ? ` â€?${details}` : ''}\n`);
}

function node(args, opts = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    timeout: 120000,
    ...opts,
  });
}

/** Split CLI progress stderr into key=value records. */
function parseProgress(text) {
  const records = [];
  let cur = null;
  for (const line of text.split('\n')) {
    const m = /^([a-z_]+)=(.*)$/.exec(line.trim());
    if (!m) continue;
    if (m[1] === 'progress') {
      if (cur) records.push(cur);
      cur = { progress: m[2] };
    } else if (cur) {
      cur[m[1]] = m[2];
    }
  }
  if (cur) records.push(cur);
  return records;
}

function monotonicNonDecreasing(values) {
  for (let i = 1; i < values.length; i++) if (values[i] < values[i - 1]) return false;
  return true;
}

// ---------------------------------------------------------------------------

function case1NativeProgress() {
  const out = path.join(OUT, 'c1.html');
  const r = node(['-progress', 'pipe:2', '-i', path.join(FIX, 'sample.md'), '-f', 'html', out]);
  const recs = parseProgress(r.stderr);
  const stages = new Set(recs.map((x) => x.stage));
  const percents = recs.map((x) => x.percent).filter((p) => p !== 'N/A' && p != null).map(Number);
  const ok =
    r.status === 0 &&
    stages.has('parse') &&
    stages.has('render') &&
    recs.some((x) => x.progress === 'end') &&
    monotonicNonDecreasing(percents);
  record('1. native mdâ†’html progress (parse+render)', ok, `exit=${r.status} stages=${[...stages].join(',')} events=${recs.length}`);
}

function case2DelegateHeartbeat() {
  const out = path.join(OUT, 'c2.pdf');
  const r = node(
    ['-progress', 'pipe:2', '-i', path.join(FIX, 'sample.docx'), '-f', 'pdf', out],
    { env: { ...process.env, DOCMUX_TEST_BACKEND: '1', DOCMUX_STUB_DURATION_MS: '1500' } },
  );
  const recs = parseProgress(r.stderr);
  const delegate = recs.filter((x) => x.stage === 'delegate');
  const estimated = delegate.filter((x) => x.estimated === 'true');
  const bytes = fs.existsSync(out) ? fs.readFileSync(out).subarray(0, 5).toString('latin1') : '';
  // 1500ms at the <=500ms heartbeat contract implies at least 3 delegate events.
  const ok = r.status === 0 && delegate.length >= 3 && estimated.length >= 1 && bytes === '%PDF-';
  record(
    '2. delegated docxâ†’pdf (stage=delegate heartbeat)',
    ok,
    `exit=${r.status} delegate_events=${delegate.length} estimated=${estimated.length} pdf=${bytes}`,
  );
}

function case3LossyAndStrict() {
  const out = path.join(OUT, 'c3.md');
  const normal = node(['-i', path.join(FIX, 'sample.odt'), '-f', 'md', out]);
  const strict = node(['--strict-lossy', '-i', path.join(FIX, 'sample.odt'), '-f', 'md', path.join(OUT, 'c3-strict.md')]);
  const hasWarning =
    normal.stderr.includes('"code":"lossy_conversion"') || normal.stderr.includes('"code": "lossy_conversion"');
  const hasColumns = /"fields":\s*\[[^\]]*"columns"/.test(normal.stderr);
  const ok = normal.status === 0 && hasWarning && hasColumns && strict.status === 8;
  record(
    '3. lossy odtâ†’md (warning + exit 0) and --strict-lossy (exit 8)',
    ok,
    `normal=${normal.status} warning=${hasWarning} columns=${hasColumns} strict=${strict.status}`,
  );
}

function case4PipeRoundTrip() {
  const md = fs.readFileSync(path.join(FIX, 'sample.md'));
  const ir = node(['-f', 'md', '-i', 'pipe:0', '-f', 'ir', 'pipe:1'], { input: md });
  const viaIr = node(['-f', 'ir', '-i', 'pipe:0', '-f', 'html', path.join(OUT, 'c4-ir.html')], {
    input: ir.stdout,
  });
  const direct = node(['-i', path.join(FIX, 'sample.md'), '-f', 'html', path.join(OUT, 'c4-direct.html')]);
  const a = fs.existsSync(path.join(OUT, 'c4-ir.html')) ? fs.readFileSync(path.join(OUT, 'c4-ir.html')) : Buffer.alloc(0);
  const b = fs.existsSync(path.join(OUT, 'c4-direct.html')) ? fs.readFileSync(path.join(OUT, 'c4-direct.html')) : Buffer.alloc(0);
  const identical = a.length > 0 && a.equals(b);
  let irOk = false;
  try {
    const parsed = JSON.parse(ir.stdout);
    irOk = parsed.version === 1 && Array.isArray(parsed.root) && Array.isArray(parsed.resources);
  } catch {
    irOk = false;
  }
  const ok = ir.status === 0 && viaIr.status === 0 && direct.status === 0 && irOk && identical;
  record(
    '4. pipe + IR round-trip (mdâ†’irâ†’html â‰?mdâ†’html)',
    ok,
    `ir_bytes=${ir.stdout?.length ?? 0} identical=${identical} sizes=${a.length}/${b.length}`,
  );
}

async function case5IntegrationCancel() {
  // A large markdown keeps parse+render busy long enough to observe both
  // stages and to cancel mid-render.
  const big = path.join(OUT, 'big.md');
  ensureBigMarkdown(big, 80000);
  const out = path.join(OUT, 'c5.html');

  const child = spawn(
    process.execPath,
    [BIN, '--integration', 'jsonl', '-i', big, '-f', 'html', out],
    { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  const events = [];
  let closedAt = 0;
  let cancelAt = 0;
  let stderr = '';

  const rl = readline.createInterface({ input: child.stdout });
  const done = new Promise((resolve) => {
    rl.on('line', (line) => {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      events.push(ev);
      if (ev.event === 'job_cancelled' && !cancelAt) cancelAt = Date.now();
      if (
        ev.event === 'progress' &&
        !closedAt &&
        ev.stage === 'render' &&
        ev.percent >= 60
      ) {
        closedAt = Date.now();
        child.stdin.end(); // host closes stdin => cancel
      }
    });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code) => resolve(code));
  });

  const code = await done;
  const progress = events.filter((e) => e.event === 'progress');
  const percents = progress.map((e) => e.percent);
  const stages = new Set(progress.map((e) => e.stage));
  const started = events[0]?.event === 'job_started';
  const cancelled = events.some((e) => e.event === 'job_cancelled');
  const latency = cancelAt && closedAt ? cancelAt - closedAt : Number.POSITIVE_INFINITY;
  const ok =
    started &&
    stages.has('parse') &&
    stages.has('render') &&
    monotonicNonDecreasing(percents) &&
    cancelled &&
    latency <= 500 &&
    code === 9;
  record(
    '5. host integration: JSONL events + cancel â‰?00ms (exit 9)',
    ok,
    `exit=${code} started=${started} stages=${[...stages].join(',')} events=${events.length} cancel_ms=${Number.isFinite(latency) ? latency : 'n/a'}`,
  );
  if (!ok) process.stdout.write(`      stderr: ${stderr.slice(0, 400)}\n`);
}

async function case6EstimatedPercent() {
  const out = path.join(OUT, 'c6.pdf');
  const child = spawn(
    process.execPath,
    [
      BIN, '--integration', 'jsonl',
      '--estimate-duration-ms', '2500',
      '-i', path.join(FIX, 'sample.docx'), '-f', 'pdf', out,
    ],
    {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, DOCMUX_TEST_BACKEND: '1', DOCMUX_STUB_DURATION_MS: '2500' },
    },
  );
  const events = [];
  const rl = readline.createInterface({ input: child.stdout });
  const code = await new Promise((resolve) => {
    rl.on('line', (line) => {
      try {
        events.push(JSON.parse(line));
      } catch { /* ignore malformed */ }
    });
    child.stderr.on('data', () => {});
    child.on('close', (c) => resolve(c));
  });

  const est = events.filter((e) => e.event === 'progress' && e.estimated === true);
  const estPercents = est.map((e) => e.percent);
  const grew = estPercents.length > 0 && estPercents[estPercents.length - 1] > estPercents[0];
  const completed = events.some((e) => e.event === 'job_completed');
  const ok =
    code === 0 &&
    est.length >= 3 &&
    monotonicNonDecreasing(estPercents) &&
    grew &&
    completed;
  record(
    '6. delegated docxâ†’pdf estimated percent (monotonic growth, job_completed)',
    ok,
    `exit=${code} estimated_events=${est.length} range=${estPercents[0]}..${estPercents[estPercents.length - 1]}`,
  );
}

function ensureBigMarkdown(file, sections) {
  if (fs.existsSync(file) && fs.statSync(file).size > 1_000_000) return;
  const fd = fs.openSync(file, 'w');
  try {
    fs.writeSync(fd, '# Big\n\n');
    for (let i = 0; i < sections; i++) {
      fs.writeSync(fd, `## Section ${i}\n\nParagraph ${i} with **bold** and *em* and \`code\`.\n\n`);
    }
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------------------

async function main() {
  fs.mkdirSync(OUT, { recursive: true });

  case1NativeProgress();
  case2DelegateHeartbeat();
  case3LossyAndStrict();
  case4PipeRoundTrip();
  await case5IntegrationCancel();
  await case6EstimatedPercent();

  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`\n${results.length - failed.length}/${results.length} e2e cases passed\n`);
  if (failed.length) {
    process.stdout.write(`failed: ${failed.map((f) => f.name).join(' | ')}\n`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  process.stderr.write(`e2e harness error: ${err?.stack ?? err}\n`);
  process.exitCode = 1;
});
