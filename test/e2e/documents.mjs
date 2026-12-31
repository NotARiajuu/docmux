import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readZip, writeZip } from '../../src/util/zip.mjs';
import { makeResource } from '../../src/ir/resource.mjs';
import { makeDocIR, image, paragraph, inlineText, inlineLink } from '../../src/ir/model.mjs';
import { createDocxRenderer } from '../../src/formats/docx.mjs';

const bin = path.resolve(import.meta.dirname, '../../bin/docmux.mjs');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'jz-documents-'));
const temp = path.join(work, 'temp');
fs.mkdirSync(temp);
function run(args, input, status = 0) {
  const result = spawnSync(process.execPath, [bin, '--no-progress', ...args], {
    cwd: work, input, timeout: 15000,
    env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp },
  });
  assert.ok([status].flat().includes(result.status), result.stderr?.toString() || String(result.error));
  assert.deepEqual(fs.readdirSync(temp).filter((n) => n.startsWith('docmux-')), []);
  return result.stdout.toString('utf8');
}
const read = (file) => run(['-i', file, '-f', 'txt', 'pipe:1']).trimEnd();

const original = process.cwd();
try {
  process.chdir(work);
  for (const [name, data, expected] of [
    ['utf8', Buffer.from('\ufeff中文😀\t测试'), '中文😀\t测试'],
    ['le', Buffer.from('\ufeff中文😀', 'utf16le'), '中文😀'],
    ['be', Buffer.from('\ufeff中文😀', 'utf16le').swap16(), '中文😀'],
    ['gbk', Buffer.from('d6d0cec4b2e2cad4', 'hex'), '中文测试'],
  ]) {
    fs.writeFileSync(name + '.txt', data);
    run(['-i', name + '.txt', name + '.docx']);
    assert.equal(read(name + '.docx'), expected);
  }
  assert.equal(run(['-i', 'pipe:0', '-f', 'txt', 'pipe:1'],
    Buffer.from('\ufeff中文', 'utf16le')).trim(), '中文');
  console.log('PASS  Chinese TXT → DOCX, UTF-8/16 LE/BE, GBK and pipe input');

  const rtf = String.raw`{\rtf1\ansi\ansicpg936{\fonttbl{\f0 Arial;}}{\*\generator Ignore;}{\info{\title hidden}}
{\b \'d6\'d0\'ce\'c4}ABC\tab \u20013?{\uc2\u25991\'3f?}{\uc0\u23383}X\par
{\*\ignored {\b hidden}}end\par}`;
  fs.writeFileSync('source.rtf', rtf);
  assert.equal(read('source.rtf'), '中文ABC\t中文字X\n\nend');
  const ir = JSON.parse(run(['-i', 'source.rtf', '-f', 'ir', 'pipe:1']));
  assert.equal(ir.root[0].inlines[0].type, 'strong');
  assert.equal(ir.root[0].inlines[1].type, 'text');
  console.log('PASS  RTF destinations, nested formatting, CP936 and Unicode fallback');

  fs.writeFileSync('report.md', '# 季度报告😀\n\n- 第一项\n- 第二项\n\n|月份|收入|\n|---|---|\n|一月|1200|\n|二月|900|\n');
  run(['-i', 'report.md', '季度报告.rtf']);
  assert.ok(fs.readFileSync('季度报告.rtf').every((byte) => byte < 128));
  run(['-i', '季度报告.rtf', '季度报告.docx']);
  const report = read('季度报告.docx');
  for (const s of ['季度报告😀', '第一项', '第二项', '月份\t收入', '一月\t1200', '二月\t900']) {
    assert.ok(report.includes(s), report);
  }
  console.log('PASS  Markdown → ASCII-safe RTF → DOCX retains lists, tables and emoji');

  const resources = ['a', 'b'].map((data) => makeResource({ data, mediaType: 'image/png' }));
  const link = inlineLink('https://example.com/?a=1&b=2', [inlineText('URL')]);
  const doc = createDocxRenderer().render({
    ir: makeDocIR({ resources, root: [...resources.map((r) => image(r.id)), paragraph([link])] }),
    check() {}, report() {},
  });
  const zip = readZip(doc);
  const rels = zip.get('word/_rels/document.xml.rels').toString();
  assert.equal(zip.get('word/media/image1.png').toString(), 'a');
  assert.equal(zip.get('word/media/image2.png').toString(), 'b');
  assert.equal(new Set([...rels.matchAll(/Id="([^"]+)"/g)].map((m) => m[1])).size, 3);
  assert.equal((rels.match(/TargetMode="External"/g) ?? []).length, 1);
  console.log('PASS  DOCX image names, relationship IDs and external link mode');

  // LibreOffice can explicitly turn off numbering on an outline paragraph.
  const noList = '<w:numPr><w:numId w:val="0"/></w:numPr>';
  fs.writeFileSync('outline.docx', writeZip([{ name: 'word/document.xml',
    data: '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      '<w:p><w:pPr>' + noList + '<w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>标题</w:t></w:r></w:p>' +
      '<w:p><w:pPr>' + noList + '</w:pPr><w:r><w:rPr><w:b w:val="0"/></w:rPr>' +
      '<w:t>正文</w:t></w:r></w:p></w:body></w:document>' }]));
  const outline = JSON.parse(run(['-i', 'outline.docx', '-f', 'ir', 'pipe:1']));
  assert.deepEqual(outline.root.map((b) => b.type), ['heading', 'paragraph']);
  assert.equal(outline.root[0].level, 1);
  assert.equal(outline.root[1].inlines[0].type, 'text');
  console.log('PASS  DOCX outline, disabled numbering and disabled bold');

  fs.writeFileSync('old.rtf', 'untouched');
  fs.writeFileSync('link.md', '[example](https://example.com)');
  run(['--strict-lossy', '-i', 'link.md', 'old.rtf'], undefined, 8);
  fs.writeFileSync('truncated.rtf', '{\\rtf1 broken');
  run(['-i', 'truncated.rtf', '-f', 'txt', 'old.rtf'], undefined, 4);
  assert.equal(fs.readFileSync('old.rtf', 'utf8'), 'untouched');
  fs.mkdirSync('blocked.txt');
  run(['-i', 'source.rtf', 'blocked.txt'], undefined, [6, 7]);
  assert.ok(fs.statSync('blocked.txt').isDirectory());
  assert.equal(fs.readdirSync(work).some((f) => f.startsWith('.docmux-')), false);
  console.log('PASS  strict loss, malformed RTF and failed writes leave no partial files');
} finally {
  process.chdir(original);
  fs.rmSync(work, { recursive: true, force: true });
}
