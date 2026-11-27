import fs from 'node:fs';
import path from 'node:path';
import {
  makeDocIR, paragraph, heading, list, table, image, codeBlock, formula, footnote,
  sectionBreak, quote, inlineText, inlineStrong, inlineEm, inlineCode, inlineLink,
  inlineBreak, inlineToText, lossy,
} from '../ir/model.mjs';
import { makeResource, insertResource } from '../ir/resource.mjs';
import { readZip, writeZip } from '../util/zip.mjs';
import { parseXml, findAll, findChildren, firstChild, firstDescendant, attr, textContent, escapeXml } from '../util/xml.mjs';

/**
 * ODT parser (native, level 1): reads content.xml directly from the package.
 * Multi-column layout and notes are reported as lossy before being flattened.
 */

export function createOdtParser() {
  return {
    kind: 'native',
    parse(ctx) {
      let zip;
      try {
        zip = readZip(ctx.bytes);
      } catch (err) {
        throw new Error(`not a valid ODT/ZIP package: ${err.message}`);
      }
      const content = zip.get('content.xml');
      if (!content) throw new Error('missing content.xml — not an OpenDocument text');
      const xml = parseXml(content.toString('utf8'));
      const officeText = firstDescendant(xml, 'office:text') ?? xml;

      const state = { resources: [], lossy: [], zip, baseDir: ctx.baseDir };

      // detect multi-column sections before flattening
      const colProps = findAll(officeText, 'style:paragraph-properties')
        .concat(findAll(xml, 'style:page-layout-properties'))
        .filter((el) => Number(attr(el, 'fo:column-count', '1')) > 1);
      if (colProps.length) {
        state.lossy.push(lossy('lossy_conversion', ['columns'], 'multi-column layout flattened to single flow'));
      }
      if (findAll(officeText, 'text:note').length) {
        state.lossy.push(lossy('lossy_conversion', ['notes'], 'footnote/endnote bodies flattened'));
      }
      const frameCount = findAll(officeText, 'draw:frame').length;
      if (frameCount) {
        state.lossy.push(lossy('lossy_conversion', ['frames'], `${frameCount} floating frame(s) reflowed inline`));
      }

      const meta = parseMeta(zip.get('meta.xml')?.toString('utf8'));
      const root = [];
      const kids = (officeText.children ?? []).filter((c) => c.name !== '#text');
      ctx.report(0, kids.length);
      kids.forEach((el, idx) => {
        if (idx % 20 === 0) { ctx.report(idx, kids.length); ctx.check(); }
        const node = convertBlock(el, state, ctx);
        if (node) root.push(node);
      });

      return makeDocIR({ root, resources: state.resources, meta, source_format: 'odt', lossy: state.lossy });
    },
  };
}

function convertBlock(el, state, ctx) {
  switch (el.name) {
    case 'text:h': {
      const level = Math.max(1, Math.min(6, Number(attr(el, 'text:outline-level', '1')) || 1));
      return heading(level, inlineOf(el, state));
    }
    case 'text:p': {
      const inlines = inlineOf(el, state);
      if (!inlines.length) return null;
      return paragraph(inlines);
    }
    case 'text:list': {
      const items = [];
      for (const li of findChildren(el, 'text:list-item')) {
        const blocks = [];
        for (const c of li.children ?? []) {
          if (c.name === '#text') continue;
          const node = convertBlock(c, state, ctx);
          if (node) blocks.push(node);
        }
        items.push(blocks.length ? blocks : [paragraph([])]);
      }
      return list(Boolean(el.attrs['text:style-name']?.toLowerCase().includes('number')), items);
    }
    case 'table:table': {
      const rows = [];
      for (const tr of findAll(el, 'table:table-row')) {
        const cells = findChildren(tr, 'table:table-cell').map((tc) => textContent(tc).trim());
        if (cells.length) rows.push(cells);
      }
      const header = rows.shift() ?? [];
      return table(header, rows);
    }
    case 'text:note': {
      const body = firstDescendant(el, 'text:note-body');
      const blocks = [];
      if (body) {
        for (const c of body.children ?? []) {
          if (c.name === '#text') continue;
          const node = convertBlock(c, state, ctx);
          if (node) blocks.push(node);
        }
      }
      return footnote(String(findAll(el, 'text:note-citation').length || '1'), blocks.length ? blocks : [paragraph([])]);
    }
    case 'draw:frame':
    case 'draw:image': {
      const img = el.name === 'draw:image' ? el : firstDescendant(el, 'draw:image');
      if (!img) return null;
      const href = attr(img, 'xlink:href', '');
      const id = registerZipImage(href, state);
      if (!id) return null;
      const svg = firstDescendant(el, 'svg:title');
      return image(id, svg ? textContent(svg).trim() : '', null);
    }
    default:
      return null;
  }
}

