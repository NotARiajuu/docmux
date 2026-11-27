import { makeDocIR, paragraph, heading, list, table, inlineText, inlineToText, validateNode } from '../ir/model.mjs';
import { parseXml, escapeXml } from '../util/xml.mjs';

/**
 * JSON / XML structured representation (native, level 1).
 *
 * Convention (documented in README):
 *   JSON: {"meta": {...}, "root": [<IR node>...]} is parsed as an IR subset;
 *         any other JSON value becomes a key/value tree of paragraphs.
 *   XML : <document>…</document> where children are <heading level="1">,
 *         <paragraph>, <list>, <table>, <code>… map onto IR nodes; any other
 *         element becomes a nested paragraph tree.
 */

export function createJsonParser() {
  return {
    kind: 'native',
    parse(ctx) {
      let doc;
      try {
        doc = JSON.parse(ctx.text);
      } catch (err) {
        throw new Error(`invalid JSON: ${err.message}`);
      }
      if (doc && typeof doc === 'object' && Array.isArray(doc.root)) {
        const root = doc.root.filter((n) => {
          try { validateNode(n); return true; } catch { return false; }
        });
        ctx.report(1, 1);
        return makeDocIR({ meta: doc.meta ?? {}, root, resources: doc.resources ?? [], source_format: 'json' });
      }
      ctx.report(0, 1);
      const root = jsonToBlocks(doc, 0);
      ctx.report(1, 1);
      return makeDocIR({ root, source_format: 'json' });
    },
  };
}

function jsonToBlocks(value, depth) {
  if (depth > 8) return [paragraph([inlineText('…')])];
  if (value === null || typeof value !== 'object') return [paragraph([inlineText(String(value))])];
  if (Array.isArray(value)) {
    return [list(false, value.map((v) => jsonToBlocks(v, depth + 1)))];
  }
  const blocks = [];
  for (const [k, v] of Object.entries(value)) {
    if (v !== null && typeof v === 'object') {
      blocks.push(heading(Math.min(6, depth + 2), [inlineText(k)]));
      blocks.push(...jsonToBlocks(v, depth + 1));
    } else {
      blocks.push(paragraph([inlineText(`${k}: ${v}`)]));
    }
  }
  return blocks;
}

export function createJsonRenderer() {
  return {
    kind: 'native',
    render(ctx) {
      const doc = {
        version: 1,
        meta: ctx.ir.meta,
        root: ctx.ir.root.map((n) => irToPlain(n)),
      };
      return JSON.stringify(doc, null, 2) + '\n';
    },
  };
}

function irToPlain(node) {
  if (!node || typeof node !== 'object') return node;
  const out = { ...node };
  if (Array.isArray(out.inlines)) out.inlines = out.inlines.map((i) => (i.type === 'text' ? i.value : i));
  return out;
}

export function createXmlParser() {
  return {
    kind: 'native',
    parse(ctx) {
      let root;
      try {
        root = parseXml(ctx.text);
      } catch (err) {
        throw new Error(`invalid XML: ${err.message}`);
      }
      ctx.report(0, 1);
      const body = root.name === 'document' ? root : root;
      const blocks = xmlToBlocks(body);
      ctx.report(1, 1);
      return makeDocIR({ root: blocks, source_format: 'xml' });
    },
  };
}

function xmlToBlocks(el) {
  const blocks = [];
  for (const child of el.children) {
    const tag = child.name.replace(/^.*:/, '');
    if (tag === 'heading' || tag === 'h') {
      const level = Number(child.attrs.level ?? 1) || 1;
      blocks.push(heading(Math.min(6, Math.max(1, level)), [inlineText(child.text)]));
    } else if (tag === 'paragraph' || tag === 'p') {
      blocks.push(paragraph([inlineText(child.text || child.children.map((c) => c.text).join(''))]));
    } else if (tag === 'code') {
      blocks.push({ type: 'code_block', language: child.attrs.language ?? '', text: child.text });
    } else if (tag === 'item') {
      blocks.push(paragraph([inlineText(child.text)]));
    } else if (tag === 'table') {
      const rows = child.children.filter((r) => r.name.replace(/^.*:/, '') === 'row')
        .map((r) => r.children.filter((c) => c.name.replace(/^.*:/, '') === 'cell').map((c) => c.text || ''));
      const header = rows.shift() ?? [];
      blocks.push(table(header, rows));
    } else {
      blocks.push(paragraph([inlineText(`<${tag}> ${child.text}`.trim())]));
      if (child.children.length) blocks.push(...xmlToBlocks(child));
    }
  }
  if (blocks.length === 0 && el.text) blocks.push(paragraph([inlineText(el.text)]));
  return blocks;
}

export function createXmlRenderer() {
  return {
    kind: 'native',
    render(ctx) {
      const out = ['<?xml version="1.0" encoding="UTF-8"?>', '<document>'];
      for (const n of ctx.ir.root) out.push(renderXmlNode(n));
      out.push('</document>');
      return out.join('\n') + '\n';
    },
  };
}

function renderXmlNode(n, indent = '  ') {
  switch (n.type) {
    case 'heading': return `${indent}<heading level="${n.level}">${escapeXml(inlineToText(n.inlines))}</heading>`;
    case 'paragraph': return `${indent}<paragraph>${escapeXml(inlineToText(n.inlines))}</paragraph>`;
    case 'code_block': return `${indent}<code language="${escapeXml(n.language ?? '')}">${escapeXml(n.text)}</code>`;
    case 'list':
      return `${indent}<list>\n${n.items.map((b) => `${indent}  <item>${escapeXml(b.map((x) => inlineToText(x.inlines ?? [])).join(' '))}</item>`).join('\n')}\n${indent}</list>`;
    case 'table':
      return `${indent}<table>\n${[n.header, ...n.rows].map((r) => `${indent}  <row>${r.map((c) => `<cell>${escapeXml(c)}</cell>`).join('')}</row>`).join('\n')}\n${indent}</table>`;
    default: return `${indent}<!-- ${escapeXml(n.type)} -->`;
  }
}
