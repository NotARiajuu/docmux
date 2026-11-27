/**
 * ConverterRegistry — the only extension point. Adding a format means
 * registering a Parser and/or a Renderer; the engine core is untouched.
 *
 * A parser/renderer is either:
 *   { kind: 'native', parse/render }                    -> status "native"
 *   { kind: 'backend', backend: 'libreoffice', ... }    -> status "backend:libreoffice"
 * and may be unavailable at runtime (missing binary/library) -> "unsupported"
 * with an explicit `reason`. Nothing ever silently degrades.
 */

export const FORMATS = [
  {
    name: 'markdown',
    aliases: ['md', 'mdown'],
    extensions: ['.md', '.markdown', '.mdown'],
    features: ['headings', 'lists', 'tables', 'code_blocks', 'images', 'links', 'footnotes', 'quotes'],
    lossyFields: ['inline_html', 'html_blocks', 'raw_markdown', 'reference_links'],
  },
  {
    name: 'html',
    aliases: ['htm'],
    extensions: ['.html', '.htm'],
    features: ['headings', 'lists', 'tables', 'code_blocks', 'images', 'links', 'styles'],
    lossyFields: ['scripts', 'styles', 'forms', 'embeds'],
  },
  {
    name: 'text',
    aliases: ['txt', 'plain', 'plaintext'],
    extensions: ['.txt', '.text'],
    features: ['paragraphs'],
    lossyFields: [],
  },
  {
    name: 'json',
    aliases: [],
    extensions: ['.json'],
    features: ['structure'],
    lossyFields: [],
  },
  {
    name: 'xml',
    aliases: [],
    extensions: ['.xml'],
    features: ['structure'],
    lossyFields: [],
  },
  {
    name: 'docx',
    aliases: [],
    extensions: ['.docx'],
    features: ['headings', 'lists', 'tables', 'images', 'footnotes', 'page_layout'],
    lossyFields: ['headers_footers', 'styles', 'comments', 'track_changes', 'equations'],
  },
  {
    name: 'odt',
    aliases: [],
    extensions: ['.odt'],
    features: ['headings', 'lists', 'tables', 'images', 'footnotes', 'columns'],
    lossyFields: ['columns', 'styles', 'frames', 'notes'],
  },
  {
    name: 'rtf',
    aliases: [],
    extensions: ['.rtf'],
    features: ['headings', 'paragraphs', 'bold', 'italic', 'underline', 'images'],
    lossyFields: ['styles', 'fields', 'objects'],
  },
  {
    name: 'epub',
    aliases: [],
    extensions: ['.epub'],
    features: ['headings', 'lists', 'tables', 'images', 'spine_order'],
    lossyFields: ['css', 'drm', 'navigation'],
  },
  {
    name: 'latex',
    aliases: ['tex'],
    extensions: ['.tex', '.latex'],
    features: ['sections', 'lists', 'math', 'images', 'tables'],
    lossyFields: ['macros', 'packages', 'preamble'],
  },
  {
    name: 'rst',
    aliases: ['restructuredtext'],
    extensions: ['.rst'],
    features: ['headings', 'lists', 'code_blocks', 'images', 'tables'],
    lossyFields: ['directives', 'roles', 'substitutions'],
  },
  {
    name: 'ir',
    aliases: ['docmux'],
    extensions: ['.ir.json'],
    features: ['full_ir'],
    lossyFields: [],
  },
  {
    name: 'pdf',
    aliases: [],
    extensions: ['.pdf'],
    features: ['pages', 'text', 'images'],
    lossyFields: ['vector_graphics', 'forms', 'annotations'],
  },
  {
    name: 'doc',
    aliases: ['docx-binary'],
    extensions: ['.doc'],
    features: ['legacy_binary'],
    lossyFields: ['formatting'],
  },
  {
    name: 'djvu',
    aliases: [],
    extensions: ['.djvu', '.djv'],
    features: ['scanned_pages'],
    lossyFields: ['all_but_text'],
  },
  {
    name: 'wpd',
    aliases: ['wordperfect'],
    extensions: ['.wpd'],
    features: ['legacy_binary'],
    lossyFields: ['formatting'],
  },
  {
    name: 'ofd',
    aliases: [],
    extensions: ['.ofd'],
    features: ['paginated'],
    lossyFields: ['layout'],
  },
  {
    name: 'xps',
    aliases: [],
    extensions: ['.xps'],
    features: ['paginated'],
    lossyFields: ['layout'],
  },
];

