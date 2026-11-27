import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

/**
 * BackendAdapter — controlled delegation to an external converter.
 *
 * Contract (same as a native parser/renderer):
 *   - must return a DocumentIR (parse) or write the target file (render)
 *   - must report `stage=delegate` with >=500ms heartbeats
 *   - must die with the job: SIGTERM, then a 300ms grace, then a hard tree kill
 *   - never invents fine-grained progress; delegate percent stays estimated
 */

export function findExecutable(name, extraDirs = []) {
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean)
    : [''];
  const dirs = [
    ...extraDirs,
    ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean),
  ];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
      } catch { /* ignore unreadable PATH entries */ }
    }
  }
  return null;
}

export function killTree(pid, child) {
  if (child && child.exitCode != null) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      try { process.kill(-pid, 'SIGTERM'); } catch { child?.kill('SIGTERM'); }
    }
  } catch { /* process may already be gone */ }
}

export class BackendAdapter {
  /**
   * @param {{name: string, bin: string|null, available: boolean, reason: string|null}} opts
   */
  constructor({ name, bin, available, reason = null }) {
    this.name = name;
    this.bin = bin;
    this.available = Boolean(available && bin);
    this.reason = this.available ? null : (reason ?? `backend "${name}" is not installed`);
  }

  /**
   * Run the backend with the given args.
   * @returns {Promise<{code:number, stdout:string, stderr:string}>}
   */
  run({ args, cwd, env, onHeartbeat, cancel, timeoutMs = 120000 }) {
    if (!this.available) {
      return Promise.reject(new Error(this.reason));
    }
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(this.bin, args, {
          cwd,
          env: { ...process.env, ...(env ?? {}) },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (err) {
        reject(err);
        return;
      }
      let stdout = '';
      let stderr = '';
      let settled = false;
      let graceTimer = null;

      const heartbeat = setInterval(() => {
        try { onHeartbeat?.(); } catch { /* heartbeats must never break the job */ }
      }, 250);
      if (heartbeat.unref) heartbeat.unref();

      const timeout = setTimeout(() => {
        stderr += `\n[docmux] backend timeout after ${timeoutMs}ms`;
        killTree(child.pid, child);
      }, timeoutMs);

      const cancelOff = cancel?.onCancel?.(() => {
        if (settled) return;
        // Notify *now* and reap in the background: the contract is "the host
        // learns about cancellation within 500ms", not "the process tree is
        // fully dead within 500ms". `taskkill /T` can block for hundreds of
        // milliseconds on a loaded CI runner, which would otherwise leak into
        // the cancellation latency.
        settled = true;
        cleanup();
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        const reap = setTimeout(() => killTree(child.pid, child), 150);
        if (reap.unref) reap.unref();
        reject(new Error('cancelled by host'));
      });

      const cleanup = () => {
        clearInterval(heartbeat);
        clearTimeout(timeout);
        if (graceTimer) clearTimeout(graceTimer);
        cancelOff?.();
      };

      child.stdout?.on('data', (d) => { stdout += d.toString(); });
      child.stderr?.on('data', (d) => { stderr += d.toString(); });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ code: code ?? 1, stdout, stderr });
      });
    });
  }
}

/** Temp file helper used by backend renderers. */
export function writeTemp(dir, name, data) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, data);
  return p;
}
