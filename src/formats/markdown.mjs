import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  makeDocIR, paragraph, heading, list, table, image, codeBlock, formula, footnote,
  sectionBreak, quote, inlineText, inlineStrong, inlineEm, inlineCode, inlineLink, inlineBreak,
  inlineToText, lossy,
} from '../ir/model.mjs';
import { makeResource, insertResource, sha256Hex } from '../ir/resource.mjs';

/**
 * Markdown parser/renderer (native, level 1).
 * Supported: ATX headings, fenced code, blockquotes, ordered/unordered lists,
 * GFM tables, images, links, emphasis/strong/inline-code, horizontal rules,
 * footnote references/definitions.
 * Anything else that looks like embedded HTML is recorded as lossy rather
 * than silently dropped.
 */

export function createMarkdownParser() {
  return {
    kind: 'native',
    parse(ctx) {
      const lines = ctx.text.split(/\r\n|\r|\n/);
      ctx.report(0, lines.length);
      const state = { resources: [], lossy: [], footnoteDefs: new Map(), baseDir: ctx.baseDir };
      const root = parseBlocks(lines, 0, lines.length, ctx, state);
      flushFootnotes(root, state);
      const ir = makeDocIR({ root, resources: state.resources, source_format: 'markdown', lossy: state.lossy });
      ctx.report(lines.length, lines.length);
      return ir;
    },
  };
}

function parseBlocks(lines, start, end, ctx, state) {
  const blocks = [];
  let i = start;
  let lastReport = 0;

  while (i < end) {
    if (ctx && (i - lastReport > 50)) {
      ctx.report(i, lines.length);
      lastReport = i;
    }
    if (ctx) ctx.check();
    const line = lines[i];

    if (/^\s*$/.test(line)) { i++; continue; }

    // fenced code
    const fence = line.match(/^\s*(```+|~~~+)\s*([\w+-]*)\s*$/);
    if (fence) {
      const marker = fence[1][0].repeat(3);
      const lang = fence[2] ?? '';
      const body = [];
      i++;
      while (i < end && !new RegExp(`^\\s*${marker[0]}{3,}\\s*$`).test(lines[i])) {
        body.push(lines[i]);
        i++;
      }
      i++; // closing fence
      blocks.push(codeBlock(body.join('\n'), lang));
      continue;
    }

    // ATX heading
    const h = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (h) {
      blocks.push(heading(h[1].length, parseInlines(h[2], state)));
      i++;
      continue;
    }

    // horizontal rule -> section break
    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
      blocks.push(sectionBreak());
      i++;
      continue;
    }

    // blockquote
    if (/^\s*>/.test(line)) {
      const body = [];
      while (i < end && /^\s*>/.test(lines[i])) {
        body.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push(quote(parseBlocks(body, 0, body.length, null, state)));
      continue;
    }

    // table
    if (i + 1 < end && isTableSeparator(lines[i + 1]) && lines[i].includes('|')) {
      const header = splitRow(lines[i]);
      i += 2;
      const rows = [];
      while (i < end && lines[i].includes('|') && !/^\s*$/.test(lines[i])) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      blocks.push(table(header, rows));
      continue;
    }

    // list
    if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) {
      const { node, next } = parseList(lines, i, end, ctx, state);
      blocks.push(node);
      i = next;
      continue;
    }

    // footnote definition
    const fn = line.match(/^\s*\[\^([^\]]+)\]:\s*(.*)$/);
    if (fn) {
      const id = fn[1];
      const body = [fn[2]];
      i++;
      while (i < end && /^\s{2,}\S/.test(lines[i])) {
        body.push(lines[i].trim());
        i++;
      }
      state.footnoteDefs.set(id, body.join('\n'));
      continue;
    }

    // embedded raw HTML block
    if (/^\s*<([a-zA-Z][\w-]*)(\s|>|\/)/.test(line) && !/^\s*<(img|br)\b/i.test(line)) {
      const tag = line.match(/^\s*<([a-zA-Z][\w-]*)/)[1].toLowerCase();
      const body = [];
      const closeRe = new RegExp(`</${tag}\\s*>`, 'i');
      while (i < end) {
        body.push(lines[i]);
        const done = closeRe.test(lines[i]) || /\/>\s*$/.test(lines[i]);
        i++;
        if (done) break;
      }
      state.lossy.push(lossy('lossy_conversion', ['html_blocks'], `<${tag}> block kept as text`));
      blocks.push(codeBlock(body.join('\n'), 'html'));
      continue;
    }

    // paragraph: consume until blank / block starter
    const para = [];
    while (i < end && !/^\s*$/.test(lines[i]) && !isBlockStarter(lines[i], lines[i + 1])) {
      para.push(lines[i]);
      i++;
    }
    if (para.length === 0) { i++; continue; }
    blocks.push(paragraph(parseInlines(para.join('\n'), state)));
  }
  return blocks;
}

function isBlockStarter(line, nextLine) {
  if (/^(#{1,6})\s+/.test(line)) return true;
  if (/^\s*(```+|~~~+)/.test(line)) return true;
  if (/^\s*>/.test(line)) return true;
  if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) return true;
  if (/^\s*\[\^[^\]]+\]:/.test(line)) return true;
  if (nextLine != null && isTableSeparator(nextLine) && line.includes('|')) return true;
  if (/^\s*<([a-zA-Z][\w-]*)(\s|>|\/)/.test(line)) return true;
  return false;
}

