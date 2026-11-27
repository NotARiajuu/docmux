import { DocError } from '../error.mjs';
import { validateIR, makeDocIR, IR_VERSION } from './model.mjs';
import { makeResource } from './resource.mjs';

/**
 * IR wire format (`-f ir`):
 *   UTF-8 JSON, one object:
 *     { version, meta, resources, root, source_format, lossy }
 *
 * Canonicalisation rules (needed for byte-stable round-trip):
 *   - object keys sorted lexicographically, recursively
 *   - arrays keep their order, except `resources`, sorted by content hash
 *   - no insignificant whitespace
 *
 * Resource payload policy (documented in README):
 *   - default `inline`: base64 payload, self-contained, safe through pipes
 *   - `--ir-resources external:<dir>`: write payloads to files and reference them
 */

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = {};
  for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
  return out;
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

/**
 * @param {object} ir DocumentIR
 * @param {{resourceMode?: 'inline'|'external', externalDir?: string, writeFile?: (p:string, b:Buffer)=>void, relativeBase?: string}} [opts]
 */
export function serializeIR(ir, opts = {}) {
  const mode = ir.resources.map((r) => r);
  const resources = mode
    .slice()
    .sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0))
    .map((r) => {
      if (r.payload.kind === 'external' && opts.resourceMode === 'external' && opts.externalDir) {
        return r; // already external; keep as-is
      }
      return r;
    });

  const doc = {
    version: IR_VERSION,
    meta: ir.meta,
    resources,
    root: ir.root,
    source_format: ir.source_format,
    lossy: ir.lossy,
  };
  return canonicalJson(doc);
}

/** Parse + validate an IR document. Throws DocError('parse_error'). */
export function deserializeIR(text, { input = 'pipe:0' } = {}) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new DocError('parse_error', `IR JSON is not valid JSON: ${err.message}`, { input });
  }
  if (!raw || typeof raw !== 'object') {
    throw new DocError('parse_error', 'IR document must be a JSON object', { input });
  }
  if (raw.version !== IR_VERSION) {
    throw new DocError(
      'parse_error',
      `unsupported IR version ${raw.version} (this build supports ${IR_VERSION})`,
      { input },
    );
  }
  const ir = makeDocIR({
    meta: raw.meta ?? {},
    resources: Array.isArray(raw.resources) ? raw.resources : [],
    root: raw.root ?? [],
    source_format: raw.source_format ?? 'ir',
    lossy: raw.lossy ?? [],
  });
  try {
    validateIR(ir);
  } catch (err) {
    throw new DocError('parse_error', `invalid IR: ${err.message}`, { input });
  }
  return ir;
}

/**
 * External-resource variant: extract inline payloads to files under `dir`,
 * rewrite payloads to {kind:'external', path}. The stderr note about path
 * resolution is emitted by the engine (requirement §3).
 */
export function externalizeResources(ir, dir, { writeFile, joinPath }) {
  const out = { ...ir, resources: [] };
  for (const r of ir.resources) {
    if (r.payload.kind === 'inline') {
      const bytes = Buffer.from(r.payload.data_base64 ?? '', 'base64');
      const ext = extensionFor(r.media_type);
      const file = joinPath(dir, `${r.id}${ext}`);
      writeFile(file, bytes);
      out.resources.push({ ...r, payload: { kind: 'external', path: file } });
    } else {
      out.resources.push(r);
    }
  }
  return out;
}

function extensionFor(mediaType) {
  const map = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/svg+xml': '.svg',
    'image/webp': '.webp',
    'font/ttf': '.ttf',
    'font/otf': '.otf',
    'application/pdf': '.pdf',
  };
  return map[mediaType] ?? '.bin';
}

export { makeResource };