function inlineOf(el, state) {
  const push = (acc, text, bold, italic) => {
    if (!text) return;
    const inl = bold ? inlineStrong([inlineText(text)]) : italic ? inlineEm([inlineText(text)]) : inlineText(text);
    const prev = acc[acc.length - 1];
    if (!bold && !italic && prev && prev.type === 'text') prev.value += text;
    else acc.push(inl);
  };
  // Each nested inline collection (e.g. the children of a <text:a> link) writes
  // into its own array; otherwise a link's text would be merged into the text
  // node preceding the link and the link would end up with empty children.
  const walk = (node, acc, bold = false, italic = false) => {
    for (const c of node.children ?? []) {
      if (c.name === '#text') {
        // pretty-printed indentation between block-level children carries newlines
        if (/^\s*$/.test(c.text) && c.text.includes('\n')) continue;
        push(acc, c.text, bold, italic);
        continue;
      }
      if (c.name === 'text:s') {
        push(acc, ' '.repeat(Math.max(1, Number(attr(c, 'text:c', '1')) || 1)), bold, italic);
        continue;
      }
      if (c.name === 'text:tab') { push(acc, '\t', bold, italic); continue; }
      if (c.name === 'text:line-break') { acc.push(inlineBreak()); continue; }
      if (c.name === 'text:a') {
        const kids = [];
        walk(c, kids);
        acc.push(inlineLink(attr(c, 'xlink:href', ''), kids));
        continue;
      }
      if (c.name === 'text:note') {
        const ref = firstDescendant(c, 'text:note-citation');
        acc.push({ type: 'footnote_ref', ref_id: ref ? textContent(ref).trim() : '1' });
        continue;
      }
      if (c.name === 'style:paragraph-properties' || c.name === 'style:text-properties') continue;
      const b = bold || hasStyle(c, 'bold');
      const i = italic || hasStyle(c, 'italic');
      walk(c, acc, b, i);
    }
  };
  const out = [];
  walk(el, out);
  return out;
}

function hasStyle(el, kind) {
  const attrs = el.attrs ?? {};
  if (kind === 'bold' && (attrs['fo:font-weight'] === 'bold' || attrs['style:font-weight-asian'] === 'bold')) return true;
  if (kind === 'italic' && (attrs['fo:font-style'] === 'italic' || attrs['style:font-style-asian'] === 'italic')) return true;
  return false;
}

