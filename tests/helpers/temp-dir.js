import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 创建临时测试目录并在测试结束时自动清理，避免写入真实 home 或残留 /tmp 文件。
export function makeTempDir(t, prefix = 'wifree-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  if (t?.after) {
    t.after(() => rmSync(dir, { recursive: true, force: true }));
  }
  return dir;
}

export function tempDesiredStatePath(t, prefix = 'wifree-desired-') {
  return join(makeTempDir(t, prefix), 'desired-state.json');
}
