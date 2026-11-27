import path from 'node:path';
import {
  makeDocIR, paragraph, heading, lossy, inlineToText,
} from '../ir/model.mjs';
import { readZip, writeZip } from '../util/zip.mjs';
import { parseXml, findAll, attr, textContent } from '../util/xml.mjs';
import { htmlToBlocks } from './html.mjs';

/**
 * EPUB parser/renderer (native, level 1).
 * Parse: container.xml → OPF manifest/spine → each XHTML document → IR.
 * Render: a minimal but valid EPUB 3 package (single content document).
 */
export function createEpubParser() {
  return {
    kind: 'native',
    parse(ctx) {
      let zip;
      try {
        zip = readZip(ctx.bytes);
      } catch (err) {
        throw new Error(`not a valid EPUB/ZIP package: ${err.message}`);
      }
      const container = zip.get('META-INF/container.xml');
      if (!container) throw new Error('missing META-INF/container.xml — not an EPUB');
      const containerDoc = parseXml(container.toString('utf8'));
      const rootfile = findAll(containerDoc, 'rootfile')[0];
      const opfPath = attr(rootfile, 'full-path');
      const opf = opfPath ? zip.get(opfPath) : null;
      if (!opf) throw new Error('cannot locate OPF package document');

      const opfDoc = parseXml(opf.toString('utf8'));
      const manifest = new Map();
      for (const item of findAll(opfDoc, 'item')) {
        manifest.set(attr(item, 'id'), {
          href: attr(item, 'href'),
          mediaType: attr(item, 'media-type'),
          properties: attr(item, 'properties') ?? '',
        });
      }
      const spine = findAll(opfDoc, 'itemref').map((ir) => attr(ir, 'idref'));
      const opfDir = path.posix.dirname(opfPath);

      const root = [];
      const resources = [];
      const lossyRecords = [];
      let title = null;

      const metaTitle = findAll(opfDoc, 'dc:title')[0];
      if (metaTitle) title = textContent(metaTitle).trim() || null;

      // Embedded fonts / css are not needed for IR but images referenced by
      // href are resolved relative to the content document.
      for (const id of spine) {
        const item = manifest.get(id);
        if (!item) continue;
        if (!/xhtml|html/.test(item.mediaType ?? '')) continue;
        const entry = zip.get(path.posix.join(opfDir, item.href));
        if (!entry) { lossyRecords.push(lossy('lossy_conversion', ['missing_spine_item'], item.href)); continue; }
        const sub = htmlToBlocks(entry.toString('utf8'));
        root.push(...sub.root);
        // merge resources (html helper already dedupes within one document)
        for (const r of sub.resources) {
          if (!resources.some((x) => x.hash === r.hash)) resources.push(r);
        }
        lossyRecords.push(...sub.lossy);
        ctx.check();
      }
      ctx.report(1, 1);
      return makeDocIR({ root, resources, meta: { title }, source_format: 'epub', lossy: lossyRecords });
    },
  };
}

export function createEpubRenderer() {
  return {
    kind: 'native',
    render(ctx) {
      const { ir } = ctx;
      const body = [];
      for (const node of ir.root) {
        switch (node.type) {
          case 'heading': {
            const l = Math.min(6, Math.max(1, node.level));
            body.push(`<h${l}>${esc(inlineToText(node.inlines))}</h${l}>`);
            break;
          }
          case 'paragraph':
            body.push(`<p>${esc(inlineToText(node.inlines))}</p>`);
            break;
          case 'code_block':
            body.push(`<pre><code>${esc(node.text)}</code></pre>`);
            break;
          case 'section_break':
            body.push('<hr/>');
            break;
          default:
            break;
        }
      }
      const title = ir.meta.title ?? 'docmux export';
      const xhtml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>${esc(title)}</title><meta charset="utf-8"/></head>
<body>
${body.join('\n')}
</body>
</html>
`;
      const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>${esc(title)}</dc:title>
    <dc:language>${esc(ir.meta.language ?? 'en')}</dc:language>
    <dc:identifier id="bookid">urn:uuid:${'0'.repeat(8)}-0000-4000-8000-000000000000</dc:identifier>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="chapter1" href="chapter1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="chapter1"/>
  </spine>
</package>
`;
      const nav = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Contents</title></head>
<body><nav epub:type="toc"><ol><li><a href="chapter1.xhtml">${esc(title)}</a></li></ol></nav></body>
</html>
`;
      const container = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>
`;
      ctx.report(1, 1);
      return writeZip([
        { name: 'mimetype', data: 'application/epub+zip', method: 0 },
        { name: 'META-INF/container.xml', data: container },
        { name: 'content.opf', data: opf },
        { name: 'nav.xhtml', data: nav },
        { name: 'chapter1.xhtml', data: xhtml },
      ]);
    },
  };
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
