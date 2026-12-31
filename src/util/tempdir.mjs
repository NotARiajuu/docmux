import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * 创建临时目录。
 *
 * 某些受管环境（受策略限制的宿主、只读 %TEMP%、容器）里 `os.tmpdir()` 存在但不可写，
 * `fs.mkdtempSync` 会抛 EPERM/EACCES/ENOENT。这里按「系统临时目录 → 本机应用数据目录 →
 * 当前工作目录」的顺序退让，避免因为拿不到临时目录就把整次转换判为失败。
 *
 * @param {string} prefix 目录名前缀
 * @returns {string} 已创建的临时目录绝对路径
 */
export function makeTempDir(prefix = 'docmux-') {
  const candidates = [];
  const push = (dir) => {
    if (dir && !candidates.includes(dir)) candidates.push(dir);
  };

  push(os.tmpdir());
  push(process.env.TEMP);
  push(process.env.TMP);
  if (process.env.LOCALAPPDATA) push(path.join(process.env.LOCALAPPDATA, 'Temp'));
  push(process.cwd());

  const errors = [];
  for (const dir of candidates) {
    try {
      return fs.mkdtempSync(path.join(dir, prefix));
    } catch (err) {
      errors.push(`${dir}: ${err && err.code ? err.code : err}`);
    }
  }

  throw new Error(`cannot create a temporary directory (tried ${candidates.join(', ')}): ${errors.join('; ')}`);
}

/** 尽力删除临时目录（失败不影响结果）。 */
export function removeTempDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 清理失败不改变转换结果 */
  }
}
