#!/usr/bin/env node
/**
 * Generates binary fixtures (DOCX / ODT) so the repository stays text-only.
 * Run: node test/fixtures/make-fixtures.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeZip } from '../../src/util/zip.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>`;

const RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`;

const CORE = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
  xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:title>docmux DOCX 示例</dc:title>
  <dc:creator>docmux test</dc:creator>
  <dc:language>zh-CN</dc:language>
</cp:coreProperties>`;

function run(text, { bold = false, italic = false, br = false } = {}) {
  const props = [];
  if (bold) props.push('<w:b/>');
  if (italic) props.push('<w:i/>');
  const rPr = props.length ? `<w:rPr>${props.join('')}</w:rPr>` : '';
  const content = br ? '<w:br/>' : `<w:t xml:space="preserve">${esc(text)}</w:t>`;
  return `<w:r>${rPr}${content}</w:r>`;
}

function p(text, { style = null, bold = false, italic = false } = {}) {
  const pPr = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : '';
  return `<w:p>${pPr}${run(text, { bold, italic })}</w:p>`;
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const DOCUMENT = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${p('docmux DOCX 示例', { style: 'Heading1' })}
    ${p('这是一个由原生 DOCX 解析器读取的段落，包含粗体与斜体。')}
    ${p('第二段：Hub-and-Spoke 架构。', { style: 'Heading2' })}
    <w:tbl>
      <w:tblPr/>
      <w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/></w:tblGrid>
      <w:tr>
        <w:tc><w:p>${run('名称')}</w:p></w:tc>
        <w:tc><w:p>${run('状态')}</w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p>${run('parser')}</w:p></w:tc>
        <w:tc><w:p>${run('native')}</w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p>${run('带粗体的句子', { bold: true })}</w:p>
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
    </w:sectPr>
  </w:body>
</w:document>`;

export function buildDocx({ title = 'docmux DOCX 示例', creator = 'docmux test' } = {}) {
  const core = CORE.replace('<dc:title>docmux DOCX 示例</dc:title>', `<dc:title>${esc(title)}</dc:title>`)
    .replace('<dc:creator>docmux test</dc:creator>', `<dc:creator>${esc(creator)}</dc:creator>`);
  return writeZip([
    { name: '[Content_Types].xml', data: CONTENT_TYPES },
    { name: '_rels/.rels', data: RELS },
    { name: 'docProps/core.xml', data: core },
    { name: 'word/document.xml', data: DOCUMENT },
  ]);
}

function odtInline(text) {
  return `<text:span>${esc(text)}</text:span>`;
}

const ODT_CONTENT = `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content
  xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
  xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"
  xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0"
  xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"
  xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"
  xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"
  xmlns:xlink="http://www.w3.org/1999/xlink">
  <office:body>
    <office:text>
      <text:h text:outline-level="1">docmux ODT 示例</text:h>
      <text:p>普通段落，包含 ${odtInline('行内文本')}。</text:p>
      <text:p text:style-name="TwoColumn">
        <style:paragraph-properties fo:column-count="2"/>
        <text:span>这一段落使用双栏排版，Markdown 无法表达。</text:span>
      </text:p>
      <text:list>
        <text:list-item><text:p>列表项一</text:p></text:list-item>
        <text:list-item><text:p>列表项二</text:p></text:list-item>
      </text:list>
      <table:table>
        <table:table-row>
          <table:table-cell><text:p>列 A</text:p></table:table-cell>
          <table:table-cell><text:p>列 B</text:p></table:table-cell>
        </table:table-row>
        <table:table-row>
          <table:table-cell><text:p>1</text:p></table:table-cell>
          <table:table-cell><text:p>2</text:p></table:table-cell>
        </table:table-row>
      </table:table>
    </office:text>
  </office:body>
</office:document-content>`;

const ODT_MANIFEST = `<?xml version="1.0" encoding="UTF-8"?>
<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">
  <manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/>
  <manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>
</manifest:manifest>`;

export function buildOdt() {
  return writeZip([
    { name: 'mimetype', data: 'application/vnd.oasis.opendocument.text', method: 0 },
    { name: 'META-INF/manifest.xml', data: ODT_MANIFEST },
    { name: 'content.xml', data: ODT_CONTENT },
  ]);
}

export function ensureFixtures() {
  const docxPath = path.join(here, 'sample.docx');
  const variantPath = path.join(here, 'sample-variant.docx');
  const odtPath = path.join(here, 'sample.odt');
  if (!fs.existsSync(docxPath)) fs.writeFileSync(docxPath, buildDocx());
  if (!fs.existsSync(variantPath)) {
    fs.writeFileSync(variantPath, buildDocx({ title: '另一个标题', creator: 'other author' }));
  }
  if (!fs.existsSync(odtPath)) fs.writeFileSync(odtPath, buildOdt());
  return { docxPath, variantPath, odtPath };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const r = ensureFixtures();
  process.stdout.write(`wrote ${r.docxPath}\nwrote ${r.variantPath}\nwrote ${r.odtPath}\n`);
}
