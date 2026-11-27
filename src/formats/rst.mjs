import {
  makeDocIR, paragraph, heading, list, table, image, codeBlock,
  inlineText, inlineStrong, inlineEm, inlineCode, lossy,
} from '../ir/model.mjs';
import { makeResource, insertResource } from '../ir/resource.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { guessMediaType } from './markdown.mjs';

/**
 * reStructuredText parser/renderer (native, level 1).
 * Section levels are inferred from the order of underline characters.
 */
const UNDERLINE_CHARS = ['=', '-', '~', '^', '"', "'"];

export function createRstParser() {
  return {
    kind: 'native',
    parse(ctx) {
      const lines = ctx.text.replace(/\r\n?/g, '\n').split('\n');
      const state = { resources: [], lossy: [], baseDir: ctx.baseDir, levels: new Map(), directives: 0 };
      const root = parseRst(lines, state, ctx);
      ctx.report(1, 1);
      return makeDocIR({ root, resources: state.resources, source_format: 'rst', lossy: state.lossy });
    },
  };
}

function parseRst(lines, state, ctx) {
  const blocks = [];
  let i = 0;
  const n = lines.length;

  while (i < n) {
    if (ctx) ctx.check();
    const line = lines[i];
    if (/^\s*$/.test(line)) { i++; continue; }

    // section: text + underline
    if (i + 1 < n && /^[=\-~^"']{3,}\s*$/.test(lines[i + 1]) && line.trim().length > 0 && !/^\s{3,}/.test(line)) {
      const ch = lines[i + 1].trim()[0];
      if (!state.levels.has(ch)) state.levels.set(ch, Math.min(6, state.levels.size + 1));
      blocks.push(heading(state.levels.get(ch), [inlineText(line.trim())]));
      i += 2;
      continue;
    }

    // directive  .. name:: args
    const dir = line.match(/^(\s*)\.\.\s+([\w-]+)::\s*(.*)$/);
    if (dir) {
      const name = dir[2];
      const arg = dir[3].trim();
      i++;
      const body = [];
      while (i < n && (/^\s{2,}/.test(lines[i]) || /^\s*$/.test(lines[i]))) {
        body.push(lines[i].replace(/^\s{2,4}/, ''));
        i++;
      }
      if (name === 'code-block' || name === 'code') {
        blocks.push(codeBlock(body.join('\n').trimEnd(), arg));
      } else if (name === 'image' || name === 'figure') {
        const id = registerImage(arg, state);
        blocks.push(image(id, arg));
      } else if (name === 'note' || name === 'warning' || name === 'tip') {
        blocks.push(paragraph([inlineText(`[${name}] `)].concat([inlineText(body.join(' ').trim())])));
      } else {
        state.lossy.push(lossy('lossy_conversion', ['directives'], name));
        blocks.push(...parseRst(body, state, null));
      }
      continue;
    }

    // bullet list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < n && /^\s*[-*+]\s+/.test(lines[i])) {
        const text = lines[i].replace(/^\s*[-*+]\s+/, '');
        items.push([paragraph(parseRstInlines(text, state))]);
        i++;
      }
      blocks.push(list(false, items));
      continue;
    }

    // enumerated list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items = [];
      while (i < n && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push([paragraph(parseRstInlines(lines[i].replace(/^\s*\d+[.)]\s+/, ''), state))]);
        i++;
      }
      blocks.push(list(true, items));
      continue;
    }

    // literal block after '::'
    if (/::\s*$/.test(line)) {
      const lead = line.replace(/::\s*$/, '');
      if (lead.trim()) blocks.push(paragraph(parseRstInlines(lead.trim(), state)));
      i++;
      const body = [];
      while (i < n && (/^\s{2,}/.test(lines[i]) || /^\s*$/.test(lines[i]))) {
        body.push(lines[i].replace(/^\s{2,4}/, ''));
        i++;
      }
      blocks.push(codeBlock(body.join('\n').trimEnd(), ''));
      continue;
    }

    // simple table (grid) — coarse: rows separated by +---
    if (/^\s*\+[-+]+\+/.test(line)) {
      const rows = [];
      while (i < n && /^\s*[+|]/.test(lines[i])) {
        if (!/^\s*\+/.test(lines[i])) {
          const cells = lines[i].split('|').map((c) => c.trim()).filter((c, idx, arr) => idx > 0 && idx < arr.length - 1);
          if (cells.length) rows.push(cells);
        }
        i++;
      }
      const header = rows.shift() ?? [];
      blocks.push(table(header, rows));
      continue;
    }

    // paragraph
    const para = [];
    while (i < n && !/^\s*$/.test(lines[i]) && !/^\s*[-*+]\s+/.test(lines[i]) && !/^\s*\d+[.)]\s+/.test(lines[i])) {
      para.push(lines[i]);
      i++;
    }
    if (para.length) {
      blocks.push(paragraph(parseRstInlines(para.join(' ').trim(), state)));
    }
  }
  return blocks;
}

