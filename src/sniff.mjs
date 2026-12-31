import { readZip } from './util/zip.mjs';
import { utf16Bom } from './util/encoding.mjs';

/**
 * Format sniffing for `pipe:` inputs (and extensionless files).
 * Order: magic bytes first, then content heuristics. An explicit `-f` always
 * wins — the engine never calls this when a format was given.
 */

const MAGIC = [
  { format: 'pdf', bytes: [0x25, 0x50, 0x44, 0x46] }, // %PDF
  { format: 'rtf', bytes: [0x7b, 0x5c, 0x72, 0x74, 0x66] }, // {\rtf
  { format: 'doc', bytes: [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] }, // OLE2
];

function startsWithBytes(buf, bytes) {
  if (buf.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) if (buf[i] !== bytes[i]) return false;
  return true;
}

function isZip(buf) {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05) && (buf[3] === 0x04 || buf[3] === 0x06);
}

function sniffZip(buf) {
  let entries;
  try {
    entries = readZip(buf);
  } catch {
    return null;
  }
  if (entries.has('word/document.xml')) return 'docx';
  if (entries.has('content.xml') && (entries.has('mimetype') || entries.has('META-INF/manifest.xml'))) {
    const mime = entries.get('mimetype')?.toString('utf8') ?? '';
    if (mime.includes('opendocument.text') || entries.has('content.xml')) return 'odt';
  }
  if (entries.has('mimetype') || entries.has('META-INF/container.xml')) {
    const mime = entries.get('mimetype')?.toString('utf8') ?? '';
    if (mime.includes('epub') || entries.has('META-INF/container.xml')) return 'epub';
  }
  if (entries.has('OFD.xml')) return 'ofd';
  if (entries.has('FixedDocumentSequence.fdseq') || entries.has('_rels/.rels')) {
    const rels = entries.get('_rels/.rels')?.toString('utf8') ?? '';
    if (rels.includes('fixeddocumentsequence') || entries.has('FixedDocumentSequence.fdseq')) return 'xps';
  }
  return null;
}

/** @returns {string|null} canonical format name or null */
export function sniffFormat(buf) {
  if (!buf || buf.length === 0) return null;
  for (const m of MAGIC) {
    if (startsWithBytes(buf, m.bytes)) return m.format;
  }
  if (buf.length >= 8) {
    const head = buf.subarray(0, 12).toString('latin1');
    if (head.startsWith('AT&TFORM') && (head.includes('DJVU') || head.includes('DJVM'))) return 'djvu';
    if (head.startsWith('FFWPC') || head.startsWith('\xffWPC')) return 'wpd';
  }
  if (isZip(buf)) {
    const z = sniffZip(buf);
    if (z) return z;
  }

  // ---- content heuristics (text only) ----
  const sample = buf.subarray(0, Math.min(buf.length, 64 * 1024));
  const unicode = utf16Bom(sample);
  if (!unicode && sample.includes(0)) return null; // binary we do not recognise
  const text = new TextDecoder(unicode ?? 'utf-8').decode(sample);
  const trimmed = text.trimStart();

  if (/^<!doctype\s+html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed)) return 'html';
  if (/^\\documentclass|\\begin\{document\}|\\section\*?\{/.test(trimmed)) return 'latex';
  if (/^<\?xml[\s>]/.test(trimmed) || /^<[A-Za-z_][\w:.-]*[\s>]/.test(trimmed)) {
    // an XML document that is not HTML
    if (/^<html[\s>]/i.test(trimmed)) return 'html';
    if (looksLikeJson(text)) return 'json';
    return 'xml';
  }
  if (/^[\[{]/.test(trimmed) && looksLikeJson(text)) return 'json';

  // reStructuredText: directive or section underline
  if (/^\.\.\s+\w+::/m.test(text) && /^[=\-~^"']{3,}\s*$/m.test(text)) return 'rst';

  // Markdown: ATX heading / fenced code / link syntax
  if (/^#{1,6}\s+\S/m.test(text)) return 'markdown';
  if (/^```/m.test(text) && /^#{1,6}\s+/m.test(text)) return 'markdown';
  if (/^\s*[-*+]\s+\S/m.test(text) && /\[[^\]]+\]\([^)]+\)/.test(text)) return 'markdown';
  if (/^>\s+\S/m.test(text) && /\*\*[^*]+\*\*/.test(text)) return 'markdown';

  // fall back to plain text when the sample decodes cleanly
  if (/^[\s\S]*$/.test(text) && !/[\u0000-\u0008\u000e-\u001f]/.test(text)) return 'text';
  return null;
}

function looksLikeJson(text) {
  const t = text.trim();
  if (!(t.startsWith('{') || t.startsWith('['))) return false;
  try {
    JSON.parse(t);
    return true;
  } catch {
    // truncated pipe sample: accept only obviously-JSON prefixes
    return /^\{[\s]*"|^\[[\s]*[{"]/.test(t);
  }
}