function isTableSeparator(line) {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

function parseList(lines, start, end, ctx, state) {
  const first = lines[start].match(/^(\s*)([-*+]|\d+[.)])\s+/);
  const ordered = /\d/.test(first[2]);
  const items = [];
  let i = start;
  while (i < end) {
    const m = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (!m) break;
    const itemLines = [m[3]];
    i++;
    while (i < end && /^\s{2,}\S/.test(lines[i]) && !/^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[i])) {
      itemLines.push(lines[i].replace(/^\s{2,4}/, ''));
      i++;
    }
    const head = parseInlines(itemLines.join('\n'), state);
    items.push([paragraph(head)]);
    if (ctx) ctx.check();
  }
  return { node: list(ordered, items), next: i };
}

function flushFootnotes(root, state) {
  if (state.footnoteDefs.size === 0) return;
  for (const [id, body] of state.footnoteDefs) {
    const inlines = parseInlines(body, state);
    root.push(footnote(id, [paragraph(inlines)]));
  }
}

// --- inline parsing -------------------------------------------------------

function parseInlines(src, state) {
  const out = [];
  let i = 0;
  const text = String(src);
  let buf = '';
  const flush = () => {
    if (buf) { out.push(inlineText(buf)); buf = ''; }
  };

  while (i < text.length) {
    const rest = text.slice(i);

    // image ![alt](src)
    const img = rest.match(/^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/);
    if (img) {
      flush();
      const id = registerImage(img[2], img[1], state);
      out.push({ type: 'image', resource_id: id, alt: img[1], title: img[3] ?? null });
      i += img[0].length;
      continue;
    }

    // link [text](href)
    const link = rest.match(/^\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/);
    if (link) {
      flush();
      out.push(inlineLink(link[2], parseInlines(link[1], state)));
      i += link[0].length;
      continue;
    }

    // footnote ref [^id]
    const fref = rest.match(/^\[\^([^\]]+)\]/);
    if (fref) {
      flush();
      if (state && state.footnoteDefs.has(fref[1])) {
        out.push({ type: 'footnote_ref', ref_id: fref[1] });
      } else {
        out.push(inlineText(fref[0]));
      }
      i += fref[0].length;
      continue;
    }

    // inline code
    const code = rest.match(/^`([^`]+)`/);
    if (code) {
      flush();
      out.push(inlineCode(code[1]));
      i += code[0].length;
      continue;
    }

    // strong
    const strong = rest.match(/^\*\*([^*]+)\*\*|^__([^_]+)__/);
    if (strong) {
      flush();
      out.push(inlineStrong(parseInlines(strong[1] ?? strong[2], state)));
      i += strong[0].length;
      continue;
    }

    // em
    const em = rest.match(/^\*([^*\n]+)\*|^_([^_\n]+)_/);
    if (em) {
      flush();
      out.push(inlineEm(parseInlines(em[1] ?? em[2], state)));
      i += em[0].length;
      continue;
    }

    // hard break
    if (text.startsWith('  \n', i) || text.startsWith('\\\n', i)) {
      flush();
      out.push(inlineBreak());
      i += text.startsWith('  \n', i) ? 3 : 2;
      continue;
    }

    // inline html -> keep as text, mark lossy
    const html = rest.match(/^<\/?[a-zA-Z][\w-]*[^>]*>/);
    if (html) {
      if (state) state.lossy.push(lossy('lossy_conversion', ['inline_html'], html[0]));
      buf += html[0];
      i += html[0].length;
      continue;
    }

    // escape
    if (text[i] === '\\' && i + 1 < text.length) {
      buf += text[i + 1];
      i += 2;
      continue;
    }

    buf += text[i];
    i++;
  }
  flush();
  return out;
}

function registerImage(src, alt, state) {
  if (!state) return `missing_${sha256Hex(Buffer.from(src)).slice(0, 8)}`;
  if (/^data:([^;,]+);base64,(.*)$/s.test(src)) {
    const m = src.match(/^data:([^;,]+);base64,(.*)$/s);
    const bytes = Buffer.from(m[2], 'base64');
    const res = makeResource({ data: bytes, mediaType: m[1], filename: alt ? `${slug(alt)}.bin` : null });
    insertResource(state.resources, res);
    return res.id;
  }
  if (/^https?:/i.test(src)) {
    state.lossy.push(lossy('lossy_conversion', ['remote_images'], src));
    return `remote_${sha256Hex(Buffer.from(src)).slice(0, 8)}`;
  }
  const baseDir = state.baseDir ?? process.cwd();
  const abs = path.isAbsolute(src) ? src : path.resolve(baseDir, src);
  try {
    const bytes = fs.readFileSync(abs);
    const mediaType = guessMediaType(src);
    const res = makeResource({ data: bytes, mediaType, filename: path.basename(abs) });
    insertResource(state.resources, res);
    return res.id;
  } catch (err) {
    state.lossy.push(lossy('lossy_conversion', ['missing_images'], `${src}: ${err.code ?? err.message}`));
    return `missing_${sha256Hex(Buffer.from(src)).slice(0, 8)}`;
  }
}

export function guessMediaType(p) {
  const ext = path.extname(String(p)).toLowerCase();
  return ({
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.svg': 'image/svg+xml', '.webp': 'image/webp', '.bmp': 'image/bmp', '.tif': 'image/tiff',
    '.tiff': 'image/tiff',
  })[ext] ?? 'application/octet-stream';
}

function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'image';
}

// --- renderer -------------------------------------------------------------

export function createMarkdownRenderer() {
  return {
    kind: 'native',
    render(ctx) {
      const { ir } = ctx;
      const out = [];
      const footnoteDefs = [];
      ctx.report(0, ir.root.length);
      ir.root.forEach((node, idx) => {
        if (idx % 20 === 0) { ctx.report(idx, ir.root.length); ctx.check(); }
        out.push(renderBlock(node, { footnoteDefs, ctx }));
        out.push('');
      });
      if (footnoteDefs.length) {
        out.push(...footnoteDefs);
        out.push('');
      }
      return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
    },
  };
}

function renderBlock(node, env) {
  switch (node.type) {
    case 'heading': {
      const level = Math.min(6, Math.max(1, node.level));
      return `${'#'.repeat(level)} ${renderInlines(node.inlines, env)}`;
    }
    case 'paragraph':
      return renderInlines(node.inlines, env);
    case 'list':
      return node.items.map((blocks, idx) => {
        const marker = node.ordered ? `${idx + 1}. ` : '- ';
        const body = blocks.map((b) => renderBlock(b, env)).join('\n');
        return body.split('\n').map((l, li) => (li === 0 ? marker + l : ' '.repeat(marker.length) + l)).join('\n');
      }).join('\n');
    case 'table': {
      const header = node.header ?? [];
      const sep = header.map(() => '---');
      const rows = node.rows ?? [];
      const fmt = (cells) => `| ${cells.join(' | ')} |`;
      return [fmt(header), fmt(sep), ...rows.map(fmt)].join('\n');
    }
    case 'image': {
      const res = env.ctx?.ir?.resources?.find?.((r) => r.id === node.resource_id);
      const src = res?.filename ?? node.resource_id;
      return `![${node.alt ?? ''}](${src})`;
    }
    case 'code_block':
      return `\`\`\`${node.language ?? ''}\n${node.text}\n\`\`\``;
    case 'formula':
      return node.display ? `\n$$\n${node.latex}\n$$\n` : `$${node.latex}$`;
    case 'footnote': {
      const id = node.ref_id;
      const body = node.blocks.map((b) => renderBlock(b, env)).join(' ');
      env.footnoteDefs.push(`[^${id}]: ${body}`);
      return '';
    }
    case 'section_break':
      return '---';
    case 'quote':
      return node.blocks.map((b) => renderBlock(b, env)).join('\n\n').split('\n').map((l) => `> ${l}`).join('\n');
    case 'page_layout':
      env.ctx?.addLossy?.('lossy_conversion', ['page_layout']);
      return '';
    default:
      return '';
  }
}

function renderInlines(inlines, env) {
  if (!Array.isArray(inlines)) return '';
  return inlines.map((inl) => {
    switch (inl.type) {
      case 'text': return inl.value ?? '';
      case 'code': return '`' + (inl.value ?? '') + '`';
      case 'strong': return '**' + renderInlines(inl.children, env) + '**';
      case 'em': return '*' + renderInlines(inl.children, env) + '*';
      case 'link': return `[${renderInlines(inl.children, env)}](${inl.href})`;
      case 'break': return '  \n';
      case 'image': {
        const res = env.ctx?.ir?.resources?.find?.((r) => r.id === inl.resource_id);
        return `![${inl.alt ?? ''}](${res?.filename ?? inl.resource_id})`;
      }
      case 'footnote_ref': return `[^${inl.ref_id}]`;
      default: return '';
    }
  }).join('');
}

export { inlineToText };
