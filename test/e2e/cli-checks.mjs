import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ensureFixtures } from '../fixtures/make-fixtures.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const BIN = path.join(ROOT, 'bin', 'docmux.mjs');
ensureFixtures();

function run(args, input) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT, input, encoding: 'utf8', timeout: 30000,
  });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

const checks = [];
function check(name, cond, detail) { checks.push({ name, ok: !!cond, detail }); }

// dry-run: plan on stdout, no progress on stderr
let r = run(['--dry-run', '-i', 'test/fixtures/sample.md', '-f', 'html', 'build/dry.html']);
check('dry-run exit 0', r.code === 0, `code=${r.code} ${r.err}`);
check('dry-run prints plan', r.out.includes('"dry_run": true') && r.out.includes('"parser": "native"'), r.out.slice(0, 120));
check('dry-run prints no progress', !/parse \d+%/.test(r.err), r.err);
check('dry-run expected lossy fields present', r.out.includes('expected_lossy_fields'), '');
check('dry-run does not write output', !fs.existsSync(path.join(ROOT, 'build/dry.html')), '');

// -o together with positional -> usage error 2
r = run(['-i', 'test/fixtures/sample.md', '-o', 'build/a.html', 'build/b.html']);
check('-o + positional => 2', r.code === 2, `code=${r.code} ${r.err}`);

// unknown format -> unsupported_format 3
r = run(['-i', 'test/fixtures/sample.md', '-f', 'pdf', 'build/x.pdf']);
check('unavailable renderer => 3', r.code === 3, `code=${r.code} ${r.err}`);
check('unsupported error is JSON', r.err.includes('"code":"unsupported_format"'), r.err);

// missing input -> resource_missing 6
r = run(['-i', 'nope.docx', '-f', 'html', 'build/y.html']);
check('missing input => 6', r.code === 6, `code=${r.code} ${r.err}`);

// unknown option -> usage 2
r = run(['--bogus', '-i', 'test/fixtures/sample.md', 'build/z.html']);
check('unknown option => 2', r.code === 2, `code=${r.code} ${r.err}`);

// --error-json: only JSON lines on stderr (no human [error]/[warning], no human progress)
r = run(['--error-json', '-i', 'nope.docx', '-f', 'html', 'build/y.html']);
check('--error-json is machine-only', !r.err.includes('[error]') && !r.err.includes('[warning]')
  && r.err.trim().split('\n').every((l) => l.trim().startsWith('{')), r.err);

// multi-input merge: two DOCX with different dc:title -> metadata_conflict warning
r = run(['-i', 'test/fixtures/sample.docx', '-i', 'test/fixtures/sample-variant.docx', '-f', 'html', 'build/merged.html']);
const mergedHtml = fs.existsSync(path.join(ROOT, 'build/merged.html'))
  ? fs.readFileSync(path.join(ROOT, 'build/merged.html'), 'utf8') : '';
check('multi-input exit 0', r.code === 0, `code=${r.code} ${r.err}`);
check('metadata conflict warned', r.err.includes('metadata_conflict'), r.err.slice(0, 400));
check('metadata takes first input', mergedHtml.includes('<title>docmux DOCX 示例</title>')
  && !mergedHtml.includes('<title>另一个标题</title>'), mergedHtml.slice(0, 120));

// pipe input/output; format sniffed from content (no explicit -f for the input)
r = run(['-i', 'pipe:0', '-f', 'html', 'pipe:1'], fs.readFileSync(path.join(ROOT, 'test/fixtures/sample.md')));
check('pipe in/out + sniff => markdown', r.code === 0 && r.out.includes('<h1>'), `code=${r.code} ${r.err.slice(0, 200)}`);

// explicit -f overrides sniffing
r = run(['-f', 'text', '-i', 'pipe:0', '-f', 'html', 'pipe:1'], Buffer.from('# not a heading\n'));
check('explicit -f overrides sniff', r.code === 0 && !r.out.includes('<h1>') && r.out.includes('# not a heading'), `code=${r.code}`);

// integration + stdout output -> 2 (channel isolation)
r = run(['--integration', 'jsonl', '-i', 'test/fixtures/sample.md', '-f', 'html', 'pipe:1']);
check('integration + stdout => 2', r.code === 2, `code=${r.code} ${r.err}`);

// --events redirects the event stream, freeing stdout for data.
// stdin stays OPEN here: closing stdin is the documented cancellation channel,
// so a host that wants a file-input job to run must keep it open.
const evPath = path.join(ROOT, 'build/events-p3.jsonl');
const evFd = fs.openSync(evPath, 'w');
const { spawn } = await import('node:child_process');
const child = spawn(process.execPath, [BIN, '--integration', 'jsonl', '--events', 'pipe:3',
  '-i', 'test/fixtures/sample.md', '-f', 'html', 'pipe:1'], {
  cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe', evFd],
});
let childOut = '';
child.stdout.on('data', (d) => { childOut += d; });
const childCode = await new Promise((resolve) => child.on('exit', (c) => resolve(c)));
fs.closeSync(evFd);
const evText = fs.readFileSync(evPath, 'utf8');
check('--events pipe:3 + stdout data => 0', childCode === 0 && childOut.includes('<h1>'), `code=${childCode}`);
check('events went to fd 3', evText.includes('"job_started"') && evText.includes('"job_completed"'), evText.slice(0, 200));

for (const c of checks) process.stdout.write(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.ok ? '' : ` — ${c.detail}`}\n`);
process.exitCode = checks.every((c) => c.ok) ? 0 : 1;
