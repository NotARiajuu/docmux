/**
 * Stable exit-code mapping and structured error type.
 *
 * Requirement §5: the mapping is part of the public contract and must never
 * change between patch releases without a major version bump.
 */
export const ExitCode = Object.freeze({
  SUCCESS: 0,
  GENERIC: 1,
  USAGE: 2,
  UNSUPPORTED_FORMAT: 3,
  PARSE_ERROR: 4,
  RENDER_ERROR: 5,
  RESOURCE_MISSING: 6,
  PERMISSION_ERROR: 7,
  LOSSY_STRICT_VIOLATION: 8,
  CANCELLED: 9,
});

/** ErrorKind -> exit code. `code` is also the JSON `code` field on stderr. */
export const ERROR_KIND_EXIT = Object.freeze({
  generic: ExitCode.GENERIC,
  usage_error: ExitCode.USAGE,
  unsupported_format: ExitCode.UNSUPPORTED_FORMAT,
  parse_error: ExitCode.PARSE_ERROR,
  render_error: ExitCode.RENDER_ERROR,
  resource_missing: ExitCode.RESOURCE_MISSING,
  permission_error: ExitCode.PERMISSION_ERROR,
  lossy_strict_violation: ExitCode.LOSSY_STRICT_VIOLATION,
  cancelled: ExitCode.CANCELLED,
});

export class DocError extends Error {
  /**
   * @param {keyof typeof ERROR_KIND_EXIT} kind
   * @param {string} message human readable, single line
   * @param {{input?: string, location?: {page?:number,line?:number,column?:number}, fields?: string[], cause?: unknown}} [extra]
   */
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = 'DocError';
    this.kind = kind;
    this.exitCode = ERROR_KIND_EXIT[kind] ?? ExitCode.GENERIC;
    this.input = extra.input ?? null;
    this.location = extra.location ?? null;
    this.fields = extra.fields ?? null;
    this.cause = extra.cause ?? null;
  }

  /** Machine-readable form printed as one JSON line on stderr. */
  toJSON() {
    const out = { level: 'error', code: this.kind, message: this.message };
    if (this.input) out.input = this.input;
    if (this.location && (this.location.page != null || this.location.line != null || this.location.column != null)) {
      out.location = { ...this.location };
    }
    if (this.fields && this.fields.length) out.fields = [...this.fields];
    return out;
  }

  /** Human-readable single line printed before the JSON line. */
  toHuman() {
    const where = this.input ? ` ${this.input}` : '';
    let loc = '';
    if (this.location) {
      const parts = [];
      if (this.location.page != null) parts.push(`page ${this.location.page}`);
      if (this.location.line != null) parts.push(`line ${this.location.line}`);
      if (this.location.column != null) parts.push(`col ${this.location.column}`);
      if (parts.length) loc = ` (${parts.join(', ')})`;
    }
    return `[error] ${this.kind}:${where}${loc} — ${this.message}`;
  }
}

export function isDocError(err) {
  return err instanceof DocError;
}

export function asDocError(err, kind = 'generic', input = null) {
  if (err instanceof DocError) return err;
  const message = err && err.message ? err.message : String(err);
  return new DocError(kind, message, { input, cause: err });
}

/** Map a Node fs error (EACCES/EPERM/ENOENT) onto the stable taxonomy. */
export function errorFromFs(err, input = null) {
  if (!err || typeof err !== 'object') return new DocError('generic', String(err), { input });
  if (err.code === 'EACCES' || err.code === 'EPERM') {
    return new DocError('permission_error', err.message, { input, cause: err });
  }
  if (err.code === 'ENOENT') {
    return new DocError('resource_missing', `file not found: ${input ?? 'unknown'}`, { input, cause: err });
  }
  return new DocError('generic', err.message ?? String(err), { input, cause: err });
}
