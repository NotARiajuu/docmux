import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConverterRegistry } from './registry.mjs';
import { createMarkdownParser, createMarkdownRenderer } from './formats/markdown.mjs';
import { createHtmlParser, createHtmlRenderer } from './formats/html.mjs';
import { createTextParser, createTextRenderer } from './formats/text.mjs';
import { createJsonParser, createJsonRenderer, createXmlParser, createXmlRenderer } from './formats/structured.mjs';
import { createDocxParser, createDocxRenderer } from './formats/docx.mjs';
import { createOdtParser, createOdtRenderer } from './formats/odt.mjs';
import { createRtfParser, createRtfRenderer } from './formats/rtf.mjs';
import { createEpubParser, createEpubRenderer } from './formats/epub.mjs';
import { createLatexParser, createLatexRenderer } from './formats/latex.mjs';
import { createRstParser, createRstRenderer } from './formats/rst.mjs';
import { createIrParser, createIrRenderer } from './formats/ir.mjs';
import {
  createLibreOfficeBackend, createPandocBackend,
  createLibreOfficeRenderer, createLibreOfficeParser,
  createStubBackend, createStubRenderer,
} from './backend/converters.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

/**
 * Builds the registry: native level-1 formats plus delegated backends.
 * Delegated slots are registered even when the backend is missing so that
 * `--list-formats` can report `unsupported` with a concrete reason.
 */
export function createRegistry({ env = process.env } = {}) {
  const reg = new ConverterRegistry();

  // ---- level 1: native ---------------------------------------------------
  reg.registerParser('markdown', createMarkdownParser());
  reg.registerRenderer('markdown', createMarkdownRenderer());
  reg.registerParser('html', createHtmlParser());
  reg.registerRenderer('html', createHtmlRenderer());
  reg.registerParser('text', createTextParser());
  reg.registerRenderer('text', createTextRenderer());
  reg.registerParser('json', createJsonParser());
  reg.registerRenderer('json', createJsonRenderer());
  reg.registerParser('xml', createXmlParser());
  reg.registerRenderer('xml', createXmlRenderer());
  reg.registerParser('docx', createDocxParser());
  reg.registerRenderer('docx', createDocxRenderer());
  reg.registerParser('odt', createOdtParser());
  reg.registerRenderer('odt', createOdtRenderer());
  reg.registerParser('rtf', createRtfParser());
  reg.registerRenderer('rtf', createRtfRenderer());
  reg.registerParser('epub', createEpubParser());
  reg.registerRenderer('epub', createEpubRenderer());
  reg.registerParser('latex', createLatexParser());
  reg.registerRenderer('latex', createLatexRenderer());
  reg.registerParser('rst', createRstParser());
  reg.registerRenderer('rst', createRstRenderer());
  reg.registerParser('ir', createIrParser());
  reg.registerRenderer('ir', createIrRenderer());

  // ---- level 2: delegated backends --------------------------------------
  const lo = createLibreOfficeBackend();
  const pandoc = createPandocBackend();

  const pdfRenderer = pickPdfRenderer(lo, pandoc);
  reg.registerRenderer('pdf', pdfRenderer);

  for (const fmt of ['pdf', 'doc', 'djvu', 'wpd', 'ofd', 'xps']) {
    reg.registerParser(fmt, createLibreOfficeParser(lo, fmt, { docxParserFactory: createDocxParser }));
  }

  // ---- test fixture backend (opt-in, exercises the delegate contract) ----
  if (env.DOCMUX_TEST_BACKEND) {
    const scriptPath = env.DOCMUX_TEST_BACKEND === '1'
      ? path.join(ROOT, 'test', 'fixtures', 'backend-stub.mjs')
      : env.DOCMUX_TEST_BACKEND;
    const durationMs = Number(env.DOCMUX_STUB_DURATION_MS ?? 1500);
    const stub = createStubBackend({ scriptPath, durationMs });
    reg.registerRenderer('pdf', createStubRenderer(stub.adapter, scriptPath, durationMs));
  }

  return reg;
}

function pickPdfRenderer(lo, pandoc) {
  if (lo.available) return createLibreOfficeRenderer(lo, 'pdf');
  if (pandoc.available) return createPandocRenderer(pandoc, 'pdf');
  return {
    kind: 'backend',
    backend: 'libreoffice',
    available: false,
    tool: null,
    reason: 'no PDF backend available: neither libreoffice (soffice) nor pandoc was found',
  };
}

function createPandocRenderer(pandoc, targetFormat) {
  return {
    kind: 'backend',
    backend: 'pandoc',
    available: pandoc.available,
    tool: pandoc.bin,
    reason: pandoc.reason,
    async render(ctx) {
      const { createMarkdownRenderer } = await import('./formats/markdown.mjs');
      const md = await createMarkdownRenderer().render({
        ir: ctx.ir, format: 'markdown', options: ctx.options,
        report: () => {}, check: ctx.check, addLossy: ctx.addLossy,
      });
      const fs = await import('node:fs');
      const pathMod = await import('node:path');
      const inFile = pathMod.join(ctx.tempDir, 'input.md');
      fs.writeFileSync(inFile, md);
      const outFile = pathMod.join(ctx.tempDir, `output.${targetFormat}`);
      ctx.delegate.begin();
      try {
        const res = await pandoc.run({
          args: [inFile, '-o', outFile, '--to', targetFormat, '--standalone'],
          onHeartbeat: () => ctx.delegate.heartbeat(),
          cancel: ctx.cancel,
          timeoutMs: ctx.options?.timeoutMs ?? 120000,
        });
        if (res.code !== 0 || !fs.existsSync(outFile)) {
          throw new Error(`pandoc failed (exit ${res.code}): ${(res.stderr || '').slice(0, 300)}`);
        }
        return { written: outFile };
      } finally {
        ctx.delegate.end();
      }
    },
  };
}
