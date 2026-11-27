import fs from 'node:fs';
import path from 'node:path';
import {
  makeDocIR, paragraph, heading, list, table, image, codeBlock, formula,
  quote, sectionBreak, inlineText, inlineStrong, inlineEm, inlineCode,
  inlineLink, inlineBreak, lossy,
} from '../ir/model.mjs';
import { makeResource, insertResource, sha256Hex } from '../ir/resource.mjs';
import { guessMediaType } from './markdown.mjs';

/**
 * HTML parser/renderer (native, level 1).
 * No browser engine, no JS execution: scripts and CSS are recorded as lossy.
 */

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const BLOCK_TAGS = new Set(['p', 'div', 'section', 'article', 'header', 'footer', 'main', 'aside', 'nav', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'blockquote', 'hr', 'dl', 'dt', 'dd', 'figure', 'figcaption']);

function decodeHtml(s) {
  return String(s).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '©', mdash: '—', ndash: '–', hellip: '…' };
    return named[body] ?? m;
  });
}

export function parseHtml(input) {
  const tokens = tokenizeHtml(String(input));
  const root = { type: 'element', tag: '#document', attrs: {}, children: [] };
  const stack = [root];
  for (const tok of tokens) {
    if (tok.type === 'text') {
      if (tok.value.trim() === '' && tok.value.length > 0) {
        // preserve a single space between inline elements
        const parent = stack[stack.length - 1];
        parent.children.push({ type: 'text', value: ' ' });
      } else if (tok.value) {
        stack[stack.length - 1].children.push({ type: 'text', value: decodeHtml(tok.value) });
      }
      continue;
    }
    if (tok.type === 'open') {
      const node = { type: 'element', tag: tok.tag, attrs: tok.attrs, children: [] };
      stack[stack.length - 1].children.push(node);
      if (!VOID_TAGS.has(tok.tag) && !tok.selfClosing) stack.push(node);
      continue;
    }
    if (tok.type === 'close') {
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tag === tok.tag) { stack.length = i; break; }
      }
      continue;
    }
  }
  return root;
}

function tokenizeHtml(html) {
  const tokens = [];
  let i = 0;
  const n = html.length;
  while (i < n) {
    if (html[i] === '<') {
      if (html.startsWith('<!--', i)) {
        const end = html.indexOf('-->', i + 4);
        i = end < 0 ? n : end + 3;
        continue;
      }
      if (html.startsWith('<![CDATA[', i)) {
        const end = html.indexOf(']]>', i + 9);
        tokens.push({ type: 'text', value: html.slice(i + 9, end < 0 ? n : end) });
        i = end < 0 ? n : end + 3;
        continue;
      }
      if (html.startsWith('<!', i) || html.startsWith('<?', i)) {
        const end = html.indexOf('>', i);
        i = end < 0 ? n : end + 1;
        continue;
      }
      const close = html[i + 1] === '/';
      let p = i + (close ? 2 : 1);
      const tagStart = p;
      while (p < n && !/[\s/>]/.test(html[p])) p++;
      const tag = html.slice(tagStart, p).toLowerCase();
      const attrs = {};
      let selfClosing = false;
      while (p < n) {
        while (p < n && /\s/.test(html[p])) p++;
        if (html[p] === '>' ) { p++; break; }
        if (html[p] === '/' && html[p + 1] === '>') { p += 2; selfClosing = true; break; }
        const aStart = p;
        while (p < n && !/[\s=/>]/.test(html[p])) p++;
        const name = html.slice(aStart, p).toLowerCase();
        while (p < n && /\s/.test(html[p])) p++;
        let value = '';
        if (html[p] === '=') {
          p++;
          while (p < n && /\s/.test(html[p])) p++;
          const q = html[p];
          if (q === '"' || q === "'") {
            p++;
            const vStart = p;
            while (p < n && html[p] !== q) p++;
            value = decodeHtml(html.slice(vStart, p));
            p++;
          } else {
            const vStart = p;
            while (p < n && !/[\s>]/.test(html[p])) p++;
            value = decodeHtml(html.slice(vStart, p));
          }
        }
        if (name) attrs[name] = value;
      }
      tokens.push({ type: close ? 'close' : 'open', tag, attrs, selfClosing });
      i = p;
      continue;
    }
    const next = html.indexOf('<', i);
    const end = next < 0 ? n : next;
    tokens.push({ type: 'text', value: html.slice(i, end) });
    i = end;
  }
  return tokens;
}

