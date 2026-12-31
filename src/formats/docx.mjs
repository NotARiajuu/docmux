import {
  makeDocIR, paragraph, heading, list, table, image, codeBlock, pageLayout, sectionBreak,
  inlineText, inlineToText, inlineStrong, inlineEm, inlineBreak, inlineLink, lossy,
} from '../ir/model.mjs';
import { makeResource, insertResource, sha256Hex } from '../ir/resource.mjs';
import { readZip, writeZip } from '../util/zip.mjs';
import { parseXml, findAll, firstChild, attr, textContent, escapeXml } from '../util/xml.mjs';

/**
 * DOCX parser (native, level 1): reads the OOXML package directly (zip +
 * word/document.xml). No LibreOffice delegation — that is reserved for legacy
 * binary formats and paginated renderers.
 */

export function createDocxParser() {
  return {
    kind: 'native',
    parse(ctx) {
      let zip;
      try {
        zip = readZip(ctx.bytes);
      } catch (err) {
        throw new Error(`not a valid DOCX/ZIP package: ${err.message}`);
      }
      const docXml = zip.get('word/document.xml');
      if (!docXml) throw new Error('missing word/document.xml — not a Word document');
      const doc = parseXml(docXml.toString('utf8'));
      const body = findAll(doc, 'w:body')[0] ?? doc;

      const rels = parseRels(zip.get('word/_rels/document.xml.rels')?.toString('utf8'));
      const styleNames = parseStyles(zip.get('word/styles.xml')?.toString('utf8'));
      const state = {
        resources: [],
        lossy: [],
        media: zip,
        rels,
        styleNames,
        ctx,
      };

      // Known-lossy package parts (explicitly reported, never silently dropped).
      const lossyParts = [];
      if ([...zip.keys()].some((k) => /^word\/(?:header|footer)\d*\.xml$/.test(k))) lossyParts.push('headers_footers');
      if (zip.has('word/comments.xml')) lossyParts.push('comments');
      if ([...zip.keys()].some((k) => /^word\/(footnotes|endnotes)\.xml$/.test(k))) lossyParts.push('footnotes_partial');
      if (lossyParts.length) state.lossy.push(lossy('lossy_conversion', lossyParts, 'package parts not fully mapped to IR'));

      const meta = parseCoreProps(zip.get('docProps/core.xml')?.toString('utf8'));
      const root = convertBody(body, state, ctx);

      return makeDocIR({ root, resources: state.resources, meta, source_format: 'docx', lossy: state.lossy });
    },
  };
}

function parseRels(xml) {
  const map = new Map();
  if (!xml) return map;
  try {
    const doc = parseXml(xml);
    for (const r of findAll(doc, 'Relationship')) {
      map.set(attr(r, 'Id'), attr(r, 'Target'));
    }
  } catch {
    // ignore malformed rels; images then fall back to lossy records
  }
  return map;
}

function parseStyles(xml) {
  const map = new Map();
  if (!xml) return map;
  try {
    const doc = parseXml(xml);
    for (const s of findAll(doc, 'w:style')) {
      const id = attr(s, 'w:styleId');
      const name = firstChild(s, 'w:name');
      if (id) map.set(id, attr(name, 'w:val') ?? id);
    }
  } catch {
    // ignore
  }
  return map;
}

function parseCoreProps(xml) {
  if (!xml) return {};
  try {
    const doc = parseXml(xml);
    const get = (name) => {
      const el = findAll(doc, name)[0];
      return el ? textContent(el).trim() : null;
    };
    const creators = findAll(doc, 'dc:creator').map((e) => textContent(e).trim()).filter(Boolean);
    return {
      title: get('dc:title'),
      authors: creators,
      language: get('dc:language'),
      created: get('dcterms:created'),
      modified: get('dcterms:modified'),
      keywords: get('cp:keywords') ? String(get('cp:keywords')).split(/[,;]\s*/) : [],
    };
  } catch {
    return {};
  }
}

