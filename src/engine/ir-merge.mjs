import fs from 'node:fs';
import path from 'node:path';
import { DocError } from '../error.mjs';
import { dedupeLossy, normalizeMeta } from '../ir/model.mjs';
import { insertResource } from '../ir/resource.mjs';
import { canonicalFormat, formatByExtension } from '../registry.mjs';

/**
 * CancellationToken — cooperative cancellation. Every long loop calls
 * `throwIfCancelled()`; the engine never leaves a half-written output behind.
 */
export class CancellationToken {
  constructor() {
    this._cancelled = false;
    this.reason = null;
    this.listeners = new Set();
    this.flag = null;
  }
  /**
   * Attach a SharedArrayBuffer written by the off-thread cancellation watcher
   * (stdin EOF / timeout). `cancelled` polls it, so synchronous conversion
   * loops see cancellation within milliseconds.
   */
  attachFlag(sab) {
    this.flag = new Int32Array(sab);
    return this;
  }
  get cancelled() {
    if (!this._cancelled && this.flag && Atomics.load(this.flag, 0) === 1) {
      this.cancel('host closed stdin or timeout');
    }
    return this._cancelled;
  }
  set cancelled(v) {
    this._cancelled = Boolean(v);
  }
  cancel(reason = 'cancelled') {
    if (this._cancelled) return;
    this._cancelled = true;
    this.reason = reason;
    for (const fn of this.listeners) {
      try { fn(reason); } catch { /* listener failures must not mask cancellation */ }
    }
  }
  onCancel(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  throwIfCancelled() {
    if (this.cancelled) {
      throw new DocError('cancelled', `job cancelled (${this.reason})`, {});
    }
  }
}

export async function readAllStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

export function isPipeSpec(spec) {
  return spec === '-' || /^pipe:\d+$/.test(String(spec));
}

export function parsePipeSpec(spec, { role }) {
  if (spec === '-') return { kind: role === 'input' ? 'stdin' : 'stdout', fd: role === 'input' ? 0 : 1 };
  const m = /^pipe:(\d+)$/.exec(String(spec));
  if (!m) return null;
  const fd = Number(m[1]);
  if (role === 'input') {
    if (fd !== 0) throw new DocError('usage_error', `input pipe must be pipe:0, got pipe:${fd}`, {});
    return { kind: 'stdin', fd };
  }
  if (fd === 1) return { kind: 'stdout', fd };
  if (fd === 2) throw new DocError('usage_error', 'pipe:2 is reserved for progress/errors and cannot carry document output', {});
  return { kind: 'fd', fd };
}

/** Read one input into memory. */
export async function readInput(input) {
  const spec = input.path;
  if (spec === '-' || spec === 'pipe:0') {
    const bytes = await readAllStdin();
    return {
      bytes,
      text: bytes.toString('utf8'),
      display: 'pipe:0',
      baseDir: process.cwd(),
      isPipe: true,
    };
  }
  try {
    const bytes = fs.readFileSync(spec);
    return {
      bytes,
      text: bytes.toString('utf8'),
      display: spec,
      baseDir: path.dirname(path.resolve(spec)),
      isPipe: false,
    };
  } catch (err) {
    if (err.code === 'EACCES' || err.code === 'EPERM') {
      throw new DocError('permission_error', `cannot read ${spec}: ${err.message}`, { input: spec });
    }
    throw new DocError('resource_missing', `cannot read ${spec}: ${err.code ?? err.message}`, { input: spec });
  }
}

export function resolveInputFormat(input, { registry, sniff }) {
  if (input.format) {
    const canonical = canonicalFormat(input.format);
    if (!canonical) throw new DocError('usage_error', `unknown input format "${input.format}"`, { input: input.path });
    return { format: canonical, via: 'explicit' };
  }
  if (input.path !== '-' && input.path !== 'pipe:0') {
    const byExt = formatByExtension(input.path);
    if (byExt) return { format: byExt, via: 'extension' };
  }
  return { format: null, via: 'sniff' };
}

export function resolveOutputFormat(output, { registry }) {
  if (output.format) {
    const canonical = canonicalFormat(output.format);
    if (!canonical) throw new DocError('usage_error', `unknown output format "${output.format}"`, {});
    return { format: canonical, via: 'explicit' };
  }
  if (output.path !== '-' && !isPipeSpec(output.path)) {
    const byExt = formatByExtension(output.path);
    if (byExt) return { format: byExt, via: 'extension' };
  }
  return { format: null, via: 'none' };
}

/** Merge multiple parsed IRs into one, keeping the first input's metadata. */
export function mergeIRs(irs, { inputs }) {
  if (irs.length === 1) return { ir: irs[0], metaConflicts: [], resourcesAdded: 0 };

  const first = irs[0];
  const meta = normalizeMeta(first.meta);
  const metaConflicts = [];
  const fields = ['title', 'language', 'created', 'modified'];
  for (let i = 1; i < irs.length; i++) {
    for (const f of fields) {
      if (irs[i].meta[f] != null && meta[f] != null && irs[i].meta[f] !== meta[f]) {
        metaConflicts.push({ field: f, kept: meta[f], ignored: irs[i].meta[f], input: inputs[i]?.path });
      }
    }
    if (irs[i].meta.authors?.length) {
      for (const a of irs[i].meta.authors) if (!meta.authors.includes(a)) meta.authors.push(a);
    }
  }

  const resources = [];
  let resourcesAdded = 0;
  const lossy = [];
  const root = [];
  for (const ir of irs) {
    for (const r of ir.resources) {
      const before = resources.length;
      insertResource(resources, r);
      if (resources.length > before) resourcesAdded++;
    }
    root.push(...ir.root);
    lossy.push(...ir.lossy);
  }

  return {
    ir: {
      version: first.version,
      meta,
      resources,
      root,
      source_format: irs.map((x) => x.source_format).filter(Boolean).join('+'),
      lossy: dedupeLossy(lossy),
    },
    metaConflicts,
    resourcesAdded,
  };
}