function findAllElements(node, tag, acc = []) {
  for (const c of node.children ?? []) {
    if (c.type === 'element') {
      if (c.tag === tag) acc.push(c);
      findAllElements(c, tag, acc);
    }
  }
  return acc;
}
function firstElement(node, tag) { return findAllElements(node, tag)[0] ?? null; }

function textOf(node) {
  if (!node) return '';
  if (node.type === 'text') return node.value;
  return (node.children ?? []).map(textOf).join('');
}

export function createHtmlParser() {
  return {
    kind: 'native',
    parse(ctx) {
      const { root, resources, lossy: lossyRecords, meta } = htmlToBlocks(ctx.text, {
        baseDir: ctx.baseDir,
        ctx,
      });
      ctx.report(1, 1);
      return makeDocIR({ root, resources, meta, source_format: 'html', lossy: lossyRecords });
    },
  };
}

/** Shared by the HTML parser and the EPUB spine reader. */
export function htmlToBlocks(htmlText, { baseDir = null, ctx = null } = {}) {
  const doc = parseHtml(htmlText);
  const body = firstElement(doc, 'body') ?? doc;
  const state = { resources: [], lossy: [], baseDir, depth: 0 };
  const styles = findAllElements(doc, 'style');
  const scripts = findAllElements(doc, 'script');
  if (styles.length) state.lossy.push(lossy('lossy_conversion', ['styles'], `${styles.length} <style> block(s) not applied`));
  if (scripts.length) state.lossy.push(lossy('lossy_conversion', ['scripts'], `${scripts.length} <script> block(s) not executed`));
  const root = convertBlocks(body, state, ctx);
  const meta = { title: textOf(firstElement(doc, 'title')).trim() || null };
  return { root, resources: state.resources, lossy: state.lossy, meta };
}

function convertBlocks(node, state, ctx) {
  const out = [];
  for (const child of node.children ?? []) {
    if (child.type === 'text') {
      const t = child.value.trim();
      if (t) out.push(paragraph([inlineText(t)]));
      continue;
    }
    if (child.type !== 'element') continue;
    if (ctx && state.depth === 0) ctx.check();
    const tag = child.tag;
    if (/^h[1-6]$/.test(tag)) {
      out.push(heading(Number(tag[1]), convertInlines(child, state)));
    } else if (tag === 'p') {
      const inlines = convertInlines(child, state);
      if (inlines.length) out.push(paragraph(inlines));
    } else if (tag === 'ul' || tag === 'ol') {
      out.push(convertList(child, state, ctx));
    } else if (tag === 'table') {
      out.push(convertTable(child, state));
    } else if (tag === 'pre') {
      const code = child.children.find((c) => c.type === 'element' && c.tag === 'code');
      const cls = code?.attrs?.class ?? '';
      const lang = (cls.match(/language-([\w+-]+)/) ?? [])[1] ?? '';
      out.push(codeBlock(textOf(child).replace(/^\n/, '').replace(/\n$/, ''), lang));
    } else if (tag === 'blockquote') {
      out.push(quote(convertBlocks(child, state, ctx)));
    } else if (tag === 'hr') {
      out.push(sectionBreak());
    } else if (tag === 'img') {
      const id = registerImage(child.attrs.src ?? '', child.attrs.alt ?? '', state);
      out.push(image(id, child.attrs.alt ?? '', child.attrs.title ?? null));
    } else if (tag === 'figure') {
      out.push(...convertBlocks(child, state, ctx));
    } else if (BLOCK_TAGS.has(tag)) {
      out.push(...convertBlocks(child, state, ctx));
    } else {
      // inline-level element at block position
      const inlines = convertInlines(child, state);
      if (inlines.length && inlines.some((i) => (i.value ?? '').trim())) out.push(paragraph(inlines));
    }
  }
  return out;
}

