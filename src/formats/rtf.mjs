import {
  makeDocIR, paragraph, heading, table, inlineText, inlineStrong, inlineEm,
  inlineBreak, inlineToText, lossy,
} from '../ir/model.mjs';

// RTF group state is local. In particular, an ignorable destination (\*)
// must not hide the body following its closing brace.
const destinations = new Set([
  'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'filetbl',
  'header', 'headerl', 'headerr', 'headerf', 'footer', 'footerl', 'footerr',
  'footerf', 'fldinst', 'listtable', 'listoverridetable', 'generator', 'xmlnstbl',
  'themedata', 'datastore', 'annotation', 'shppict', 'nonshppict', 'shp',
]);
const charControls = new Map(Object.entries({
  tab: '\t', emdash: '—', endash: '–', bullet: '•', lquote: '‘', rquote: '’',
  ldblquote: '“', rdblquote: '”', enspace: ' ', emspace: ' ', '~': '\u00a0',
  '_': '\u2011', '-': '\u00ad', '\\': '\\', '{': '{', '}': '}',
}));
const codePages = new Map([[936, 'gb18030'], [950, 'big5'], [932, 'shift_jis'],
  [949, 'euc-kr'], [65001, 'utf-8']]);

function parseRtf(ctx) {
  // Keep a one-byte view for \binN offsets and combine consecutive \'hh bytes
  // before decoding multibyte text. Older docmux builds emitted raw UTF-8.
  const bytes = ctx.bytes ?? Buffer.from(ctx.text);
  const text = bytes.toString('latin1').replace(/^\xef\xbb\xbf/, '');
  if (!/^\s*\{\\rtf\d/.test(text)) throw new Error('invalid RTF header');
  const root = [], stack = [], losses = new Set();
  const decoders = new Map();
  let state = { bold: false, italic: false, ignore: false, uc: 1, cp: null, level: 0 };
  let skip = 0, current = [], row = [], rows = [], cellParts = [], inTable = false;
  let pending = '', style = '';
  function decode(raw, cp) {
    if (!/[^\x00-\x7f]/.test(raw)) return raw;
    const data = Buffer.from(raw, 'latin1');
    if (!cp) {
      try { return new TextDecoder('utf-8', { fatal: true }).decode(data); }
      catch { cp = 1252; }
    }
    const label = codePages.get(cp) ?? 'windows-' + cp;
    if (!decoders.has(label)) decoders.set(label, new TextDecoder(label));
    return decoders.get(label).decode(data);
  }
  function flushText() {
    if (!pending) return;
    let node = inlineText(pending);
    if (style.includes('i')) node = inlineEm([node]);
    if (style.includes('b')) node = inlineStrong([node]);
    current.push(node);
    pending = '';
  }
  function push(s) {
    const next = (state.bold ? 'b' : '') + (state.italic ? 'i' : '');
    if (next !== style) flushText();
    style = next;
    pending += s;
  }
  function finishTable() {
    if (!rows.length) return;
    root.push(table(rows[0], rows.slice(1)));
    rows = [];
  }
  function finishParagraph() {
    flushText();
    if (!current.length) return;
    if (inTable) cellParts.push(inlineToText(current));
    else {
      finishTable();
      root.push(state.level ? heading(state.level, current) : paragraph(current));
    }
    current = [];
  }
  function finishCell() {
    finishParagraph();
    row.push(cellParts.join('\n'));
    cellParts = [];
  }
  function finishRow() {
    if (current.length || pending || cellParts.length) finishCell();
    if (row.length) rows.push(row);
    row = [];
    inTable = false;
  }

  const control = /\\([A-Za-z]+)(-?\d+)? ?|\\([\s\S])/y;
  const plain = /[^{}\\\r\n]+/y;
  const hexRun = /(?:\\'[0-9a-fA-F]{2})+/y;
  let i = 0, nextReport = 0;
  while (i < text.length) {
    if (i >= nextReport) {
      ctx.check();
      ctx.report(i, text.length);
      nextReport = i + 16384;
    }
    const ch = text[i];
    if (ch === '{' || ch === '}') {
      skip = 0;
      if (ch === '{') stack.push({ ...state });
      else {
        if (!stack.length) throw new Error('unexpected RTF closing brace');
        state = stack.pop();
      }
      i++;
      continue;
    }
    if (ch === '\r' || ch === '\n') { i++; continue; }
    if (ch !== '\\' || text[i + 1] === "'") {
      const hex = ch === '\\';
      const re = hex ? hexRun : plain;
      re.lastIndex = i;
      const match = re.exec(text);
      if (!match) throw new Error('invalid RTF byte at offset ' + i);
      i = re.lastIndex;
      if (state.ignore) continue;
      let raw = hex ? Buffer.from(match[0].replace(/\\'/g, ''), 'hex').toString('latin1') : match[0];
      const count = Math.min(skip, raw.length);
      skip -= count;
      raw = raw.slice(count);
      if (raw) push(decode(raw, state.cp ?? (hex ? 1252 : null)));
      continue;
    }
    control.lastIndex = i;
    const token = control.exec(text);
    if (!token) throw new Error('incomplete RTF control');
    i = control.lastIndex;
    const word = token[1] ?? token[3];
    const arg = token[2] == null ? null : Number(token[2]);
    if (word === 'bin' && arg > 0) i += arg;
    if (state.ignore) continue;
    if (skip > 0) { skip--; continue; }
    if (word === '*' || destinations.has(word)) {
      state.ignore = true;
      if (word === 'pict' || word === 'object') losses.add('embedded_objects');
      continue;
    }
    if (charControls.has(word)) { push(charControls.get(word)); continue; }
    switch (word) {
      case 'ansicpg': state.cp = arg; break;
      case 'uc': state.uc = Math.max(0, arg ?? 1); break;
      case 'u':
        if (arg != null) { push(String.fromCharCode(arg & 0xffff)); skip = state.uc; }
        break;
      case 'plain': state.bold = state.italic = false; break;
      case 'b': state.bold = arg !== 0; break;
      case 'i': state.italic = arg !== 0; break;
      case 'pard': state.level = 0; break;
      case 'outlinelevel': state.level = arg != null && arg >= 0 && arg < 6 ? arg + 1 : 0; break;
      case 'par': case 'sect': case 'page': finishParagraph(); break;
      case 'line': case 'softline': flushText(); current.push(inlineBreak()); break;
      case 'trowd': case 'intbl':
        if (!inTable) { finishParagraph(); inTable = true; }
        break;
      case 'cell': inTable = true; finishCell(); break;
      case 'row': finishRow(); break;
    }
  }
  if (stack.length) throw new Error('incomplete RTF group');
  if (inTable) finishRow();
  finishTable();
  finishParagraph();
  if (!root.length) losses.add('empty_body');
  ctx.report(text.length, text.length);
  return makeDocIR({ root, source_format: 'rtf',
    lossy: losses.size ? [lossy('lossy_conversion', [...losses])] : [] });
}

export function createRtfParser() {
  return { kind: 'native', parse: parseRtf };
}

// RTF \uN uses signed UTF-16 units, including both halves of a surrogate pair.
function escapeRtf(value) {
  return String(value).replace(/\r\n?/g, '\n').replace(/[\\{}]|[^\x20-\x7e]/g, (ch) => {
    if (ch === '\n') return '\\line ';
    if (ch === '\t') return '\\tab ';
    const n = ch.charCodeAt(0);
    if (n < 128 && n >= 32) return '\\' + ch;
    return '\\u' + (n >= 32768 ? n - 65536 : n) + '?';
  });
}

function renderRtf(ctx) {
  const out = ['{\\rtf1\\ansi\\ansicpg1252\\uc1\\deff0{\\fonttbl{\\f0 Arial;}{\\f1 Consolas;}}'];
  const losses = new Set();
  function inlines(nodes) {
    return nodes.map((n) => {
      switch (n.type) {
        case 'text': return escapeRtf(n.value);
        case 'strong': return '{\\b ' + inlines(n.children) + '}';
        case 'em': return '{\\i ' + inlines(n.children) + '}';
        case 'code': return '{\\f1 ' + escapeRtf(n.value) + '}';
        case 'link': losses.add('links'); return inlines(n.children);
        case 'break': return '\\line ';
        case 'image': losses.add('images'); return escapeRtf(n.alt || '[image]');
        default: losses.add(n.type); return '';
      }
    }).join('');
  }
  function block(n, prefix = '') {
    ctx.check();
    const para = (s, props = '') => out.push('\\pard\\plain' + props + ' ' + escapeRtf(prefix) + s + '\\par');
    switch (n.type) {
      case 'heading': para(inlines(n.inlines), '\\outlinelevel' + (n.level - 1) + '\\b'); break;
      case 'paragraph': para(inlines(n.inlines)); break;
      case 'code_block': para(escapeRtf(n.text), '\\f1'); break;
      case 'formula': losses.add('equations'); para(escapeRtf(n.latex)); break;
      case 'image': para(inlines([n])); break;
      case 'section_break': out.push('\\page'); break;
      case 'quote': case 'footnote': n.blocks.forEach((b) => block(b, '> ')); break;
      case 'list':
        n.items.forEach((item, idx) => item.forEach((b, k) =>
          block(b, k ? '  ' : n.ordered ? (idx + 1) + '. ' : '• ')));
        break;
      case 'table': {
        const rows = n.header.length ? [n.header, ...n.rows] : n.rows;
        for (const cells of rows) {
          ctx.check();
          if (!cells.length) continue;
          const width = Math.floor(9000 / cells.length);
          out.push('\\trowd' + cells.map((_, j) => '\\cellx' + (width * (j + 1))).join(''));
          for (const cell of cells) out.push('\\pard\\plain\\intbl ' + escapeRtf(cell) + '\\cell');
          out.push('\\row');
        }
        break;
      }
      case 'page_layout': break;
      default: losses.add(n.type);
    }
  }
  ctx.ir.root.forEach((node, idx) => {
    if (idx % 32 === 0) ctx.report(idx, ctx.ir.root.length);
    block(node);
  });
  if (losses.size) ctx.addLossy('lossy_conversion', [...losses]);
  out.push('}');
  return out.join('\n') + '\n';
}

export function createRtfRenderer() {
  return { kind: 'native', render: renderRtf };
}