function parseRstInlines(src, state) {
  const out = [];
  let i = 0;
  let buf = '';
  const flush = () => { if (buf) { out.push(inlineText(buf)); buf = ''; } };
  while (i < src.length) {
    const rest = src.slice(i);
    const strong = rest.match(/^\*\*([^*]+)\*\*/);
    if (strong) { flush(); out.push(inlineStrong([inlineText(strong[1])])); i += strong[0].length; continue; }
    const em = rest.match(/^\*([^*]+)\*/);
    if (em) { flush(); out.push(inlineEm([inlineText(em[1])])); i += em[0].length; continue; }
    const code = rest.match(/^``([^`]+)``/);
    if (code) { flush(); out.push(inlineCode(code[1])); i += code[0].length; continue; }
    const link = rest.match(/^`([^`<]+)\s*<([^>]+)>`_/);
    if (link) { flush(); out.push({ type: 'link', href: link[2], children: [inlineText(link[1])] }); i += link[0].length; continue; }
    const role = rest.match(/^:[\w-]+:`([^`]+)`/);
    if (role) { flush(); out.push(inlineText(role[1])); state.lossy.push(lossy('lossy_conversion', ['roles'], rest.slice(0, 8))); i += role[0].length; continue; }
    buf += src[i];
    i++;
  }
  flush();
  return out;
}

function registerImage(src, state) {
  const baseDir = state.baseDir ?? process.cwd();
  const abs = path.isAbsolute(src) ? src : path.resolve(baseDir, src);
  try {
    const bytes = fs.readFileSync(abs);
    const res = makeResource({ data: bytes, mediaType: guessMediaType(src), filename: path.basename(abs) });
    insertResource(state.resources, res);
    return res.id;
  } catch (err) {
    state.lossy.push(lossy('lossy_conversion', ['missing_images'], `${src}: ${err.code ?? err.message}`));
    return 'missing_image';
  }
}

// --- renderer -------------------------------------------------------------

export function createRstRenderer() {
  return {
    kind: 'native',
    render(ctx) {
      const out = [];
      const chars = ['=', '-', '~', '^', '"', "'"];
      for (const node of ctx.ir.root) {
        switch (node.type) {
          case 'heading': {
            const ch = chars[Math.min(5, Math.max(0, node.level - 1))];
            const title = renderInlines(node.inlines);
            out.push(title, ch.repeat(Math.max(3, title.length)), '');
            break;
          }
          case 'paragraph':
            out.push(renderInlines(node.inlines), '');
            break;
          case 'code_block':
            out.push(`.. code-block:: ${node.language || 'text'}`, '', ...node.text.split('\n').map((l) => `   ${l}`), '');
            break;
          case 'list':
            node.items.forEach((blocks, idx) => {
              const marker = node.ordered ? `${idx + 1}. ` : '- ';
              out.push(marker + blocks.map((b) => (b.type === 'paragraph' ? renderInlines(b.inlines) : '')).join(' '));
            });
            out.push('');
            break;
          case 'table': {
            const rows = [node.header, ...node.rows];
            const widths = rows[0].map((_, c) => Math.max(...rows.map((r) => (r[c] ?? '').length)));
            const border = '+' + widths.map((w) => '-'.repeat(w + 2)).join('+') + '+';
            out.push(border);
            for (const r of rows) out.push('| ' + r.map((c, cIdx) => (c ?? '').padEnd(widths[cIdx])).join(' | ') + ' |');
            out.push(border, '');
            break;
          }
          case 'section_break':
            out.push('.. raw:: html', '', '   <hr/>', '');
            break;
          default:
            break;
        }
      }
      return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
    },
  };
}

function renderInlines(inlines) {
  if (!Array.isArray(inlines)) return '';
  return inlines.map((inl) => {
    switch (inl.type) {
      case 'text': return inl.value ?? '';
      case 'strong': return `**${renderInlines(inl.children)}**`;
      case 'em': return `*${renderInlines(inl.children)}*`;
      case 'code': return `\`\`${inl.value ?? ''}\`\``;
      case 'link': return `\`${renderInlines(inl.children)} <${inl.href}>\`_`;
      default: return '';
    }
  }).join('');
}