function convertList(node, state, ctx) {
  const ordered = node.tag === 'ol';
  const items = [];
  for (const li of node.children.filter((c) => c.type === 'element' && c.tag === 'li')) {
    const blocks = [];
    const inlineNodes = [];
    for (const c of li.children) {
      if (c.type === 'element' && (c.tag === 'ul' || c.tag === 'ol')) {
        if (inlineNodes.length) { blocks.push(paragraph(convertInlines({ children: inlineNodes }, state))); inlineNodes.length = 0; }
        blocks.push(convertList(c, state, ctx));
      } else if (c.type === 'element' && (c.tag === 'p' || BLOCK_TAGS.has(c.tag))) {
        if (inlineNodes.length) { blocks.push(paragraph(convertInlines({ children: inlineNodes }, state))); inlineNodes.length = 0; }
        blocks.push(...convertBlocks({ children: [c] }, state, ctx));
      } else {
        inlineNodes.push(c);
      }
    }
    if (inlineNodes.length) blocks.push(paragraph(convertInlines({ children: inlineNodes }, state)));
    items.push(blocks.length ? blocks : [paragraph([])]);
  }
  return list(ordered, items);
}

function convertTable(node, state) {
  const rows = [];
  let header = [];
  for (const tr of findAllElements(node, 'tr')) {
    const cells = tr.children
      .filter((c) => c.type === 'element' && (c.tag === 'td' || c.tag === 'th'))
      .map((c) => textOf(c).trim());
    if (cells.length === 0) continue;
    const isHeader = tr.children.some((c) => c.type === 'element' && c.tag === 'th');
    if (isHeader && header.length === 0 && rows.length === 0) header = cells;
    else rows.push(cells);
  }
  return table(header, rows);
}

function convertInlines(node, state) {
  const out = [];
  const walk = (n, style = { strong: false, em: false, code: false, href: null }) => {
    if (n.type === 'text') {
      let target = out;
      if (style.strong) target = [inlineStrong([])];
      // handled below in a simpler way
      if (n.value) out.push(applyStyle(n.value, style));
      return;
    }
    if (n.type !== 'element') return;
    switch (n.tag) {
      case 'strong': case 'b':
        out.push(inlineStrong(collect(n, { ...style, strong: true, strongAt: true })));
        return;
      case 'em': case 'i':
        out.push(inlineEm(collect(n, { ...style, em: true })));
        return;
      case 'code':
        out.push(inlineCode(textOf(n)));
        return;
      case 'a':
        out.push(inlineLink(n.attrs.href ?? '', collect(n, { ...style, href: n.attrs.href })));
        return;
      case 'br':
        out.push(inlineBreak());
        return;
      case 'img': {
        const id = registerImage(n.attrs.src ?? '', n.attrs.alt ?? '', state);
        out.push({ type: 'image', resource_id: id, alt: n.attrs.alt ?? '', title: n.attrs.title ?? null });
        return;
      }
      case 'script': case 'style':
        return;
      default:
        collect(n, style).forEach((x) => out.push(x));
        return;
    }
  };
  const collect = (n, style) => {
    const saved = out.length;
    for (const c of n.children ?? []) walk(c, style);
    return out.splice(saved);
  };
  for (const c of node.children ?? []) walk(c);
  // merge adjacent text
  const merged = [];
  for (const inl of out) {
    const prev = merged[merged.length - 1];
    if (inl.type === 'text' && prev && prev.type === 'text') prev.value += inl.value;
    else merged.push(inl);
  }
  return merged;
}

function applyStyle(text, style) {
  let inl = inlineText(text);
  return inl;
}

function registerImage(src, alt, state) {
  if (!state) return `missing_${sha256Hex(Buffer.from(src)).slice(0, 8)}`;
  const m = String(src).match(/^data:([^;,]+);base64,(.*)$/s);
  if (m) {
    const bytes = Buffer.from(m[2], 'base64');
    const res = makeResource({ data: bytes, mediaType: m[1], filename: alt || null });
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
    const res = makeResource({ data: bytes, mediaType: guessMediaType(src), filename: path.basename(abs) });
    insertResource(state.resources, res);
    return res.id;
  } catch (err) {
    state.lossy.push(lossy('lossy_conversion', ['missing_images'], `${src}: ${err.code ?? err.message}`));
    return `missing_${sha256Hex(Buffer.from(src)).slice(0, 8)}`;
  }
}

// --- renderer -------------------------------------------------------------