function headingLevelFor(p, styleNames) {
  const pPr = firstChild(p, 'w:pPr');
  const outline = attr(firstChild(pPr, 'w:outlineLvl'), 'w:val');
  if (outline != null && /^\d$/.test(outline)) {
    return Number(outline) < 9 ? Math.min(6, Number(outline) + 1) : 0;
  }
  const style = firstChild(pPr, 'w:pStyle');
  const id = attr(style, 'w:val');
  if (!id) return 0;
  const name = styleNames.get(id) ?? id;
  const m = /^(?:heading|überschrift|titre|标题|標題|見出し)\s*(\d)$/i.exec(name) ?? /^(\d)$/.exec(name) ?? /^Heading(\d)$/i.exec(id);
  if (m) return Math.min(6, Math.max(1, Number(m[1])));
  if (/^title$/i.test(name)) return 1;
  return 0;
}

function isListParagraph(p) {
  const pPr = firstChild(p, 'w:pPr');
  const num = firstChild(pPr, 'w:numPr');
  return !!num && attr(firstChild(num, 'w:numId'), 'w:val') !== '0';
}

function convertBody(body, state, ctx) {
  const root = [];
  let listBuffer = null; // { ordered:boolean, items:[] }

  const flushList = () => {
    if (listBuffer && listBuffer.items.length) root.push(list(listBuffer.ordered, listBuffer.items));
    listBuffer = null;
  };

  const kids = body.children.filter((c) => c.name === 'w:p' || c.name === 'w:tbl' || c.name === 'w:sectPr');
  ctx.report(0, kids.length);

  kids.forEach((el, idx) => {
    if (idx % 25 === 0) { ctx.report(idx, kids.length); ctx.check(); }

    if (el.name === 'w:sectPr') {
      flushList();
      root.push(convertSection(el));
      return;
    }

    if (el.name === 'w:tbl') {
      flushList();
      root.push(convertTable(el, state, ctx));
      return;
    }

    // w:p
    const level = headingLevelFor(el, state.styleNames);
    if (level > 0) {
      flushList();
      root.push(heading(level, convertRuns(el, state)));
      return;
    }
    if (isListParagraph(el)) {
      if (!listBuffer) listBuffer = { ordered: detectOrdered(el), items: [] };
      listBuffer.items.push([paragraph(convertRuns(el, state))]);
      return;
    }
    flushList();
    const inlines = convertRuns(el, state);
    if (inlines.length) root.push(paragraph(inlines));
  });
  flushList();
  return root;
}

function detectOrdered(p) {
  // best effort: numbering definitions are not parsed; default to unordered
  const pPr = firstChild(p, 'w:pPr');
  const numPr = firstChild(pPr, 'w:numPr');
  const ilvl = firstChild(numPr, 'w:ilvl');
  return attr(ilvl, 'w:val') === '1';
}

function runFlag(props, name) {
  const el = firstChild(props, name);
  return !!el && !/^(0|false|off)$/i.test(attr(el, 'w:val') ?? '');
}

function convertRuns(p, state) {
  const out = [];
  const walkRuns = (node, style, targetArray = out) => {
    for (const child of node.children) {
      if (child.name === 'w:r') {
        const rPr = firstChild(child, 'w:rPr');
        const strong = runFlag(rPr, 'w:b');
        const em = runFlag(rPr, 'w:i');
        const runOut = [];
        for (const rc of child.children) {
          if (rc.name === 'w:t') {
            const t = textContent(rc);
            if (t) runOut.push({ kind: 'text', value: t });
          } else if (rc.name === 'w:br' || rc.name === 'w:cr') {
            runOut.push({ kind: 'break' });
          } else if (rc.name === 'w:tab') {
            runOut.push({ kind: 'text', value: '\t' });
          } else if (rc.name === 'w:drawing' || rc.name === 'w:pict') {
            const id = registerDrawing(rc, state);
            if (id) runOut.push({ kind: 'image', id });
          }
        }
        // group consecutive runs sharing the same emphasis
        for (const r of runOut) {
          if (r.kind === 'break') targetArray.push(inlineBreak());
          else if (r.kind === 'image') targetArray.push({ type: 'image', resource_id: r.id, alt: '', title: null });
          else {
            let node = inlineText(r.value);
            if (em) node = inlineEm([node]);
            if (strong) node = inlineStrong([node]);
            targetArray.push(node);
          }
        }
      } else if (child.name === 'w:hyperlink') {
        // Reconstruct the link from the relationship table; if the target is
        // missing, keep the text but record the loss explicitly (never silent).
        const rid = attr(child, 'r:id');
        const href = rid ? state.rels.get(rid) : null;
        const kids = [];
        walkRuns(child, style, kids);
        if (href) targetArray.push(inlineLink(href, kids));
        else {
          targetArray.push(...kids);
          state.lossy.push(lossy('lossy_conversion', ['links'], `hyperlink r:id=${rid ?? '?'} has no resolvable target`));
        }
      } else if (child.name === 'w:ins' || child.name === 'w:smartTag') {
        walkRuns(child, style, targetArray);
      }
    }
  };
  walkRuns(p, {});
  // merge adjacent unformatted text
  const merged = [];
  for (const inl of out) {
    const prev = merged[merged.length - 1];
    if (inl.type === 'text' && prev && prev.type === 'text') prev.value += inl.value;
    else merged.push(inl);
  }
  return merged;
}

