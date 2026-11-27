import { DocError } from '../error.mjs';
import { canonicalFormat } from '../registry.mjs';

/**
 * FFmpeg-style CLI parsing.
 *
 *   docmux [global] [input opts] -i INPUT ... [output opts] OUTPUT
 *
 * Scope rules:
 *   - `-f FMT` binds to the next `-i` (input format) or to the output
 *     (output format), whichever comes first — position decides, exactly as
 *     in FFmpeg.
 *   - `-o OUTPUT` and a trailing positional OUTPUT are equivalent but
 *     mutually exclusive (both present -> usage error, exit 2).
 *   - input/output specific options must precede their `-i` / output token.
 */

const VALUE_OPTIONS = new Set([
  '-progress', '--progress', '--events', '--capabilities', '--integration',
  '--socket', '--token-file', '--timeout-ms', '--cache-dir',
  '--estimate-duration-ms', '--progress-weight', '--job-id', '--ir-resources',
]);

const FLAG_OPTIONS = new Set([
  '--list-formats', '--human', '--no-progress', '--error-json', '--strict-lossy',
  '--dry-run', '--serve', '--help', '-h', '--version', '-V',
]);

export function parseArgs(argv) {
  const plan = {
    mode: 'convert',
    global: {
      progress: null,
      noProgress: false,
      errorJson: false,
      strictLossy: false,
      dryRun: false,
      integration: null,
      events: null,
      serve: false,
      socket: null,
      tokenFile: null,
      timeoutMs: null,
      cacheDir: null,
      weights: null,
      estimateDurationMs: null,
      human: false,
      jobId: null,
      irResources: null,
      help: false,
    },
    inputs: [],
    output: null,
    outputViaO: false,
  };

  let pendingFormat = null;
  const positionals = [];
  const endOfOptions = { value: false };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (endOfOptions.value) { positionals.push(arg); continue; }
    if (arg === '--') { endOfOptions.value = true; continue; }

    if (arg === '-i') {
      const p = argv[++i];
      if (p == null || p.startsWith('-') && p !== '-') {
        throw new DocError('usage_error', '-i requires an input path', {});
      }
      plan.inputs.push({ path: p, format: pendingFormat, options: {} });
      pendingFormat = null;
      continue;
    }

    if (arg === '-o') {
      const p = argv[++i];
      if (p == null) throw new DocError('usage_error', '-o requires an output path', {});
      if (plan.output) throw new DocError('usage_error', 'multiple outputs are not supported', {});
      plan.output = { path: p, format: pendingFormat };
      plan.outputViaO = true;
      pendingFormat = null;
      continue;
    }

    if (arg === '-f') {
      const v = argv[++i];
      if (v == null) throw new DocError('usage_error', '-f requires a format name', {});
      const canonical = canonicalFormat(v);
      if (!canonical) throw new DocError('usage_error', `unknown format "${v}"`, {});
      if (plan.output) plan.output.format = canonical;
      else pendingFormat = canonical;
      continue;
    }

    // --opt=value form
    let name = arg;
    let inlineValue = null;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 0) {
      name = arg.slice(0, eq);
      inlineValue = arg.slice(eq + 1);
    }

    if (VALUE_OPTIONS.has(name)) {
      const value = inlineValue ?? argv[++i];
      if (value == null) throw new DocError('usage_error', `${name} requires a value`, {});
      applyValueOption(plan, name, value);
      continue;
    }
    if (FLAG_OPTIONS.has(name)) {
      applyFlagOption(plan, name);
      continue;
    }

    if (arg.startsWith('-') && arg !== '-') {
      throw new DocError('usage_error', `unrecognised option "${arg}"`, {});
    }
    positionals.push(arg);
  }

  // ---- output resolution -------------------------------------------------
  if (plan.outputViaO) {
    if (positionals.length > 0) {
      throw new DocError(
        'usage_error',
        `output was given both with -o and positionally ("${positionals[positionals.length - 1]}")`,
        {},
      );
    }
  } else if (positionals.length === 1) {
    plan.output = { path: positionals[0], format: pendingFormat };
    pendingFormat = null;
  } else if (positionals.length > 1) {
    throw new DocError(
      'usage_error',
      'too many positional arguments: inputs must be introduced with -i and only the last positional is the output',
      {},
    );
  }

  if (plan.mode === 'convert' && plan.global.serve) plan.mode = 'serve';
  if (plan.mode !== 'convert') plan.output = plan.output ?? null;

  return plan;
}

