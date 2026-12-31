import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { runUnitTests } from './unit/contracts.mjs';

/**
 * Full verification entry point:
 *   1. contract-level unit tests (in process)
 *   2. the six end-to-end cases (subprocess: test/e2e/run-all.mjs)
 *   3. the local IPC service test (subprocess: test/e2e/serve.mjs)
 */

const ROOT = path.resolve(import.meta.dirname, '..');

function runNode(script) {
  const res = spawnSync(process.execPath, [script], { cwd: ROOT, stdio: 'inherit', env: { ...process.env } });
  return res.status ?? 1;
}

let failed = 0;

process.stdout.write('== unit: contracts ==\n');
const unit = runUnitTests();
for (const r of unit) {
  process.stdout.write(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : ` — ${r.detail}`}\n`);
  if (!r.ok) failed += 1;
}

process.stdout.write('\n== e2e: 6 cases ==\n');
if (runNode('test/e2e/run-all.mjs') !== 0) failed += 1;

process.stdout.write('\n== documents: content and output integrity ==\n');
if (runNode('test/e2e/documents.mjs') !== 0) failed += 1;

process.stdout.write('\n== cli: contract checks ==\n');
if (runNode('test/e2e/cli-checks.mjs') !== 0) failed += 1;

process.stdout.write('\n== e2e: serve (IPC) ==\n');
if (runNode('test/e2e/serve.mjs') !== 0) failed += 1;

process.stdout.write(`\n${failed === 0 ? 'ALL CHECKS PASSED' : `${failed} check group(s) failed`}\n`);
process.exitCode = failed === 0 ? 0 : 1;
