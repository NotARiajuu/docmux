/**
 * DocumentIR — the single intermediate representation every parser produces
 * and every renderer consumes. No format-to-format shortcuts are allowed.
 *
 * Shape (wire format, see ir/serde.mjs):
 *   { version, meta, resources, root, source_format, lossy }
 */

export const IR_VERSION = 1;

export const NODE_TYPES = Object.freeze([
  'paragraph',
  'heading',
  'list',
  'table',
  'image',
  'code_block',
  'formula',
  'footnote',
  'section_break',
  'page_layout',
  'quote',
]);

export const INLINE_TYPES = Object.freeze(['text', 'strong', 'em', 'code', 'link', 'break', 'image']);

export function inlineText(value) {
  return { type: 'text', value: String(value ?? '') };
}
export function inlineStrong(children) {
  return { type: 'strong', children };
}
export function inlineEm(children) {
  return { type: 'em', children };
}
export function inlineCode(value) {
  return { type: 'code', value: String(value ?? '') };
}
export function inlineLink(href, children) {
  return { type: 'link', href: String(href ?? ''), children };
}
export function inlineBreak() {
  return { type: 'break' };
}

export function makeDocIR(fields = {}) {
  const ir = {
    version: IR_VERSION,
    meta: normalizeMeta(fields.meta ?? {}),
    resources: Array.isArray(fields.resources) ? fields.resources : [],
    root: Array.isArray(fields.root) ? fields.root : [],
    source_format: String(fields.source_format ?? 'unknown'),
    lossy: Array.isArray(fields.lossy) ? fields.lossy : [],
  };
  return ir;
}

export function normalizeMeta(meta = {}) {
  return {
    title: meta.title ?? null,
    authors: Array.isArray(meta.authors) ? meta.authors.map(String) : [],
    language: meta.language ?? null,
    encoding: meta.encoding ?? 'utf-8',
    created: meta.created ?? null,
    modified: meta.modified ?? null,
    keywords: Array.isArray(meta.keywords) ? meta.keywords.map(String) : [],
    extra: meta.extra && typeof meta.extra === 'object' ? { ...meta.extra } : {},
  };
}

/** A lossy record: information dropped while parsing or rendering. */
export function lossy(code, fields, detail = null) {
  return { code, fields: [...new Set(fields)].sort(), detail };
}

export function addLossy(ir, code, fields, detail = null) {
  ir.lossy.push(lossy(code, fields, detail));
  return ir;
}

/** Merge duplicate lossy records (same code) into one with the union of fields. */
export function dedupeLossy(records) {
  const byCode = new Map();
  for (const r of records) {
    const prev = byCode.get(r.code);
    if (prev) {
      prev.fields = [...new Set([...prev.fields, ...r.fields])].sort();
      if (r.detail && !prev.detail) prev.detail = r.detail;
    } else {
      byCode.set(r.code, { code: r.code, fields: [...new Set(r.fields)].sort(), detail: r.detail ?? null });
    }
  }
  return [...byCode.values()].sort((a, b) => a.code.localeCompare(b.code));
}

// ---------------------------------------------------------------------------
// Block constructors
// ---------------------------------------------------------------------------

export function paragraph(inlines = []) {
  return { type: 'paragraph', inlines };
}

export function heading(level, inlines = []) {
  const n = Number(level);
  if (!Number.isInteger(n) || n < 1 || n > 6) {
    throw new Error(`heading level must be an integer in 1..=6, got ${level}`);
  }
  return { type: 'heading', level: n, inlines };
}

export function list(ordered, items) {
  return { type: 'list', ordered: Boolean(ordered), items: items.map((blocks) => (Array.isArray(blocks) ? blocks : [blocks])) };
}

export function table(header, rows, caption = null) {
  return { type: 'table', header: (header ?? []).map(String), rows: (rows ?? []).map((r) => r.map(String)), caption };
}

export function image(resourceId, alt = '', title = null, size = null) {
  const node = { type: 'image', resource_id: resourceId, alt, title };
  if (size) node.size = size;
  return node;
}

export function codeBlock(text, language = '') {
  return { type: 'code_block', language: String(language ?? ''), text: String(text ?? '') };
}

export function formula(latex, display = false) {
  return { type: 'formula', latex: String(latex ?? ''), display: Boolean(display) };
}

export function footnote(refId, blocks) {
  return { type: 'footnote', ref_id: String(refId), blocks: Array.isArray(blocks) ? blocks : [blocks] };
}