export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function createHtmlRenderer() {
  return {
    kind: 'native',
    render(ctx) {
      const { ir } = ctx;
      const body = [];
      ctx.report(0, ir.root.length);
      ir.root.forEach((node, idx) => {
        if (idx % 20 === 0) { ctx.report(idx, ir.root.length); ctx.check(); }
        body.push(renderBlock(node, ctx));
      });
      const title = ir.meta.title ? `<title>${escapeHtml(ir.meta.title)}</title>\n` : '';
      const lang = ir.meta.language ? ` lang="${escapeHtml(ir.meta.language)}"` : '';
      return `<!DOCTYPE html>
<html${lang}>
<head>
<meta charset="utf-8">
${title}</head>
<body>
${body.join('\n')}
</body>
</html>
`;
    },
  };
}

function renderBlock(node, ctx) {
  switch (node.type) {
    case 'heading': {
      const l = Math.min(6, Math.max(1, node.level));
      return `<h${l}>${renderInlines(node.inlines, ctx)}</h${l}>`;
    }
    case 'paragraph':
      return `<p>${renderInlines(node.inlines, ctx)}</p>`;
    case 'list': {
      const tag = node.ordered ? 'ol' : 'ul';
      const items = node.items.map((blocks) => `<li>${blocks.map((b) => renderBlock(b, ctx)).join('\n')}</li>`).join('\n');
      return `<${tag}>\n${items}\n</${tag}>`;
    }
    case 'table': {
      const header = (node.header ?? []).map((c) => `<th>${escapeHtml(c)}</th>`).join('');
      const rows = (node.rows ?? []).map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(c)}</td>`).join('')}</tr>`).join('\n');
      return `<table>\n${header ? `<thead><tr>${header}</tr></thead>\n` : ''}${rows ? `<tbody>\n${rows}\n</tbody>` : ''}\n</table>`;
    }
    case 'image': {
      const res = ctx.ir.resources.find((r) => r.id === node.resource_id);
      let src = node.resource_id;
      if (res?.payload?.kind === 'inline') src = `data:${res.media_type};base64,${res.payload.data_base64}`;
      else if (res?.payload?.kind === 'external') src = res.payload.path;
      return `<img src="${escapeHtml(src)}" alt="${escapeHtml(node.alt ?? '')}"${node.title ? ` title="${escapeHtml(node.title)}"` : ''}>`;
    }
    case 'code_block':
      return `<pre><code${node.language ? ` class="language-${escapeHtml(node.language)}"` : ''}>${escapeHtml(node.text)}</code></pre>`;
    case 'formula':
      return node.display ? `<div class="formula">\\[${escapeHtml(node.latex)}\\]</div>` : `<span class="formula">\\(${escapeHtml(node.latex)}\\)</span>`;
    case 'footnote':
      return `<aside class="footnote" id="fn-${escapeHtml(node.ref_id)}">${node.blocks.map((b) => renderBlock(b, ctx)).join('')}</aside>`;
    case 'section_break':
      return '<hr>';
    case 'quote':
      return `<blockquote>\n${node.blocks.map((b) => renderBlock(b, ctx)).join('\n')}\n</blockquote>`;
    case 'page_layout':
      return `<!-- page ${escapeHtml(JSON.stringify(node.page_size ?? {}))} -->`;
    default:
      return '';
  }
}

function renderInlines(inlines, ctx) {
  if (!Array.isArray(inlines)) return '';
  return inlines.map((inl) => {
    switch (inl.type) {
      case 'text': return escapeHtml(inl.value ?? '');
      case 'code': return `<code>${escapeHtml(inl.value ?? '')}</code>`;
      case 'strong': return `<strong>${renderInlines(inl.children, ctx)}</strong>`;
      case 'em': return `<em>${renderInlines(inl.children, ctx)}</em>`;
      case 'link': return `<a href="${escapeHtml(inl.href)}">${renderInlines(inl.children, ctx)}</a>`;
      case 'break': return '<br>';
      case 'image': {
        const res = ctx.ir.resources.find((r) => r.id === inl.resource_id);
        const src = res?.payload?.kind === 'inline' ? `data:${res.media_type};base64,${res.payload.data_base64}` : (res?.payload?.path ?? inl.resource_id);
        return `<img src="${escapeHtml(src)}" alt="${escapeHtml(inl.alt ?? '')}">`;
      }
      case 'footnote_ref': return `<sup id="fnref-${escapeHtml(inl.ref_id)}">[${escapeHtml(inl.ref_id)}]</sup>`;
      default: return '';
    }
  }).join('');
}
