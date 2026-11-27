import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { DocError } from '../error.mjs';
import { BackendAdapter, findExecutable, writeTemp } from './adapter.mjs';
import { serializeIR } from '../ir/serde.mjs';
import { createHtmlRenderer } from '../formats/html.mjs';

const LIBREOFFICE_DIRS = [
  'C:\\Program Files\\LibreOffice\\program',
  'C:\\Program Files (x86)\\LibreOffice\\program',
  '/usr/lib/libreoffice/program',
  '/usr/local/lib/libreoffice/program',
  '/Applications/LibreOffice.app/Contents/MacOS',
];

export function createLibreOfficeBackend() {
  const bin = findExecutable('soffice', LIBREOFFICE_DIRS) ?? findExecutable('libreoffice', LIBREOFFICE_DIRS);
  return new BackendAdapter({
    name: 'libreoffice',
    bin,
    available: Boolean(bin),
    reason: 'libreoffice (soffice) not found; install LibreOffice to enable PDF/legacy delegation',
  });
}

export function createPandocBackend() {
  const bin = findExecutable('pandoc');
  return new BackendAdapter({
    name: 'pandoc',
    bin,
    available: Boolean(bin),
    reason: 'pandoc not found in PATH',
  });
}

export function createStubBackend({ scriptPath, bin = process.execPath, durationMs = 1500 }) {
  return {
    adapter: new BackendAdapter({ name: 'stub', bin, available: Boolean(scriptPath), reason: 'stub backend not configured' }),
    scriptPath,
    durationMs,
  };
}

/**
 * Delegated renderer: DocumentIR -> (temporary native file) -> backend -> target.
 * LibreOffice cannot consume IR, so the IR is serialised to HTML first; this is
 * still a pure IR->output path, never a format-to-format shortcut.
 */
export function createLibreOfficeRenderer(adapter, targetFormat, { intermediate = 'html' } = {}) {
  return {
    kind: 'backend',
    backend: adapter.name,
    available: adapter.available,
    tool: adapter.bin,
    reason: adapter.reason,
    async render(ctx) {
      if (!adapter.available) throw new DocError('unsupported_format', adapter.reason ?? 'libreoffice unavailable', {});
      ctx.delegate.begin();
      try {
        const htmlRenderer = createHtmlRenderer();
        const html = await htmlRenderer.render({
          ir: ctx.ir,
          format: 'html',
          options: ctx.options,
          report: () => {},
          check: ctx.check,
          addLossy: ctx.addLossy,
        });
        const inFile = writeTemp(ctx.tempDir, 'input.html', html);
        const outFile = path.join(ctx.tempDir, `input.${targetFormat}`);

        const result = await adapter.run({
          args: ['--headless', '--norestore', '--convert-to', targetFormat, '--outdir', ctx.tempDir, inFile],
          onHeartbeat: () => ctx.delegate.heartbeat(),
          cancel: ctx.cancel,
          timeoutMs: ctx.options?.timeoutMs ?? 120000,
        });
        if (result.code !== 0 || !fs.existsSync(outFile)) {
          throw new DocError(
            'render_error',
            `libreoffice failed (exit ${result.code}): ${(result.stderr || result.stdout).trim().slice(0, 400)}`,
            { cause: result },
          );
        }
        return { written: outFile };
      } finally {
        ctx.delegate.end();
      }
    },
  };
}

/**
 * Delegated parser: legacy/binary input -> LibreOffice converts to docx ->
 * native DOCX parser produces the DocumentIR.
 */
export function createLibreOfficeParser(adapter, sourceFormat, { docxParserFactory }) {
  return {
    kind: 'backend',
    backend: adapter.name,
    available: adapter.available,
    tool: adapter.bin,
    reason: adapter.reason,
    async parse(ctx) {
      if (!adapter.available) throw new DocError('unsupported_format', adapter.reason ?? 'libreoffice unavailable', { input: ctx.input });
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docmux-delegate-'));
      try {
        const inFile = writeTemp(tempDir, `input.${sourceFormat}`, ctx.bytes);
        const result = await adapter.run({
          args: ['--headless', '--norestore', '--convert-to', 'docx', '--outdir', tempDir, inFile],
          onHeartbeat: () => ctx.delegate?.heartbeat?.(),
          cancel: ctx.cancel,
          timeoutMs: ctx.options?.timeoutMs ?? 120000,
        });
        const outFile = path.join(tempDir, 'input.docx');
        if (result.code !== 0 || !fs.existsSync(outFile)) {
          throw new DocError('parse_error', `libreoffice could not read ${sourceFormat}: ${(result.stderr || '').slice(0, 300)}`, { input: ctx.input });
        }
        const bytes = fs.readFileSync(outFile);
        const parser = docxParserFactory();
        const ir = await parser.parse({
          ...ctx,
          bytes,
          text: bytes.toString('utf8'),
          baseDir: tempDir,
          report: () => {},
        });
        return ir;
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  };
}

/**
 * Test/fixture backend: a real subprocess that speaks the adapter protocol and
 * writes a small PDF. Used by the E2E suite to exercise stage=delegate
 * heartbeats without requiring LibreOffice to be installed.
 */
export function createStubRenderer(ctxAdapter, scriptPath, durationMs) {
  return {
    kind: 'backend',
    backend: 'stub',
    available: Boolean(scriptPath),
    tool: process.execPath,
    reason: scriptPath ? null : 'stub backend not configured',
    async render(ctx) {
      if (!scriptPath) throw new DocError('unsupported_format', 'stub backend not configured', {});
      ctx.delegate.begin();
      try {
        const irFile = writeTemp(ctx.tempDir, 'ir.json', serializeIR(ctx.ir));
        const outFile = path.join(ctx.tempDir, `output.${ctx.format}`);
        const result = await ctxAdapter.run({
          args: [scriptPath, '--in', irFile, '--out', outFile, '--format', ctx.format, '--duration', String(durationMs)],
          onHeartbeat: () => ctx.delegate.heartbeat(),
          cancel: ctx.cancel,
          timeoutMs: 60000,
        });
        if (result.code !== 0 || !fs.existsSync(outFile)) {
          throw new DocError('render_error', `stub backend failed (exit ${result.code}): ${(result.stderr || '').slice(0, 300)}`, { cause: result });
        }
        return { written: outFile };
      } finally {
        ctx.delegate.end();
      }
    },
  };
}