export function sectionBreak() {
  return { type: 'section_break' };
}

export function pageLayout(opts = {}) {
  const pageSize = opts.page_size ?? { width: 595, height: 842, unit: 'pt' };
  const margins = opts.margins ?? { top: 72, right: 72, bottom: 72, left: 72, unit: 'pt' };
  return { type: 'page_layout', page_size: pageSize, margins, orientation: opts.orientation ?? 'portrait' };
}

export function quote(blocks) {
  return { type: 'quote', blocks: Array.isArray(blocks) ? blocks : [blocks] };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Structural validation used on the *parse* boundary. Throws a plain Error
 * with a precise path; callers wrap it into a DocError('parse_error').
 */
export function validateIR(ir, path = '$') {
  if (!ir || typeof ir !== 'object') throw new Error(`${path}: IR must be an object`);
  if (ir.version !== IR_VERSION) throw new Error(`${path}.version: expected ${IR_VERSION}, got ${ir.version}`);
  if (!ir.meta || typeof ir.meta !== 'object') throw new Error(`${path}.meta: missing`);
  if (!Array.isArray(ir.root)) throw new Error(`${path}.root: must be an array`);
  if (!Array.isArray(ir.resources)) throw new Error(`${path}.resources: must be an array`);
  ir.root.forEach((n, i) => validateNode(n, `${path}.root[${i}]`));
  return true;
}

export function validateNode(n, path = '$') {
  if (!n || typeof n !== 'object') throw new Error(`${path}: node must be an object`);
  if (!NODE_TYPES.includes(n.type)) throw new Error(`${path}.type: unknown node type "${n.type}"`);
  switch (n.type) {
    case 'paragraph':
      validateInlines(n.inlines, `${path}.inlines`);
      break;
    case 'heading':
      if (!Number.isInteger(n.level) || n.level < 1 || n.level > 6) {
        throw new Error(`${path}.level: must be 1..=6, got ${n.level}`);
      }
      validateInlines(n.inlines, `${path}.inlines`);
      break;
    case 'list':
      if (!Array.isArray(n.items)) throw new Error(`${path}.items: must be an array`);
      n.items.forEach((item, i) => item.forEach((b, j) => validateNode(b, `${path}.items[${i}][${j}]`)));
      break;
    case 'table':
      if (!Array.isArray(n.header)) throw new Error(`${path}.header: must be an array`);
      if (!Array.isArray(n.rows)) throw new Error(`${path}.rows: must be an array`);
      break;
    case 'image':
      if (!n.resource_id) throw new Error(`${path}.resource_id: required`);
      break;
    case 'code_block':
      if (typeof n.text !== 'string') throw new Error(`${path}.text: must be a string`);
      break;
    case 'formula':
      if (typeof n.latex !== 'string') throw new Error(`${path}.latex: must be a string`);
      break;
    case 'footnote':
      n.blocks.forEach((b, i) => validateNode(b, `${path}.blocks[${i}]`));
      break;
    case 'quote':
      n.blocks.forEach((b, i) => validateNode(b, `${path}.blocks[${i}]`));
      break;
    case 'section_break':
    case 'page_layout':
      break;
    default:
      break;
  }
  return true;
}

export function validateInlines(inlines, path) {
  if (!Array.isArray(inlines)) throw new Error(`${path}: must be an array`);
  inlines.forEach((inl, i) => {
    const p = `${path}[${i}]`;
    if (!inl || typeof inl !== 'object') throw new Error(`${p}: inline must be an object`);
    if (!INLINE_TYPES.includes(inl.type)) throw new Error(`${p}.type: unknown inline type "${inl.type}"`);
    if (inl.type === 'strong' || inl.type === 'em' || inl.type === 'link') validateInlines(inl.children, `${p}.children`);
    if (inl.type === 'image' && !inl.resource_id) throw new Error(`${p}.resource_id: required for inline image`);
  });
}

/** Plain-text projection of an inline list (used by text renderers). */
export function inlineToText(inlines) {
  if (!Array.isArray(inlines)) return '';
  return inlines
    .map((inl) => {
      switch (inl.type) {
        case 'text':
        case 'code':
          return inl.value ?? '';
        case 'strong':
        case 'em':
          return inlineToText(inl.children);
        case 'link':
          return inlineToText(inl.children);
        case 'break':
          return '\n';
        default:
          return '';
      }
    })
    .join('');
}