function registerDrawing(drawing, state) {
  const blips = findAll(drawing, 'a:blip');
  for (const blip of blips) {
    const rid = attr(blip, 'r:embed');
    const target = state.rels.get(rid);
    if (!target) continue;
    const entry = state.media.get(`word/${target.replace(/^\.\//, '')}`) ?? state.media.get(target.replace(/^\.\//, ''));
    if (!entry) {
      state.lossy.push(lossy('lossy_conversion', ['missing_images'], target));
      continue;
    }
    const mediaType = guessImageType(target);
    const res = makeResource({ data: entry, mediaType, filename: target.split('/').pop() });
    insertResource(state.resources, res);
    return res.id;
  }
  return null;
}

function guessImageType(p) {
  const ext = String(p).toLowerCase().split('.').pop();
  return ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', emf: 'image/emf', wmf: 'image/wmf', svg: 'image/svg+xml' })[ext] ?? 'application/octet-stream';
}

function convertTable(tbl, state, ctx) {
  const rows = [];
  for (const tr of findAll(tbl, 'w:tr')) {
    const cells = [];
    for (const tc of tr.children.filter((c) => c.name === 'w:tc')) {
      const ps = tc.children.filter((c) => c.name === 'w:p');
      const text = ps.map((p) => inlineToText(convertRuns(p, state))).join(' ').trim();
      cells.push(text);
    }
    if (cells.length) rows.push(cells);
  }
  const header = rows.shift() ?? [];
  return table(header, rows);
}

function convertSection(sectPr) {
  const pgSz = firstChild(sectPr, 'w:pgSz');
  const pgMar = firstChild(sectPr, 'w:pgMar');
  const tw = (v, d) => (v == null ? d : Number(v) / 20); // twips -> pt
  return pageLayout({
    page_size: {
      width: tw(attr(pgSz, 'w:w'), 595),
      height: tw(attr(pgSz, 'w:h'), 842),
      unit: 'pt',
    },
    margins: {
      top: tw(attr(pgMar, 'w:top'), 72),
      right: tw(attr(pgMar, 'w:right'), 72),
      bottom: tw(attr(pgMar, 'w:bottom'), 72),
      left: tw(attr(pgMar, 'w:left'), 72),
      unit: 'pt',
    },
    orientation: attr(pgSz, 'w:orient') === 'landscape' ? 'landscape' : 'portrait',
  });
}

// ---------------------------------------------------------------------------
// DOCX renderer (native, level 1)
// ---------------------------------------------------------------------------

const DOCX_CONTENT_TYPES_HEAD = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>`;

const DOCX_ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`;

export function createDocxRenderer() {
  return {
    kind: 'native',
    render(ctx) {
      const { ir } = ctx;
      const state = { rels: [], media: [], nextRid: 1, nextImage: 1, imageExts: new Set(), ir };
      const body = [];
      let sectPr = '';
      ctx.report(0, ir.root.length);
      ir.root.forEach((node, idx) => {
        if (idx % 10 === 0) { ctx.report(idx, ir.root.length); ctx.check(); }
        if (node.type === 'page_layout') {
          sectPr = docxSectPr(node);
          return;
        }
        body.push(...blockToDocx(node, state, ctx));
      });
      if (!sectPr) sectPr = docxSectPr(pageLayout({}));
      body.push(sectPr);

      const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
<w:body>
${body.join('\n')}
</w:body>
</w:document>`;

      const contentTypes = DOCX_CONTENT_TYPES_HEAD + '\n' +
        [...state.imageExts].map((ext) => `<Default Extension="${ext}" ContentType="${ext === 'jpg' ? 'image/jpeg' : `image/${ext}`}"/>`).join('\n') +
        (state.imageExts.size ? '\n' : '') + '</Types>';

      const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
${state.rels.map((r) => `<Relationship Id="${r.id}" Type="${r.type}" Target="${escapeXml(r.target)}"${r.external ? ' TargetMode="External"' : ''}/>`).join('\n')}
</Relationships>`;

      const core = docxCoreProps(ir.meta);

      const files = [
        { name: '[Content_Types].xml', data: contentTypes },
        { name: '_rels/.rels', data: DOCX_ROOT_RELS },
        { name: 'docProps/core.xml', data: core },
        { name: 'word/document.xml', data: documentXml },
        { name: 'word/_rels/document.xml.rels', data: relsXml },
        ...state.media,
      ];
      ctx.report(ir.root.length, ir.root.length);
      return writeZip(files);
    },
  };
}

function docxCoreProps(meta) {
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const author = (meta.authors && meta.authors[0]) || '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<dc:title>${escapeXml(meta.title ?? '')}</dc:title>
<dc:creator>${escapeXml(author)}</dc:creator>
<cp:lastModifiedBy>${escapeXml(author)}</cp:lastModifiedBy>
<dcterms:created xsi:type="dcterms:W3CDTF">${meta.created ?? now}</dcterms:created>
<dcterms:modified xsi:type="dcterms:W3CDTF">${meta.modified ?? now}</dcterms:modified>
</cp:coreProperties>`;
}

function docxSectPr(node) {
  const size = node.page_size ?? { width: 595, height: 842 };
  const m = node.margins ?? { top: 72, right: 72, bottom: 72, left: 72 };
  const tw = (pt) => Math.round(Number(pt ?? 72) * 20);
  const landscape = node.orientation === 'landscape';
  return `<w:sectPr><w:pgSz w:w="${tw(size.width)}" w:h="${tw(size.height)}"${landscape ? ' w:orient="landscape"' : ''}/><w:pgMar w:top="${tw(m.top)}" w:right="${tw(m.right)}" w:bottom="${tw(m.bottom)}" w:left="${tw(m.left)}" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>`;
}

function docxRun(text, { bold = false, italic = false, mono = false } = {}) {
  if (text === '') return '';
  const props = [];
  if (bold) props.push('<w:b/>');
  if (italic) props.push('<w:i/>');
  if (mono) props.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>');
  const rPr = props.length ? `<w:rPr>${props.join('')}</w:rPr>` : '';
  const content = escapeXml(text)
    .replace(/\t/g, '</w:t><w:tab/><w:t xml:space="preserve">')
    .replace(/\r\n?|\n/g, '</w:t><w:br/><w:t xml:space="preserve">');
  return `<w:r>${rPr}<w:t xml:space="preserve">${content}</w:t></w:r>`;
}

function docxInline(inlines, state, style = {}) {
  if (!Array.isArray(inlines)) return '';
  return inlines.map((inl) => {
    switch (inl.type) {
      case 'text': return docxRun(inl.value ?? '', style);
      case 'code': return docxRun(inl.value ?? '', { ...style, mono: true });
      case 'strong': return docxInline(inl.children, state, { ...style, bold: true });
      case 'em': return docxInline(inl.children, state, { ...style, italic: true });
      case 'break': return '<w:r><w:br/></w:r>';
      case 'link': {
        const id = `rIdLink${state.nextRid++}`;
        state.rels.push({ id, type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink', target: inl.href, external: true });
        return `<w:hyperlink r:id="${id}">${docxInline(inl.children, state, style)}</w:hyperlink>`;
      }
      case 'image': return docxImageRun(inl, state);
      case 'footnote_ref': return docxRun(`[${inl.ref_id}]`, style);
      default: return '';
    }
  }).join('');
}

function docxImageRun(node, state) {
  const res = state.ir?.resources?.find((r) => r.id === node.resource_id);
  if (!res || res.payload?.kind !== 'inline') return docxRun(`[image ${node.resource_id}]`);
  const bytes = Buffer.from(res.payload.data_base64 ?? '', 'base64');
  const ext = (res.media_type?.split('/')[1] ?? 'png').replace('jpeg', 'jpg').replace('svg+xml', 'svg');
  const name = `image${state.nextImage++}.${ext}`;
  state.media.push({ name: `word/media/${name}`, data: bytes });
  state.imageExts.add(ext);
  const rid = `rIdImg${state.nextRid++}`;
  state.rels.push({ id: rid, type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image', target: `media/${name}` });
  const cx = Math.round(Number(node.size?.width ?? 320) * 9525);
  const cy = Math.round(Number(node.size?.height ?? 200) * 9525);
  return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${state.nextImage}" name="${escapeXml(node.alt || name)}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="0" name="${escapeXml(name)}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
}

function docxParagraph(inlines, state, { style = null, indent = 0, prefix = null } = {}) {
  const parts = [];
  if (prefix) parts.push(docxRun(prefix));
  parts.push(docxInline(inlines, state));
  const pPr = [];
  if (style) pPr.push(`<w:pStyle w:val="${style}"/>`);
  if (indent) pPr.push(`<w:ind w:left="${indent}"/>`);
  const propXml = pPr.length ? `<w:pPr>${pPr.join('')}</w:pPr>` : '';
  return `<w:p>${propXml}${parts.join('')}</w:p>`;
}

function blockToDocx(node, state, ctx) {
  switch (node.type) {
    case 'heading':
      return [docxParagraph(node.inlines, state, { style: `Heading${Math.min(6, node.level)}` })];
    case 'paragraph':
      return [docxParagraph(node.inlines, state)];
    case 'quote':
      return node.blocks.flatMap((b) => blockToDocx(b, state, ctx).map((xml) => xml.replace('<w:p>', '<w:p><w:pPr><w:ind w:left="720"/></w:pPr>')));
    case 'list':
      return node.items.map((blocks, idx) => {
        const prefix = node.ordered ? `${idx + 1}. ` : '• ';
        return blocks.map((b, i) => {
          if (b.type === 'paragraph') return docxParagraph(b.inlines, state, { indent: 720, prefix: i === 0 ? prefix : '   ' });
          return blockToDocx(b, state, ctx).join('\n');
        }).join('\n');
      });
    case 'table': {
      const cell = (text) => `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/></w:tcPr><w:p>${docxRun(text)}</w:p></w:tc>`;
      const rows = [];
      if (node.header?.length) rows.push(`<w:tr>${node.header.map((c) => cell(c).replace('<w:p>', '<w:p><w:pPr><w:rPr><w:b/></w:rPr></w:pPr>')).join('')}</w:tr>`);
      for (const r of node.rows ?? []) rows.push(`<w:tr>${r.map(cell).join('')}</w:tr>`);
      const cols = Math.max(node.header?.length ?? 0, ...(node.rows ?? []).map((r) => r.length), 1);
      const grid = Array.from({ length: cols }, () => '<w:gridCol/>').join('');
      return [`<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${rows.join('')}</w:tbl>`];
    }
    case 'image': {
      return [`<w:p>${docxImageRun(node, state)}</w:p>`];
    }
    case 'code_block': {
      const lines = String(node.text).split('\n');
      const runs = lines.map((l, i) => docxRun(l, { mono: true }) + (i < lines.length - 1 ? '<w:r><w:br/></w:r>' : '')).join('');
      return [`<w:p><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F5F5F5"/></w:pPr>${runs}</w:p>`];
    }
    case 'formula':
      ctx.addLossy?.('lossy_conversion', ['equations']);
      return [docxParagraph([{ type: 'text', value: node.latex }], state, { style: null })];
    case 'footnote': {
      ctx.addLossy?.('lossy_conversion', ['footnotes']);
      const text = node.blocks.map((b) => (b.type === 'paragraph' ? inlineToText(b.inlines) : '')).join(' ');
      return [docxParagraph([{ type: 'text', value: `[${node.ref_id}] ${text}` }], state)];
    }
    case 'section_break':
      return ['<w:p><w:r><w:br w:type="page"/></w:r></w:p>'];
    case 'page_layout':
      return [];
    default:
      return [];
  }
}

export { sha256Hex };
