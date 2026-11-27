import assert from 'node:assert/strict';
import { ExitCode, DocError, ERROR_KIND_EXIT } from '../../src/error.mjs';
import { makeDocIR, paragraph, heading, inlineText, inlineStrong, validateIR, IR_VERSION } from '../../src/ir/model.mjs';
import { serializeIR, deserializeIR } from '../../src/ir/serde.mjs';
import { makeResource, insertResource } from '../../src/ir/resource.mjs';
import { ProgressCore } from '../../src/progress/core.mjs';
import { formatCliProgress } from '../../src/progress/cli.mjs';
import { progressEvent } from '../../src/progress/jsonl.mjs';
import { sniffFormat } from '../../src/sniff.mjs';
import { canonicalFormat } from '../../src/registry.mjs';

/**
 * Contract-level unit tests. These assert the load-bearing invariants that the
 * E2E suite cannot see directly (exit codes, IR canonicalisation, the single
 * progress kernel's dual output forms).
 */

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (err) {
    results.push({ name, ok: false, detail: err.message });
  }
}

export function runUnitTests() {
  results.length = 0;

  test('exit codes are the stable 0..9 contract', () => {
    assert.deepEqual({ ...ExitCode }, {
      SUCCESS: 0, GENERIC: 1, USAGE: 2, UNSUPPORTED_FORMAT: 3, PARSE_ERROR: 4,
      RENDER_ERROR: 5, RESOURCE_MISSING: 6, PERMISSION_ERROR: 7,
      LOSSY_STRICT_VIOLATION: 8, CANCELLED: 9,
    });
    assert.equal(ERROR_KIND_EXIT.parse_error, 4);
    assert.equal(ERROR_KIND_EXIT.lossy_strict_violation, 8);
    assert.equal(ERROR_KIND_EXIT.cancelled, 9);
  });

  test('DocError carries code/exit and a machine-readable JSON shape', () => {
    const err = new DocError('parse_error', 'bad input', { input: 'a.wpd', location: { page: 3, line: 12 } });
    assert.equal(err.exitCode, 4);
    const json = err.toJSON();
    assert.deepEqual(json, {
      level: 'error', code: 'parse_error', message: 'bad input',
      input: 'a.wpd', location: { page: 3, line: 12 },
    });
  });

  test('IR canonical serialisation is byte-stable across round-trips', () => {
    const ir = makeDocIR({
      meta: { title: 'T', authors: ['A'], language: 'zh-CN' },
      root: [heading(1, [inlineText('Hello')]), paragraph([inlineStrong([inlineText('bold')])])],
      source_format: 'markdown',
      lossy: [{ code: 'lossy_conversion', fields: ['x'], detail: null }],
    });
    const a = serializeIR(ir);
    const b = serializeIR(deserializeIR(a));
    assert.equal(a, b);
    assert.ok(!a.includes('\n'), 'canonical JSON must not contain insignificant whitespace');
    assert.equal(JSON.parse(a).version, IR_VERSION);
  });

  test('inline images are valid IR and survive the wire round-trip', () => {
    const res = makeResource({ data: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mediaType: 'image/png', filename: 'p.png' });
    const ir = makeDocIR({
      root: [paragraph([inlineText('before '), { type: 'image', resource_id: res.id, alt: 'p' }, inlineText(' after')])],
      resources: [res],
      source_format: 'markdown',
    });
    assert.equal(validateIR(ir), true);
    const back = deserializeIR(serializeIR(ir));
    assert.equal(back.root[0].inlines[1].type, 'image');
    assert.equal(back.resources[0].id, res.id);
  });

  test('deserializeIR rejects a foreign version as parse_error', () => {
    assert.throws(
      () => deserializeIR(JSON.stringify({ version: 999, meta: {}, resources: [], root: [] })),
      (e) => e instanceof DocError && e.kind === 'parse_error',
    );
  });

  test('resources are deduplicated by content hash, not filename', () => {
    const table = [];
    const a = makeResource({ data: Buffer.from('same-bytes'), mediaType: 'image/png', filename: 'a.png' });
    const b = makeResource({ data: Buffer.from('same-bytes'), mediaType: 'image/png', filename: 'b.png' });
    insertResource(table, a);
    insertResource(table, b);
    assert.equal(table.length, 1);
    assert.equal(a.hash, b.hash);
  });

  test('ProgressCore percent is monotonic and ends at 100', () => {
    const core = new ProgressCore({ planned: ['parse', 'render', 'finalize'] });
    const seen = [];
    core.beginStage('parse', { total: 10, unit: 'node' });
    for (let i = 0; i <= 10; i++) { core.setDone('parse', i); seen.push(core.snapshot().percent); }
    core.endStage('parse');
    core.beginStage('render', { total: 4, unit: 'node' });
    for (let i = 0; i <= 4; i++) { core.setDone('render', i); seen.push(core.snapshot().percent); }
    core.endStage('render');
    core.beginStage('finalize', { total: 1, unit: 'item' });
    core.setDone('finalize', 1);
    core.endStage('finalize');
    seen.push(core.snapshot().percent);
    const nums = seen.filter((p) => p != null);
    for (let i = 1; i < nums.length; i++) assert.ok(nums[i] >= nums[i - 1], `percent went backwards at ${i}`);
    assert.equal(nums[nums.length - 1], 100);
  });

  test('estimated flips true -> false once totals become known', () => {
    const core = new ProgressCore({ planned: ['parse', 'render', 'finalize'] });
    core.beginStage('parse', { total: null });
    let snap = core.snapshot();
    assert.equal(snap.estimated, true);
    assert.equal(snap.percent, null, 'CLI-facing percent is N/A while estimating');
    core.beginStage('render', { total: 10 });
    core.endStage('parse');
    snap = core.snapshot();
    assert.equal(snap.estimated, false);
    assert.equal(typeof snap.percent, 'number');
  });

  test('CLI keeps N/A while the integration form must emit an integer', () => {
    const core = new ProgressCore({ planned: ['parse', 'render', 'finalize'] });
    core.beginStage('parse', { total: null });
    core.setDone('parse', 5);
    const snap = core.snapshot();
    const cli = formatCliProgress(snap, { input: 'pipe:0' });
    assert.match(cli, /percent=N\/A/);
    const ev = progressEvent('job_1', snap);
    assert.equal(typeof ev.percent, 'number');
    assert.ok(ev.percent >= 0 && ev.percent <= 100);
    assert.equal(ev.estimated, true);
  });

  test('sniffing recognises magic bytes and text heuristics', () => {
    assert.equal(sniffFormat(Buffer.from('%PDF-1.7\n')), 'pdf');
    assert.equal(sniffFormat(Buffer.from('{\\rtf1\\ansi')), 'rtf');
    assert.equal(sniffFormat(Buffer.from('# Title\n\ntext\n')), 'markdown');
    assert.equal(sniffFormat(Buffer.from('<!DOCTYPE html><html></html>')), 'html');
    assert.equal(sniffFormat(Buffer.from('{"a":1}')), 'json');
    assert.equal(sniffFormat(Buffer.from('\\documentclass{article}')), 'latex');
  });

  test('format aliases resolve to canonical names', () => {
    assert.equal(canonicalFormat('md'), 'markdown');
    assert.equal(canonicalFormat('tex'), 'latex');
    assert.equal(canonicalFormat('txt'), 'text');
    assert.equal(canonicalFormat('nope'), null);
  });

  test('validateIR rejects an out-of-range heading level', () => {
    const ir = makeDocIR({ root: [{ type: 'heading', level: 9, inlines: [] }] });
    assert.throws(() => validateIR(ir), /level/);
  });

  return results;
}