function applyValueOption(plan, name, value) {
  const g = plan.global;
  switch (name) {
    case '-progress':
    case '--progress':
      g.progress = value;
      break;
    case '--events':
      g.events = value;
      break;
    case '--capabilities':
      if (value !== 'json') throw new DocError('usage_error', `--capabilities supports only "json" (got "${value}")`, {});
      g.capabilities = 'json';
      plan.mode = 'capabilities';
      break;
    case '--integration':
      if (value !== 'jsonl') throw new DocError('usage_error', `--integration supports only "jsonl" (got "${value}")`, {});
      g.integration = 'jsonl';
      break;
    case '--socket':
      g.socket = value;
      break;
    case '--token-file':
      g.tokenFile = value;
      break;
    case '--timeout-ms': {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) throw new DocError('usage_error', `--timeout-ms must be a positive number (got "${value}")`, {});
      g.timeoutMs = n;
      break;
    }
    case '--cache-dir':
      g.cacheDir = value;
      break;
    case '--estimate-duration-ms': {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) throw new DocError('usage_error', `--estimate-duration-ms must be a positive number`, {});
      g.estimateDurationMs = n;
      break;
    }
    case '--progress-weight': {
      const m = /^([a-z]+)=(\d+(?:\.\d+)?)$/.exec(value);
      if (!m) throw new DocError('usage_error', `--progress-weight expects stage=weight (got "${value}")`, {});
      if (!g.weights) g.weights = {};
      g.weights[m[1]] = Number(m[2]);
      break;
    }
    case '--job-id':
      g.jobId = value;
      break;
    case '--ir-resources':
      g.irResources = value;
      break;
    default:
      throw new DocError('usage_error', `unhandled option "${name}"`, {});
  }
}

function applyFlagOption(plan, name) {
  const g = plan.global;
  switch (name) {
    case '--list-formats': plan.mode = 'list-formats'; break;
    case '--human': g.human = true; break;
    case '--no-progress': g.noProgress = true; break;
    case '--error-json': g.errorJson = true; break;
    case '--strict-lossy': g.strictLossy = true; break;
    case '--dry-run': g.dryRun = true; break;
    case '--serve': g.serve = true; break;
    case '--help': case '-h': plan.mode = 'help'; break;
    case '--version': case '-V': plan.mode = 'version'; break;
    default: throw new DocError('usage_error', `unhandled flag "${name}"`, {});
  }
}

export const USAGE = `docmux — document conversion engine

Usage:
  docmux [global options] [input options] -i INPUT ... [output options] OUTPUT

Input / output:
  -i PATH              input (repeatable); pipe:0 or - for stdin
  -f FMT               format of the next -i (input) or of the output
  -o PATH              output; equivalent to a trailing positional OUTPUT
  OUTPUT               last positional; pipe:1 or - for stdout, pipe:N (N>=3) for a dedicated FD

Progress:
  -progress URL        structured key=value progress to pipe:N or a file
  --no-progress        disable the default human-readable progress on stderr
  --progress-weight S=W  override stage weights (parse/delegate/render/finalize)
  --estimate-duration-ms N  expected duration used for estimated progress (default 60000)

Behaviour:
  --list-formats [--human]   discovery matrix (JSON by default)
  --capabilities json        full conversion matrix with can_convert
  --dry-run                  print the plan without converting
  --strict-lossy             exit 8 if any information is lost
  --error-json               emit only JSON lines on stderr

Integration:
  --integration jsonl        JSONL event stream on stdout (see README)
  --events pipe:N            redirect the event stream, freeing stdout for data
  --job-id ID                explicit job id
  --timeout-ms N             treat timeout as cancellation (exit 9)
  --serve --socket SPEC      serve jobs over unix:<path> or tcp:127.0.0.1:0
  --token-file PATH          write the one-time auth token for --serve
`;