function registerZipImage(href, state) {
  if (!href) return null;
  const clean = href.replace(/^\.\//, '');
  const entry = state.zip.get(clean) ?? [...state.zip.entries()].find(([k]) => k.endsWith(path.basename(clean)))?.[1];
  if (!entry) {
    state.lossy.push(lossy('lossy_conversion', ['missing_images'], href));
    return null;
  }
  const mediaType = imageType(clean);
  const res = makeResource({ data: entry, mediaType, filename: path.basename(clean) });
  insertResource(state.resources, res);
  return res.id;
}

function imageType(p) {
  const ext = String(p).toLowerCase().split('.').pop();
  return ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml' })[ext] ?? 'application/octet-stream';
}

function parseMeta(xml) {
  if (!xml) return {};
  try {
    const doc = parseXml(xml);
    const get = (name) => {
      const el = firstDescendant(doc, name);
      return el ? textContent(el).trim() : null;
    };
    return {
      title: get('dc:title'),
      authors: [get('dc:creator')].filter(Boolean),
      language: get('dc:language'),
      created: get('meta:creation-date'),
      modified: get('dc:date'),
    };
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// ODT renderer (native, level 1)
// ---------------------------------------------------------------------------

const ODT_MIMETYPE = 'application/vnd.oasis.opendocument.text';

export function createOdtRenderer() {
  return {
    kind: 'native',
    render(ctx) {
      const { ir } = ctx;
      const state = { images: [], nextImage: 1, ir };
      const blocks = [];
      ctx.report(0, ir.root.length);
      ir.root.forEach((node, idx) => {
        if (idx % 10 === 0) { ctx.report(idx, ir.root.length); ctx.check(); }
        blocks.push(...blockToOdt(node, state, ctx));
      });

      const automaticStyles = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/" office:version="1.2">
<office:automatic-styles>
${['H1', 'H2', 'H3', 'H4', 'H5', 'H6'].map((h, i) => `<style:style style:name="${h}" style:family="paragraph" style:parent-style-name="Heading"><style:paragraph-properties fo:margin-top="12pt" fo:margin-bottom="6pt"/><style:text-properties fo:font-size="${20 - i * 2}pt" fo:font-weight="bold"/></style:style>`).join('\n')}
<style:style style:name="Code" style:family="paragraph"><style:text-properties style:font-name="monospace" fo:font-size="9pt"/></style:style>
<style:style style:name="Quote" style:family="paragraph"><style:paragraph-properties fo:margin-left="1cm" fo:border-left="2pt solid #cccccc" fo:padding-left="0.3cm"/></style:style>
</office:automatic-styles>
<office:body>
<office:text>
${blocks.join('\n')}
</office:text>
</office:body>
</office:document-content>`;

      const manifest = `<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">
<manifest:file-entry manifest:full-path="/" manifest:version="1.2" manifest:media-type="${ODT_MIMETYPE}"/>
<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>
${state.images.map((img) => `<manifest:file-entry manifest:full-path="${escapeXml(img.name)}" manifest:media-type="${escapeXml(img.mediaType)}"/>`).join('\n')}
</manifest:manifest>`;

      const files = [
        { name: 'mimetype', data: ODT_MIMETYPE, method: 0 },
        { name: 'META-INF/manifest.xml', data: manifest },
        { name: 'content.xml', data: automaticStyles },
        ...state.images.map((img) => ({ name: img.name, data: img.data })),
      ];
      ctx.report(ir.root.length, ir.root.length);
      return writeZip(files);
    },
  };
}

function odtInline(inlines, state, style = {}) {
  if (!Array.isArray(inlines)) return '';
  return inlines.map((inl) => {
    switch (inl.type) {
      case 'text': return escapeXml(inl.value ?? '');
      case 'code': return `<text:span text:style-name="InlineCode">${escapeXml(inl.value ?? '')}</text:span>`;
      case 'strong': return `<text:span text:style-name="Strong">${odtInline(inl.children, state, { ...style, bold: true })}</text:span>`;
      case 'em': return `<text:span text:style-name="Emphasis">${odtInline(inl.children, state, { ...style, italic: true })}</text:span>`;
      case 'link': return `<text:a xlink:type="simple" xlink:href="${escapeXml(inl.href)}">${odtInline(inl.children, state, style)}</text:a>`;
      case 'break': return '<text:line-break/>';
      case 'image': return odtImage(inl, state);
      case 'footnote_ref': return `<text:note text:note-class="footnote" text:id="${escapeXml(inl.ref_id)}"><text:note-body><text:p>${escapeXml(inl.ref_id)}</text:p></text:note-body></text:note>`;
      default: return '';
    }
  }).join('');
}

function odtImage(node, state) {
  const res = state.ir?.resources?.find((r) => r.id === node.resource_id);
  if (!res || res.payload?.kind !== 'inline') return `[image ${node.resource_id}]`;
  const bytes = Buffer.from(res.payload.data_base64 ?? '', 'base64');
  const ext = (res.media_type?.split('/')[1] ?? 'png').replace('jpeg', 'jpg');
  const name = `Pictures/image${state.nextImage++}.${ext}`;
  state.images.push({ name, data: bytes, mediaType: res.media_type ?? `image/${ext}` });
  return `<draw:frame draw:name="${escapeXml(node.alt || name)}" text:anchor-type="as-char" svg:width="8cm" svg:height="5cm"><draw:image xlink:href="${escapeXml(name)}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/></draw:frame>`;
}

function blockToOdt(node, state, ctx) {
  switch (node.type) {
    case 'heading': {
      const lvl = Math.min(6, Math.max(1, node.level));
      return [`<text:h text:outline-level="${lvl}" text:style-name="H${lvl}">${odtInline(node.inlines, state)}</text:h>`];
    }
    case 'paragraph':
      return [`<text:p text:style-name="Text_20_body">${odtInline(node.inlines, state)}</text:p>`];
    case 'quote':
      return node.blocks.flatMap((b) => blockToOdt(b, state, ctx).map((x) => x.replace('<text:p ', '<text:p text:style-name="Quote" ').replace('text:style-name="Text_20_body" text:style-name="Quote"', 'text:style-name="Quote"')));
    case 'list': {
      const items = node.items.map((blocks) => `<text:list-item>${blocks.map((b) => blockToOdt(b, state, ctx).join('\n')).join('\n')}</text:list-item>`).join('\n');
      return [`<text:list${node.ordered ? ' text:style-name="Numbering"' : ''}>\n${items}\n</text:list>`];
    }
    case 'table': {
      const cell = (text) => `<table:table-cell office:value-type="string"><text:p>${escapeXml(text)}</text:p></table:table-cell>`;
      const rows = [];
      if (node.header?.length) rows.push(`<table:table-row>${node.header.map((c) => `<table:table-cell office:value-type="string"><text:p><text:span text:style-name="Strong">${escapeXml(c)}</text:span></text:p></table:table-cell>`).join('')}</table:table-row>`);
      for (const r of node.rows ?? []) rows.push(`<table:table-row>${r.map(cell).join('')}</table:table-row>`);
      const cols = Math.max(node.header?.length ?? 0, ...(node.rows ?? []).map((r) => r.length), 1);
      const colsXml = Array.from({ length: cols }, () => '<table:table-column/>').join('');
      return [`<table:table table:name="Table1">${colsXml}${rows.join('')}</table:table>`];
    }
    case 'image':
      return [`<text:p text:style-name="Text_20_body">${odtImage(node, state)}</text:p>`];
    case 'code_block': {
      const lines = String(node.text).split('\n').map((l) => `<text:p text:style-name="Code">${escapeXml(l)}</text:p>`).join('\n');
      return [lines];
    }
    case 'formula':
      ctx?.addLossy?.('lossy_conversion', ['formulas']);
      return [`<text:p text:style-name="Text_20_body">${escapeXml(node.latex)}</text:p>`];
    case 'footnote': {
      const text = node.blocks.map((b) => (b.type === 'paragraph' ? inlineToText(b.inlines) : '')).join(' ');
      return [`<text:p text:style-name="Text_20_body">[${escapeXml(node.ref_id)}] ${escapeXml(text)}</text:p>`];
    }
    case 'section_break':
      return ['<text:p text:style-name="Text_20_body"/>'];
    case 'page_layout':
      return [];
    default:
      return [];
  }
}

export { codeBlock, inlineToText, sectionBreak, quote, formula, inlineCode };
