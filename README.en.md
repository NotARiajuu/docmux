# docmux

**Document conversion as a pipeline you can compose.**

[![CI](https://github.com/NotARiajuu/docmux/actions/workflows/ci.yml/badge.svg)](https://github.com/NotARiajuu/docmux/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/NotARiajuu/docmux)](https://github.com/NotARiajuu/docmux/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)

[简体中文](README.md) | **English**

```bash
docmux -i report.md -f html report.html
```

One line: Markdown in, HTML out. But docmux isn't really about *one* conversion — it's about making **many formats × many formats** work without turning your codebase into a spider web.

---

## Contents

- [What it is](#what-it-is)
- [Quick start](#quick-start)
- [Why not just call pandoc / LibreOffice?](#why-not-just-call-pandoc--libreoffice)
- [Four core ideas](#four-core-ideas)
- [Cheat sheet](#cheat-sheet)
- [CLI reference](#cli-reference)
- [IR wire format (`-f ir`)](#ir-wire-format--f-ir)
- [How progress is computed](#how-progress-is-computed)
- [Exit codes](#exit-codes)
- [Supported formats](#supported-formats)
- [Embedding in your software](#embedding-in-your-software)
- [Tests](#tests)
- [Known limitations](#known-limitations)
- [Adding a format](#adding-a-format)
- [License & contributing](#license--contributing)

---

## What it is

Say you want 10 formats to convert into each other. Wiring every pair directly means 10 × 9 = **90 conversion paths** — each one needs its own tests and its own bug fixes.

docmux does something else: **every format is first translated into one intermediate representation (DocumentIR), and from there into the target format.**

```
        ┌──────────┐        ┌────────────┐        ┌───────────┐
  .docx │          │        │            │        │           │ .html
  .md   │  Parser  │───────▶│ DocumentIR │───────▶│ Renderer  │ .pdf
  .odt  │          │        │            │        │           │ .docx
  .epub └──────────┘        └────────────┘        └───────────┘
```

So 10 formats need **10 parsers + 10 renderers**, and any pair converts for free — 90 paths become 20.

**Good fit if you:**

- write scripts or batch jobs and need "convert this whole folder" in one command
- build an app or service that needs conversion **embedded**, with a real progress bar
- need **predictable failures**: which format is unsupported and what content was lost must be machine-readable

**Not a good fit if you:**

- need 100% layout fidelity (headers, numbering styles, columns, comments all pixel-identical) — use Word/LibreOffice directly; docmux will explicitly report that loss instead (see [lossy](#3-lossy--losing-content-must-be-reported))

---

## Quick start

Requires **Node.js ≥ 20**. No `npm install` — zero third-party dependencies.

```bash
git clone https://github.com/NotARiajuu/docmux.git
cd docmux

# 1. See what it can do
node bin/docmux.mjs --list-formats --human

# 2. Convert a file
node bin/docmux.mjs -i test/fixtures/sample.md -f html out.html

# 3. Run the full test suite (~10s)
node test/run-all.mjs
```

`ALL CHECKS PASSED` means you're good.

> Want it on your PATH? `npm link` gives you a `docmux` command.

---

## Why not just call pandoc / LibreOffice?

Both are excellent, and docmux **does** delegate to LibreOffice when it needs to (PDF, legacy DOC, …). The difference is how you drive them:

| | Calling pandoc / soffice directly | docmux |
|---|---|---|
| Conversion | Very capable, wide coverage | Native for tier-1 formats, delegates the rest |
| Progress | Basically none, or 0% → 100% | **Real per-stage percentages**: parse 37%, render 84% |
| Capability query | Read docs, try and see | `--capabilities json`, machine-readable |
| Failure reasons | Free-form stderr | **Stable exit codes 0–9** + structured JSON |
| Content loss | Happens silently | Every dropped field is recorded as `lossy` |
| Embedding | Parse output, guess progress | JSONL event stream / local IPC service |

Put differently: pandoc is a **tool for you**; docmux is an **engine for your program**.

---

## Four core ideas

### 1. One-way pipeline: Input → Parser → DocumentIR → Renderer → Output

There is no "format A directly to format B" code path. Not one. Everything goes through the intermediate representation.

DocumentIR, simplified:

```jsonc
{
  "version": 1,
  "meta":      { "title": "Q3 Report", "authors": ["Jane"], "language": "en-US" },
  "resources": [ /* images, fonts — deduplicated by content hash */ ],
  "root": [
    { "type": "heading",   "level": 1, "inlines": [{ "type": "text", "value": "Q3 Report" }] },
    { "type": "paragraph", "inlines": [{ "type": "text", "value": "Body text…" }] },
    { "type": "table",     "rows": [ /* ... */ ] }
  ],
  "source_format": "docx",
  "lossy": [ { "code": "lossy_conversion", "fields": ["columns"] } ]
}
```

Node types: `paragraph` `heading` `list` `table` `image` `code_block` `formula` `footnote` `section_break` `page_layout` `quote`.

**That's why adding a format is cheap**: write one parser that emits IR and one renderer that consumes it. Engine, CLI, progress, error handling — untouched.

### 2. Progress is per-stage, not a made-up number

A conversion is split into four stages:

```
parse  →  delegate (external tool, optional)  →  render  →  finalize
```

Each stage has its own weight and `done / total`, so the bar actually moves:

```
stage=parse   done=37/37    percent=41
stage=render  done=11/14    percent=84
```

Native conversions have exact data → `estimated=false`. Piped input or an external tool doesn't → time-based estimate with `estimated=true`, **clearly flagged**, never dressed up as exact.

### 3. Lossy — losing content must be reported

Convert a two-column ODT to Markdown and the column structure is gone. docmux says so:

```
[warning] lossy_conversion: fields=columns — multi-column layout flattened to single flow
{"level":"warning","code":"lossy_conversion","fields":["columns"]}
```

Exit code is still 0 (the conversion succeeded, it was just lossy). Want "fail on any loss"? Add `--strict-lossy` → exit code 8.

### 4. Capabilities are a queryable matrix

```bash
docmux --capabilities json | jq '.matrix["markdown"]["pdf"]'
```

```json
{ "can_convert": false, "reason": "output format \"pdf\" has no available renderer (no PDF backend available...)" }
```

Your host app can **grey out unsupported options in a file dialog** instead of failing after the user clicks.

---

## Cheat sheet

```bash
# Basic conversion (output format inferred from extension)
docmux -i report.md -f html report.html

# Explicit input format (pipes, or unreliable extensions)
cat report.md | docmux -i pipe:0 -f html pipe:1 > report.html

# Multiple inputs merged into one document
docmux -i cover.md -i body.docx -f html book.html

# Dry run — print the plan, don't execute
docmux --dry-run -i report.odt -f md report.md

# Fail on any loss (great for CI / batch jobs)
docmux --strict-lossy -i report.odt -f md report.md

# Progress to stderr (coexists with a data pipe)
docmux -i report.md -f html -progress pipe:2 report.html

# Capability matrix
docmux --list-formats --human
docmux --capabilities json

# Batch: convert every .docx in the current folder to .md
for f in *.docx; do docmux -i "$f" -f md "${f%.docx}.md" || echo "failed: $f"; done
```

---

## CLI reference

```
docmux [global options] [input options] -i INPUT ... [output options] OUTPUT
```

Same rule as FFmpeg: **an option's position decides what it applies to**.

| Rule | Meaning |
|---|---|
| `-i` | Introduce an input; may repeat |
| Last positional argument | Output file |
| `-o OUTPUT` | Equivalent to the positional form; **both at once → exit code 2** |
| `-f FMT` | Positionally scoped: before an `-i` it sets that input's format; before the output it sets the output format |

```bash
# -f html sits before the output → output format is html
docmux -i input.md -f html output.html

# -f md sits before -i → input format is md
docmux -f md -i input.txt -f html output.html
```

### Pipes

| Syntax | Meaning |
|---|---|
| `pipe:0` or `-` (as input) | Standard input |
| `pipe:1` or `-` (as output) | Standard output |
| `pipe:N` (N ≥ 3, as output) | File descriptor N, for host-private channels |

With piped input and no `-f`, docmux **sniffs**:

1. Magic bytes first (`%PDF`, `{\rtf`, what's inside the ZIP, DjVu, WPD…)
2. Then content heuristics (HTML / LaTeX / XML / JSON / reST / Markdown)
3. Falls back to plain text; if that still fails → exit code 2 with a reason

An explicit `-f` always wins over sniffing.

### How multiple inputs merge

- Document metadata comes from the **first** input; conflicting fields from later inputs produce a `metadata_conflict` warning (**first one wins**)
- `authors` are unioned
- Resources (images, fonts) are **deduplicated by SHA-256**
- No stream mapping — that's an audio/video model and doesn't fit documents

### Dry run and strict mode

```bash
docmux --dry-run -i a.odt -f md out.md
```

Prints which parser/renderer would be used, which lossy fields are expected, and the equivalent command. **Reads nothing, writes nothing, emits no progress events.**

```bash
docmux --strict-lossy -i a.odt -f md out.md
```

Any loss → exit code 8 (handy in CI to stop silent content loss).

---

## IR wire format (`-f ir`)

`ir` is a **real format**: valid as output and as input, and it's **symmetric**.

```bash
docmux -i in.docx -f ir pipe:1 | docmux -f ir -i pipe:0 out.html
# byte-for-byte identical to: docmux -i in.docx -f html out.html
```

Why it's useful:

- **Debugging** — see exactly what the parser understood
- **Caching** — parse once, render many times (different templates, different outputs)
- **Cross-process** — one process parses, another renders
- **Testing** — IR is a stable artifact that's easy to assert on

UTF-8 JSON:

```jsonc
{
  "version": 1,
  "meta": { "title": "...", "authors": ["..."], "language": "en-US",
            "encoding": "utf-8", "created": null, "modified": null },
  "resources": [
    { "id": "res_1a2b3c4d", "hash": "<sha256>", "media_type": "image/png",
      "filename": "pic.png", "payload": { "kind": "inline", "data_base64": "..." } }
  ],
  "root": [ /* node tree */ ],
  "source_format": "docx",
  "lossy": [ /* loss already known at parse time */ ]
}
```

**Canonicalization** (byte-reproducible): object keys sorted recursively, no redundant whitespace, `resources` sorted by content hash.

**Where resources live — pick one:**

| Mode | Usage | Best for |
|---|---|---|
| `inline` (default) | base64 embedded in the JSON | Pipes, cross-process, single self-contained file |
| `external:<dir>` | Files written to `<dir>/<id>.<ext>`, JSON references paths | Large files, inspecting images with other tools |

`external` paths are not portable across machines; stderr explains the resolution base.

A `version` mismatch is a hard `parse_error` — no compatibility guessing.

---

## How progress is computed

`src/progress/core.mjs` is the **only** progress implementation. Both the CLI and the integration API just render its snapshot differently — there is no second copy of the logic.

### The algorithm

Each stage has a `weight` and `done / total`:

```
When exact:
  percent = round( Σ weight_i × (done_i / total_i) × 100 )
  estimated = false

When not exact (piped input, delegated backend):
  linear time-based estimate using stage weights
  estimated = true    ← honestly flagged
```

Two hard guarantees:

- **Monotonic**: within a job, `percent` never goes backwards
- **Only stages that actually run count**: native `md → html` never runs `delegate`, weights are normalized over the real stages, so the final value is always 100%

### CLI form (`-progress URL`)

```bash
docmux -i a.md -f html -progress pipe:2 a.html
```

`URL` is `pipe:N` or a file path. One `key=value` per line:

```
progress=continue
input=a.md
output=a.html
stage=parse
unit=node
done=37
total=37
percent=41
estimated=false
throughput=1200/s
elapsed_ms=31
```

Field contract:

- `stage` distinguishes the four stages — **both parse and render must emit events**; an end-to-end-only number is not acceptable
- `unit` is explicit (`node` / `page` / `byte` / `document` / `item`)
- When a delegated backend gives no fine-grained progress: `stage=delegate`, `percent` may be `N/A`, but a heartbeat is sent at least every 500 ms — **no fabricated numbers**
- Without `-progress`, human-readable progress goes to stderr; `--no-progress` disables it; `--error-json` disables it too

Tunables:

```bash
--progress-weight parse=0.3,render=0.65,finalize=0.05   # override weights
--estimate-duration-ms 30000                            # estimate slope (default: 60s to 99%)
```

### Integration form (for host apps)

**One difference only**: `percent` is always an integer `0–100`, **never `N/A`** — host progress bars need a number.

When no exact data exists, send the `estimated:true` value and keep heartbeating. This difference is asserted in code comments *and* unit tests, not just documented.

Emission rate ≥ 2 Hz; every `percent` change is emitted (internally coalesced at 50 ms so CPU-bound work doesn't flood the pipe).

---

## Exit codes

What scripts actually need: **failures you can branch on.**

| Code | Meaning | Typical case |
|---|---|---|
| 0 | Success (**including** lossy warnings) | Converted, possibly with warnings |
| 1 | Uncategorized error | Catch-all |
| 2 | Usage error | Bad flags, `-o` plus positional, channel conflict |
| 3 | `unsupported_format` | Direction not implemented, or backend missing |
| 4 | `parse_error` | Input unreadable / IR version mismatch |
| 5 | `render_error` | Readable but can't be written |
| 6 | `resource_missing` | Missing image, font, or input file |
| 7 | `permission_error` | No read/write permission |
| 8 | `lossy_strict_violation` | `--strict-lossy` and loss occurred |
| 9 | `cancelled` | Cancelled or timed out |

stderr carries **both** a human-readable line and a structured JSON line (`--error-json` emits JSON only):

```
[error] parse_error: a.wpd (page 3, line 12) — ...
{"level":"error","code":"parse_error","input":"a.wpd","location":{"page":3,"line":12},"message":"..."}
{"level":"warning","code":"lossy_conversion","fields":["footnote","columns"]}
```

There is **no "silently succeeded with a broken file"** path: unreadable structure → `parse_error`, no renderer → `unsupported_format`, dropped fields → at least one warning.

---

## Supported formats

"Supports all formats" honestly means: **discoverable matrix + queryable capabilities + explicit unsupported reasons** — not that any two formats on earth convert losslessly.

### Tier 1: native (parser + renderer both built in)

| Format | Extensions | Notes |
|---|---|---|
| Markdown | `.md` `.markdown` | CommonMark subset + GFM tables |
| HTML | `.html` `.htm` | Emits a full HTML5 document |
| Plain text | `.txt` | — |
| JSON | `.json` | Structured representation |
| XML | `.xml` | Structured representation |
| DOCX | `.docx` | Hand-written OOXML read/write |
| ODT | `.odt` | Hand-written ODF read/write |
| RTF | `.rtf` | Common control words |
| EPUB | `.epub` | Multi-chapter merge / generate |
| LaTeX | `.tex` `.latex` | Common subset |
| reStructuredText | `.rst` | Common subset |
| IR | `.ir` | The intermediate representation itself |

All 12 work **in both directions** with no external programs.

> DOCX/ODT **writing** is deliberately minimal (headings, paragraphs, lists, tables, images, code blocks). It doesn't chase Word-level styling fidelity — delegate to LibreOffice when you need that.

### Tier 2: delegated backends

`pdf` `doc` `djvu` `wpd` `ofd` `xps`

- Auto-detects `soffice` (including `C:\Program Files\LibreOffice\program`) and `pandoc`
- The adapter honours **the same DocumentIR contract** as native parsers (hosts can't tell the difference)
- Heartbeat every 250 ms while delegated; on cancel, SIGTERM then force-kill the process tree after 300 ms
- Backend not installed → the matrix reports `unsupported` with an actionable reason

### Tier 3: explicitly unsupported

Missing backend, missing library, or no parser → **always `unsupported` plus a reason**. Never downgraded to "copy the file" or "emit plain text and claim success".

---

## Embedding in your software

Three options, from simplest to deepest.

### Option A: subprocess + JSONL events (recommended)

Language-agnostic, no port conflicts, lifetime naturally bound to the host.

```bash
docmux --integration jsonl -i a.docx -f html out.html
```

One JSON event per line on stdout:

```json
{"event":"job_started","v":1,"job_id":"job_ab12cd34"}
{"event":"progress","v":1,"job_id":"job_ab12cd34","stage":"parse","percent":42,"estimated":false,"done":120,"total":287,"unit":"node","elapsed_ms":1234}
{"event":"warning","v":1,"job_id":"job_ab12cd34","code":"lossy_conversion","fields":["footnote"]}
{"event":"job_completed","v":1,"job_id":"job_ab12cd34","output":"out.html","lossy":true}
{"event":"job_failed","v":1,"job_id":"job_ab12cd34","code":"parse_error","exit":4,"message":"..."}
{"event":"job_cancelled","v":1,"job_id":"job_ab12cd34"}
```

Roughly like this in Node.js:

```js
import { spawn } from 'node:child_process';

const child = spawn(process.execPath, [
  'bin/docmux.mjs', '--integration', 'jsonl', '-i', 'a.docx', '-f', 'html', 'out.html',
], { stdio: ['pipe', 'pipe', 'pipe'] });   // stdin must stay open!

child.stdout.setEncoding('utf8');
let buf = '';
child.stdout.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const ev = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (ev.event === 'progress') setProgress(ev.percent, ev.estimated);
    if (ev.event === 'job_completed') done(ev.output);
  }
});

// To cancel: just close stdin
// child.stdin.end();
```

**Channel isolation**: with `--integration jsonl`, stdout is reserved for events. Document output must be a file path or `-o pipe:N` (N ≥ 3); targeting stdout → **exit code 2**. Use `--events pipe:N` to move events elsewhere and hand stdout back to data.

**Cancellation**:

| Trigger | Behaviour |
|---|---|
| Host closes stdin | Cancel; `job_cancelled` within 500 ms; exit code 9 |
| `SIGTERM` / `SIGINT` | Same |
| `--timeout-ms N` | Treated as cancellation when it fires |

Cancellation is cooperative: parse/render check a flag between node batches, delegated backends check at heartbeat points and kill the child. The conversion runs inside `worker_threads` while the main thread only watches stdin — so **even CPU-bound rendering can't make cancellation go unresponsive** (measured 2–3 ms).

### Option B: local IPC service

Long-running process, concurrent jobs, queryable capabilities.

```bash
docmux --serve --socket tcp:127.0.0.1:0 --token-file /tmp/docmux.token
docmux --serve --socket unix:/tmp/docmux.sock  --token-file /tmp/docmux.token
```

- Listens on **loopback only** or a Unix socket (mapped to a named pipe on Windows)
- Generates a one-time token at startup into `--token-file` (48 chars, mode 0600)
- The first line on a connection must be `{"cmd":"auth","token":"..."}`, otherwise it's dropped
- The actual address is announced on stderr as `{"event":"listening","v":1,"address":"tcp:127.0.0.1:PORT"}`

Commands:

```json
{"cmd":"auth","token":"..."}                      → {"event":"auth_ok","v":1}
{"cmd":"capabilities"}                            → {"event":"capabilities","v":1,"formats":[...],"matrix":{...}}
{"cmd":"submit","job_id":"j1","inputs":[...],"output":{...},"options":{...}}
{"cmd":"query","job_id":"j1"}
{"cmd":"cancel","job_id":"j1"}
```

Job model: `{ job_id, inputs, output, options }`. Events are identical to Option A.

### Option C: language bindings

An optional performance path. The core is plain ESM (`main()` / `createRegistry()` / `convertPlan()`); bindings must reuse it — **no forked implementation**.

### Stateless by design

Every job is independent. Apart from an explicit `--cache-dir`, **nothing implicit is left on disk**. If the host already has a job queue, the engine won't build a second one.

---

## Tests

```bash
node test/run-all.mjs
```

Four groups; green means `ALL CHECKS PASSED`:

| Group | What it covers |
|---|---|
| **Contract unit tests** (12) | Exit-code table, error JSON shape, byte-exact IR round-trip, version rejection, resource hash dedup, monotonic progress, `estimated` flipping, CLI `N/A` vs integration integer, sniffing, aliases, invalid heading level, inline images |
| **6 end-to-end cases** | ① `md→html` with real two-stage progress ② `docx→pdf` delegate heartbeats ③ `odt→md` lossy + `--strict-lossy` ④ piped IR round-trip byte-identical ⑤ host integration cancel ≤ 500 ms, exit 9 ⑥ delegated path: monotonically growing `estimated` percentages |
| **CLI contract checks** (19) | `--dry-run` executes nothing, `-o` conflict, unavailable format, missing file, unknown option, `--error-json` pure JSON, multi-input metadata conflict, pipe sniffing + override, channel isolation, `--events pipe:3` |
| **IPC service** | Token auth, capability query, submit/query/cancel, cancel ≤ 500 ms, graceful shutdown |

> **About the PDF cases**: without LibreOffice/Pandoc, `pdf` is `unsupported` by default. Cases 2 and 6 mount `test/fixtures/backend-stub.mjs` via `DOCMUX_TEST_BACKEND=1` — a **real subprocess** that honours the same adapter protocol (periodic heartbeats, writes a file, can be killed). It exists to verify the delegation contract, not to convert PDFs.

CI runs the same suite on Linux / macOS / Windows × Node 20 / 22.

---

## Known limitations

Things this does *not* pretend to solve:

1. **Delegated percentages are estimates.** `estimated:true` is an honest flag, not exact progress. If your host needs a strict bar, honour the flag and use an indeterminate spinner rather than treating the estimate as a real ratio.
2. **`--serve` concurrency semantics**: single process, concurrent jobs, each `submit` gets its own `ProgressCore`, and **parse caching is off by default**; memory is bounded only by the host process; finished jobs are kept 60 s for queries; nothing is persisted. `--cache-dir` is a reserved interface for now.
3. **"Supports all formats" = discoverable matrix + explicit `unsupported`**, not literal universal conversion. `can_convert:false` from `--capabilities` is the final answer.
4. **DOCX/ODT writing is simplified**: style tables, numbering definitions, headers/footers, comments and revisions don't round-trip; they're recorded as lossy on the parse side and never faked on the render side.
5. **IR resources** are base64-inline by default; `external:` paths aren't portable across machines (stderr says so).
6. **Cancellation relies on cooperative checkpoints**: a third-party renderer that blocks in a single call without checking cancellation can exceed the 500 ms budget. Built-in parsers/renderers and delegated backends all honour the contract.
7. **LaTeX / reST** cover a common subset (sections, lists, code blocks, math, tables, images), not the full languages; preambles, packages and directive arguments are recorded as lossy.

---

## Adding a format

Four steps, no engine changes:

```js
// 1. Add an entry to FORMATS in src/registry.mjs
{ name: 'xyz', aliases: [], extensions: ['.xyz'], features: [...], lossyFields: [...] }

// 2. Write a parser: input → DocumentIR
export function createXyzParser() {
  return {
    parse(ctx) {           // ctx = { bytes, text, input, baseDir, format, options, report, check }
      const ir = /* ... */;
      ctx.report(1, 1);    // progress: done, total
      ctx.check();         // cancellation checkpoint
      return ir;
    },
  };
}

// 3. Write a renderer: DocumentIR → output
export function createXyzRenderer() {
  return {
    render(ctx) {          // ctx = { ir, format, options, report, check, addLossy }
      ctx.addLossy('lossy_conversion', ['footnotes'], 'footnotes flattened into body text');
      return '...';        // string | Buffer | { written: path }
    },
  };
}

// 4. Register in src/bootstrap.mjs
reg.registerParser('xyz', createXyzParser());
reg.registerRenderer('xyz', createXyzRenderer());
```

Need an external program? Register as `{ kind:'backend', backend:'name', available, reason }` and the matrix shows `backend:name` or `unsupported` automatically.

See [CONTRIBUTING.md](CONTRIBUTING.md) for details.

---

## License & contributing

| Item | Value |
|---|---|
| License | [MIT](LICENSE) |
| Version | 0.1.0 (see [CHANGELOG.md](CHANGELOG.md)) |
| CI | GitHub Actions — Linux / macOS / Windows × Node 20 / 22 |
| Design docs | [`docs/`](docs/) — requirements matrix, ADRs, interface contracts, task packages, risk list |

Two hard rules: **zero third-party dependencies** and **no point-to-point conversions**.

### Repository layout

```
docmux/
├── bin/docmux.mjs        CLI entry
├── src/
│   ├── main.mjs          dispatch / channel isolation / cancellation wiring
│   ├── cli/parser.mjs    FFmpeg-style positional argument parser
│   ├── engine/           conversion orchestration, IR merge, stage planning
│   ├── formats/          per-format parsers / renderers
│   ├── ir/               DocumentIR model, resource table, wire format
│   ├── progress/         progress core (single implementation) + CLI / JSONL renderers
│   ├── backend/          delegated backends (LibreOffice / Pandoc / stub)
│   ├── integration/      JSONL events, worker, IPC server
│   ├── registry.mjs      format matrix and registry
│   └── sniff.mjs         format sniffing
├── test/                 unit / E2E / CLI / IPC cases and fixtures
├── docs/                 design documents
└── package.json          no dependencies, only bin + scripts
```

`build/` is the local test output directory and is gitignored.
