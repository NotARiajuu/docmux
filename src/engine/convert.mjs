import fs from 'node:fs';
import path from 'node:path';
import { DocError } from '../error.mjs';
import { dedupeLossy } from '../ir/model.mjs';
import {
  readInput, resolveInputFormat, resolveOutputFormat, mergeIRs, parsePipeSpec,
} from './ir-merge.mjs';
import { sniffFormat } from '../sniff.mjs';
import { ConverterRegistry } from '../registry.mjs';
import { decodeDocumentText } from '../util/encoding.mjs';
import { makeTempDir, removeTempDir } from '../util/tempdir.mjs';

/**
 * The engine is deliberately thin: it routes formats, owns the IR lifecycle,
 * aggregates progress and maps failures to exit codes. It contains no
 * format-specific logic.
 */
export async function convertPlan({ plan, registry, core, cancel, hooks }) {
  const { inputs, output } = plan;
  if (!output) throw new DocError('usage_error', 'no output specified (pass a positional OUTPUT or -o OUTPUT)', {});
  if (inputs.length === 0) throw new DocError('usage_error', 'no input specified (use -i INPUT)', {});

  const outFormatInfo = resolveOutputFormat(output, { registry });
  if (!outFormatInfo.format) {
    throw new DocError('usage_error', 'cannot determine output format: pass -f FMT or use a known extension', {});
  }
  const outFormat = outFormatInfo.format;
  const renderer = registry.resolveRenderer(outFormat);
  const rendererStatus = ConverterRegistry.statusOf(renderer);
  if (rendererStatus === 'unsupported') {
    throw new DocError(
      'unsupported_format',
      `cannot render "${outFormat}": ${ConverterRegistry.reasonOf(renderer)}`,
      {},
    );
  }

  // ------------------------------------------------------------------ parse
  const parsed = [];
  const inputFormats = [];
  const single = inputs.length === 1;

  // Progress must be observable even for sub-millisecond conversions, so every
  // stage transition forces an event instead of waiting for the heartbeat.
  const enterStage = (name, opts) => {
    core.beginStage(name, opts);
    hooks.onStage?.(name);
  };
  const leaveStage = (name, opts) => {
    core.endStage(name, opts);
    hooks.onStage?.(name);
  };

  for (let idx = 0; idx < inputs.length; idx++) {
    const input = inputs[idx];
    cancel.throwIfCancelled();
    const loaded = await readInput(input);

    const { format, via } = resolveInputFormat(input, { registry });
    const fmt = format ?? sniffFormat(loaded.bytes);
    if (!fmt) {
      throw new DocError(
        'unsupported_format',
        `cannot determine input format of "${input.path}" (sniffing failed); pass -f FMT`,
        { input: input.path },
      );
    }

    const parser = registry.resolveParser(fmt);
    const status = ConverterRegistry.statusOf(parser);
    if (status === 'unsupported') {
      throw new DocError(
        'unsupported_format',
        `cannot parse "${fmt}" input "${input.path}": ${ConverterRegistry.reasonOf(parser)}`,
        { input: input.path },
      );
    }

    inputFormats.push({ format: fmt, via, display: loaded.display });

    if (single) enterStage('parse', { total: null, unit: 'node' });
    else enterStage('parse', { total: inputs.length, unit: 'document' });
    core.currentStage = 'parse';

    const report = (done, total) => {
      if (single) {
        if (total != null) {
          const st = core.states.parse;
          if (st.total == null) core.beginStage('parse', { total, unit: 'node' });
          else st.total = total;
        }
        core.setDone('parse', done);
      } else {
        const frac = total > 0 ? Math.min(1, done / total) : 0;
        core.setDone('parse', idx + frac);
      }
      hooks.onProgress?.();
    };

    // Binary parsers (ZIP/Office/EPUB) never need a second copy as a string.
    let decoded;
    const ctx = {
      bytes: loaded.bytes,
      input: loaded.display,
      baseDir: loaded.baseDir,
      format: fmt,
      options: { ...(input.options ?? {}), global: plan.global },
      report,
      check: () => cancel.throwIfCancelled(),
      cancel,
      delegate: {
        begin: () => core.beginStage('delegate', { total: null, unit: 'node' }),
        heartbeat: () => {},
        end: () => core.endStage('delegate'),
      },
    };

    // Do not evaluate text when a delegated parser spreads ctx into a new one.
    Object.defineProperty(ctx, 'text', {
      get() { return decoded ??= decodeDocumentText(loaded.bytes, fmt); },
    });
    let ir;
    try {
      ir = await parser.parse(ctx);
    } catch (err) {
      // Cancellation takes precedence over any backend/parser failure: killing
      // an external child makes it exit non-zero, which must not be reported
      // as parse_error (requirement §7: cancel == job_cancelled / exit 9).
      cancel.throwIfCancelled();
      if (err instanceof DocError) throw err;
      const message = err && err.message ? err.message : String(err);
      throw new DocError('parse_error', message, { input: input.path, cause: err });
    }
    if (!ir || !Array.isArray(ir.root)) {
      throw new DocError('parse_error', `parser for "${fmt}" returned an invalid DocumentIR`, { input: input.path });
    }
    parsed.push(ir);
    hooks.onParsed?.({ input, format: fmt, ir, via });
  }
  leaveStage('parse');
  core.setDone('parse', single ? (core.states.parse.total ?? core.states.parse.done) : inputs.length);
  cancel.throwIfCancelled();

  // ------------------------------------------------------------------ merge
  const merged = mergeIRs(parsed, { inputs });
  const ir = merged.ir;

  for (const c of merged.metaConflicts) {
    hooks.onWarning?.({
      level: 'warning',
      code: 'metadata_conflict',
      fields: [c.field],
      message: `input ${c.input}: ${c.field} "${c.ignored}" ignored in favour of "${c.kept}" (first input wins)`,
    });
  }

  // lossy warnings are aggregated per code
  const lossyRecords = dedupeLossy(ir.lossy);
  for (const r of lossyRecords) {
    hooks.onWarning?.({
      level: 'warning',
      code: 'lossy_conversion',
      fields: r.fields,
      message: r.detail ?? undefined,
    });
  }
  if (plan.global.strictLossy && lossyRecords.length > 0) {
    throw new DocError(
      'lossy_strict_violation',
      `conversion is lossy (${lossyRecords.map((r) => r.fields.join(',')).join('; ')}) and --strict-lossy is set`,
      { fields: lossyRecords.flatMap((r) => r.fields) },
    );
  }

  // ----------------------------------------------------------------- render
  enterStage('render', { total: ir.root.length, unit: 'node' });
  const extraLossy = [];

  const tempDir = makeTempDir('docmux-');
  const renderCtx = {
    ir,
    format: outFormat,
    options: plan.global,
    input: inputs[0]?.path ?? null,
    tempDir,
    report: (done, total) => {
      if (total != null && core.states.render.total == null) core.beginStage('render', { total, unit: 'node' });
      core.setDone('render', done);
      hooks.onProgress?.();
    },
    check: () => cancel.throwIfCancelled(),
    cancel,
    addLossy: (code, fields, detail) => extraLossy.push({ code, fields, detail: detail ?? null }),
    delegate: {
      begin: () => core.beginStage('delegate', { total: null, unit: 'node' }),
      heartbeat: () => { /* emitter timer already emits */ },
      end: () => core.endStage('delegate'),
    },
    targetFile: null,
  };

  let written;
  try {
    let rendered;
    try {
      rendered = await renderer.render(renderCtx);
    } catch (err) {
      cancel.throwIfCancelled();
      if (err instanceof DocError) throw err;
      throw new DocError('render_error', err?.message ?? String(err), { input: inputs[0]?.path ?? null, cause: err });
    }
    cancel.throwIfCancelled();
    leaveStage('render', { done: ir.root.length });

    if (extraLossy.length) {
      for (const r of dedupeLossy(extraLossy)) {
        hooks.onWarning?.({ level: 'warning', code: 'lossy_conversion', fields: r.fields, message: r.detail ?? undefined });
      }
      if (plan.global.strictLossy) {
        throw new DocError('lossy_strict_violation', 'renderer dropped information and --strict-lossy is set', {
          fields: extraLossy.flatMap((r) => r.fields),
        });
      }
    }

    enterStage('finalize', { total: 1, unit: 'item' });
    written = await writeOutput(output, rendered, cancel);
  } finally {
    removeTempDir(tempDir);
  }
  core.setDone('finalize', 1);
  leaveStage('finalize');
  core.finish();

  const allLossy = dedupeLossy([...ir.lossy, ...extraLossy]);
  return {
    output: written,
    lossy: allLossy.length > 0,
    lossyRecords: allLossy,
    inputFormats,
    ir,
  };
}

