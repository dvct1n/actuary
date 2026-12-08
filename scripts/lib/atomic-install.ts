/**
 * Install several staged files into their destinations as one step (scripts/bench-daily.ts): every source is first copied
 * to a temp file next to its destination (same directory, so the final rename is atomic on POSIX), existing destinations
 * are kept as backups, then the temps are renamed over the destinations. If anything fails, the destinations already
 * replaced are restored from their backups (or removed when they did not exist before) and every temp file is removed,
 * so the destinations end up either all new or all as before.
 */
import { copyFile, mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

export interface InstallPair {
  src: string;
  dest: string;
}

const exists = (p: string) => stat(p).then(() => true, () => false);

export async function installAtomically(pairs: InstallPair[], hooks: { beforeRename?: (dest: string, i: number) => Promise<void> | void } = {}): Promise<void> {
  const tag = `${process.pid}-${Date.now().toString(36)}`;
  const staged: Array<InstallPair & { tmp: string; bak: string; had: boolean; replaced: boolean }> = [];
  try {
    // 1. Temp copies next to each destination, and backups of the current destinations (nothing replaced yet).
    for (const { src, dest } of pairs) {
      await mkdir(path.dirname(dest), { recursive: true });
      const e = { src, dest, tmp: `${dest}.install-${tag}.tmp`, bak: `${dest}.install-${tag}.bak`, had: await exists(dest), replaced: false };
      staged.push(e);
      await copyFile(src, e.tmp);
      if (e.had) await copyFile(dest, e.bak);
    }
    // 2. Renames (atomic each).
    for (const [i, e] of staged.entries()) {
      await hooks.beforeRename?.(e.dest, i);
      await rename(e.tmp, e.dest);
      e.replaced = true;
    }
  } catch (err) {
    // Roll back: restore what was replaced, in reverse order.
    for (const e of [...staged].reverse()) {
      if (!e.replaced) continue;
      if (e.had) await rename(e.bak, e.dest).catch(() => {});
      else await rm(e.dest, { force: true }).catch(() => {});
    }
    throw err;
  } finally {
    for (const e of staged) {
      await rm(e.tmp, { force: true }).catch(() => {});
      await rm(e.bak, { force: true }).catch(() => {});
    }
  }
}