const FORMAT_INDEX = new Map();
for (const f of FORMATS) {
  FORMAT_INDEX.set(f.name, f);
  for (const a of f.aliases) FORMAT_INDEX.set(a, f);
}

export function canonicalFormat(name) {
  if (name == null) return null;
  const key = String(name).toLowerCase().replace(/^\./, '');
  return FORMAT_INDEX.get(key)?.name ?? null;
}

export function formatByExtension(path) {
  const lower = String(path).toLowerCase();
  let best = null;
  for (const f of FORMATS) {
    for (const ext of f.extensions) {
      if (lower.endsWith(ext) && (!best || ext.length > best.ext.length)) best = { format: f.name, ext };
    }
  }
  return best?.format ?? null;
}

export class ConverterRegistry {
  constructor() {
    /** @type {Map<string, {parser?: object, renderer?: object}>} */
    this.slots = new Map(FORMATS.map((f) => [f.name, {}]));
  }

  registerParser(format, impl) {
    const name = canonicalFormat(format);
    if (!name) throw new Error(`registry: unknown format "${format}"`);
    this.slots.get(name).parser = impl;
    return this;
  }

  registerRenderer(format, impl) {
    const name = canonicalFormat(format);
    if (!name) throw new Error(`registry: unknown format "${format}"`);
    this.slots.get(name).renderer = impl;
    return this;
  }

  resolveParser(format) {
    const name = canonicalFormat(format);
    if (!name) return null;
    return this.slots.get(name).parser ?? null;
  }

  resolveRenderer(format) {
    const name = canonicalFormat(format);
    if (!name) return null;
    return this.slots.get(name).renderer ?? null;
  }

  static statusOf(slot) {
    if (!slot) return 'unsupported';
    if (slot.available === false) return 'unsupported';
    if (slot.kind === 'native') return 'native';
    if (slot.kind === 'backend') return `backend:${slot.backend}`;
    return 'unsupported';
  }

  static reasonOf(slot) {
    if (!slot) return 'no parser/renderer registered';
    if (slot.available === false) return slot.reason ?? 'backend unavailable';
    if (slot.kind === 'backend' && !slot.tool) return `backend "${slot.backend}" unavailable`;
    return null;
  }

  formatDetails(name) {
    const def = FORMAT_INDEX.get(name);
    const slot = this.slots.get(def.name);
    const parser = slot.parser ?? null;
    const renderer = slot.renderer ?? null;
    return {
      name: def.name,
      aliases: def.aliases,
      extensions: def.extensions,
      features: def.features,
      lossy: def.lossyFields,
      parser: {
        status: ConverterRegistry.statusOf(parser),
        reason: ConverterRegistry.reasonOf(parser),
      },
      renderer: {
        status: ConverterRegistry.statusOf(renderer),
        reason: ConverterRegistry.reasonOf(renderer),
      },
    };
  }

  listFormats() {
    return FORMATS.map((f) => this.formatDetails(f.name));
  }

  capabilities() {
    const formats = this.listFormats();
    const matrix = {};
    for (const from of formats) {
      matrix[from.name] = {};
      for (const to of formats) {
        matrix[from.name][to.name] = canConvert(from, to);
      }
    }
    return { version: 1, formats, matrix };
  }
}

export function canConvert(from, to) {
  if (from.parser.status === 'unsupported') {
    return { can_convert: false, reason: `input format "${from.name}" has no available parser (${from.parser.reason})` };
  }
  if (to.renderer.status === 'unsupported') {
    return { can_convert: false, reason: `output format "${to.name}" has no available renderer (${to.renderer.reason})` };
  }
  return { can_convert: true };
}
