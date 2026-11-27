import fs from 'node:fs';
import path from 'node:path';
import { serializeIR, deserializeIR, externalizeResources } from '../ir/serde.mjs';

/**
 * IR wire format (`-f ir`). Symmetric: the IR renderer writes canonical JSON,
 * the IR parser reads it back. Round-trip is byte-stable thanks to canonical
 * key ordering and hash-sorted resources (see ir/serde.mjs).
 *
 * Resource policy (documented in README §4):
 *   - default: inline base64 (self-contained through pipes)
 *   - `--ir-resources external:<dir>`: payloads written to files, referenced by path
 */
export function createIrParser() {
  return {
    kind: 'native',
    parse(ctx) {
      const ir = deserializeIR(ctx.text, { input: ctx.input });
      ctx.report(1, 1);
      return ir;
    },
  };
}

export function createIrRenderer() {
  return {
    kind: 'native',
    render(ctx) {
      ctx.report(0, 1);
      const spec = ctx.options?.irResources;
      let ir = ctx.ir;
      if (typeof spec === 'string' && spec.startsWith('external:')) {
        const dir = spec.slice('external:'.length);
        if (!dir) throw new Error('--ir-resources external:<dir> requires a directory');
        fs.mkdirSync(dir, { recursive: true });
        ir = externalizeResources(ir, dir, {
          writeFile: (p, b) => fs.writeFileSync(p, b),
          joinPath: (d, name) => path.join(d, name),
        });
        // Required by requirement §3: the path-resolution difference is stated
        // on stderr, never silently swallowed.
        process.stderr.write(
          `[info] ir_resources=external dir=${path.resolve(dir)}; paths are resolved relative to the reader's working directory\n`,
        );
      }
      const json = serializeIR(ir);
      ctx.report(1, 1);
      return json + '\n';
    },
  };
}