async function writeOutput(output, rendered, cancel) {
  const spec = parsePipeSpec(output.path, { role: 'output' });
  const target = spec ?? { kind: 'file', path: output.path };

  const source = rendered?.written;
  cancel.throwIfCancelled();
  if (target.kind !== 'file') {
    const data = source ? fs.readFileSync(source) : rendered;
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data ?? '', 'utf8');
    if (target.kind === 'stdout') await writeStream(process.stdout, buf);
    else writeFd(target.fd, buf);
    return `pipe:${target.fd}`;
  }
  // Stage beside the destination so rename never crosses a filesystem.
  // A failed write or cancellation leaves an existing destination intact.
  let staging;
  try {
    const parent = path.dirname(path.resolve(target.path));
    fs.mkdirSync(parent, { recursive: true });
    staging = fs.mkdtempSync(path.join(parent, '.docmux-'));
    const file = path.join(staging, 'output');
    if (source) fs.copyFileSync(source, file);
    else fs.writeFileSync(file, rendered ?? '');
    cancel.throwIfCancelled();
    fs.renameSync(file, target.path);
  } catch (err) {
    if (err instanceof DocError) throw err;
    if (err.code === 'EACCES' || err.code === 'EPERM') {
      throw new DocError('permission_error', `cannot write ${target.path}: ${err.message}`, {});
    }
    throw new DocError('resource_missing', `cannot write ${target.path}: ${err.code ?? err.message}`, {});
  } finally {
    if (staging) removeTempDir(staging);
  }
  return target.path;
}

function writeStream(stream, buf) {
  return new Promise((resolve, reject) => {
    const ok = stream.write(buf);
    if (ok) { resolve(); return; }
    stream.once('drain', resolve);
    stream.once('error', reject);
  });
}

function writeFd(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    offset += fs.writeSync(fd, buf, offset, buf.length - offset);
  }
}
