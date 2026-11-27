import { createHash } from 'node:crypto';

/**
 * Resource table: images / fonts / embedded objects, deduplicated by the
 * SHA-256 of their content (requirement §1). Filenames are never used as keys.
 *
 * Wire payload is either
 *   { kind: 'inline',   data_base64: '...' }   <- default for pipe/IR streaming
 *   { kind: 'external', path: 'relative/or/absolute/path' }
 * Documented in README §IR wire format.
 */
export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function makeResource({ data, mediaType = 'application/octet-stream', filename = null, externalPath = null } = {}) {
  let payload;
  let hash;
  if (externalPath != null) {
    payload = { kind: 'external', path: String(externalPath) };
    // External resources keep a deterministic identity derived from the path so
    // that round-tripping a streamed IR does not silently change resource ids.
    hash = sha256Hex(Buffer.from(`external:${externalPath}`, 'utf8'));
  } else {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data ?? '');
    hash = sha256Hex(buf);
    payload = { kind: 'inline', data_base64: buf.toString('base64') };
  }
  return {
    id: `res_${hash.slice(0, 16)}`,
    hash,
    media_type: mediaType,
    filename: filename ?? null,
    payload,
  };
}

/**
 * Insert with content-hash dedupe. Returns the id of the (possibly existing)
 * resource. Two different filenames with identical bytes collapse to one entry.
 */
export function insertResource(table, resource) {
  const existing = table.find((r) => r.hash === resource.hash);
  if (existing) {
    if (!existing.filename && resource.filename) existing.filename = resource.filename;
    return existing.id;
  }
  // Guard against id collisions that the 16-hex truncation could theoretically
  // create (astronomically unlikely, but the invariant must hold).
  let id = resource.id;
  let n = 1;
  while (table.some((r) => r.id === id && r.hash !== resource.hash)) {
    id = `${resource.id}_${n++}`;
  }
  table.push({ ...resource, id });
  return id;
}

export function mergeResourceTables(a, b) {
  const out = [...a];
  for (const r of b) insertResource(out, r);
  return out;
}

/** Merge two tables and return { table, added } where added counts new entries. */
export function mergeWithStats(a, b) {
  const out = [...a];
  let added = 0;
  for (const r of b) {
    const before = out.length;
    insertResource(out, r);
    if (out.length > before) added += 1;
  }
  return { table: out, added, total: out.length };
}

export function resourceBytes(resource, resolver = null) {
  if (!resource || !resource.payload) return null;
  if (resource.payload.kind === 'inline') {
    return Buffer.from(resource.payload.data_base64 ?? '', 'base64');
  }
  if (resource.payload.kind === 'external') {
    if (resolver) return resolver(resource.payload.path);
    return null;
  }
  return null;
}
