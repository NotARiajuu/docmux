/**
 * Minimal, dependency-free XML reader. Produces a lightweight DOM:
 *   { name: 'w:p', attrs: { 'w:val': 'Heading1' }, children: [...], text: '...' }
 *
 * It is intentionally not a validating parser: it tolerates unknown entities,
 * unbalanced optional tags and mixed content, which is what docx/odt/epub
 * producers actually emit.
 */

const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
};

export function decodeEntities(s) {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, body) ? ENTITIES[body] : m;
  });
}

export function escapeXml(s) {
  return String(s)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '\ufffd')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function parseXml(input) {
  const text = String(input);
  let i = 0;
  const n = text.length;

  function parseElement() {
    // assumes text[i] === '<'
    if (text[i] !== '<') throw new Error(`xml: expected '<' at ${i}`);
    i++;
    if (text[i] === '/') throw new Error(`xml: unexpected closing tag at ${i}`);
    const nameStart = i;
    while (i < n && !/[\s/>]/.test(text[i])) i++;
    const name = text.slice(nameStart, i);
    const attrs = {};
    let selfClosing = false;

    for (;;) {
      while (i < n && /\s/.test(text[i])) i++;
      if (i >= n) throw new Error(`xml: unexpected EOF inside <${name}>`);
      if (text[i] === '/') {
        // '/>'
        i++;
        if (text[i] !== '>') throw new Error(`xml: expected '>' after '/' in <${name}>`);
        i++;
        selfClosing = true;
        break;
      }
      if (text[i] === '>') {
        i++;
        break;
      }
      // attribute name
      const aStart = i;
      while (i < n && !/[\s=/>]/.test(text[i])) i++;
      const aName = text.slice(aStart, i);
      while (i < n && /\s/.test(text[i])) i++;
      let value = '';
      if (text[i] === '=') {
        i++;
        while (i < n && /\s/.test(text[i])) i++;
        const q = text[i];
        if (q === '"' || q === "'") {
          i++;
          const vStart = i;
          while (i < n && text[i] !== q) i++;
          value = decodeEntities(text.slice(vStart, i));
          i++; // closing quote
        } else {
          const vStart = i;
          while (i < n && !/[\s>]/.test(text[i])) i++;
          value = decodeEntities(text.slice(vStart, i));
        }
      }
      if (aName) attrs[aName] = value;
    }

    const node = { name, attrs, children: [], text: '' };
    if (selfClosing) return node;

    // content
    let chunkStart = i;
    const flushText = (end) => {
      if (end > chunkStart) {
        const raw = text.slice(chunkStart, end);
        if (raw) {
          const decoded = decodeEntities(raw);
          node.text += decoded;
          // keep character data in document order so textContent() interleaves
          // correctly with child elements (ODT/HTML mixed content)
          node.children.push({ name: '#text', attrs: {}, children: [], text: decoded });
        }
      }
    };

    for (;;) {
      if (i >= n) throw new Error(`xml: unclosed <${name}>`);
      if (text[i] === '<') {
        flushText(i);
        if (text.startsWith('</', i)) {
          const end = text.indexOf('>', i);
          if (end < 0) throw new Error(`xml: unterminated closing tag for <${name}>`);
          i = end + 1;
          return node;
        }
        if (text.startsWith('<!--', i)) {
          const end = text.indexOf('-->', i + 4);
          i = end < 0 ? n : end + 3;
          chunkStart = i;
          continue;
        }
        if (text.startsWith('<![CDATA[', i)) {
          const end = text.indexOf(']]>', i + 9);
          const endPos = end < 0 ? n : end;
          const cdata = text.slice(i + 9, endPos);
          node.text += cdata;
          node.children.push({ name: '#text', attrs: {}, children: [], text: cdata });
          i = end < 0 ? n : end + 3;
          chunkStart = i;
          continue;
        }
        if (text.startsWith('<?', i)) {
          const end = text.indexOf('?>', i + 2);
          i = end < 0 ? n : end + 2;
          chunkStart = i;
          continue;
        }
        if (text.startsWith('<!', i)) {
          // doctype / internal subset: skip to matching '>' (no nesting in practice)
          const end = text.indexOf('>', i);
          i = end < 0 ? n : end + 1;
          chunkStart = i;
          continue;
        }
        const child = parseElement();
        node.children.push(child);
        chunkStart = i;
        continue;
      }
      i++;
    }
  }

  let pos = 0;
  // strip byte-order mark
  if (text.charCodeAt(0) === 0xfeff) pos = 1;
  // skip prolog/comments before the root
  for (;;) {
    while (pos < n && /\s/.test(text[pos])) pos++;
    if (text.startsWith('<?', pos)) {
      const end = text.indexOf('?>', pos + 2);
      pos = end < 0 ? n : end + 2;
      continue;
    }
    if (text.startsWith('<!--', pos)) {
      const end = text.indexOf('-->', pos + 4);
      pos = end < 0 ? n : end + 3;
      continue;
    }
    if (text.startsWith('<!', pos)) {
      const end = text.indexOf('>', pos);
      pos = end < 0 ? n : end + 1;
      continue;
    }
    break;
  }
  i = pos;
  if (i >= n || text[i] !== '<') throw new Error('xml: no root element');
  const root = parseElement();
  return root;
}

export function findChildren(node, name) {
  if (!node) return [];
  return node.children.filter((c) => c.name === name);
}
export function firstChild(node, name) {
  if (!node) return null;
  return node.children.find((c) => c.name === name) ?? null;
}
export function findAll(node, name, acc = []) {
  for (const c of node.children) {
    if (c.name === name) acc.push(c);
    findAll(c, name, acc);
  }
  return acc;
}
export function firstDescendant(node, name) {
  for (const c of node.children) {
    if (c.name === name) return c;
    const found = firstDescendant(c, name);
    if (found) return found;
  }
  return null;
}
export function attr(node, name, fallback = null) {
  if (!node || !node.attrs) return fallback;
  return Object.prototype.hasOwnProperty.call(node.attrs, name) ? node.attrs[name] : fallback;
}
/** Text of this element and all descendants (document order). */
export function textContent(node) {
  if (!node) return '';
  if (!node.children || node.children.length === 0) return node.text ?? '';
  let out = '';
  for (const c of node.children) {
    out += c.name === '#text' ? c.text : textContent(c);
  }
  return out;
}
