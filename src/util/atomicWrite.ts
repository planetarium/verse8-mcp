import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Atomic `tmp + rename` write. Used by every code path that updates a
 * runtime-critical file (the verse8 access token, the project `.env`).
 * On any failure the tmp file is best-effort unlinked so partial writes
 * never leak. Caller propagates the original error.
 */

export interface AtomicWriteOptions {
  mode?: number;
  /**
   * chmod the temp file to `mode` before the rename, so the result carries
   * exactly those bits rather than `mode & ~umask` (used to put a replaced
   * file's permissions back).
   */
  exactMode?: boolean;
}

function tempBeside(filePath: string): string {
  return path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`,
  );
}

/**
 * Replace several files, all or none. The new contents and copies of the old
 * ones are on disk before the first rename, so neither a failed write nor
 * putting a file back needs more disk space. A failure leaves every file as
 * it was; the error is the caller's. When a file cannot even be put back, its
 * old content stays in the temp copy the error names.
 */
export function atomicWriteFilesSync(files: ReadonlyArray<{ filePath: string; body: string }>): void {
  const staged = files.map(({ filePath, body }) => ({ filePath, body, next: tempBeside(filePath), old: tempBeside(filePath), existed: false }));
  const replaced: typeof staged = [];
  const kept: typeof staged = [];
  try {
    for (const f of staged) {
      f.existed = fs.existsSync(f.filePath);
      // A replaced file keeps its permissions, and the temp file is never wider.
      fs.writeFileSync(f.next, f.body, f.existed ? { mode: 0o600 } : {});
      if (f.existed) {
        fs.chmodSync(f.next, fs.statSync(f.filePath).mode & 0o777);
        fs.copyFileSync(f.filePath, f.old);
      }
    }
    for (const f of staged) {
      fs.renameSync(f.next, f.filePath);
      replaced.push(f);
    }
  } catch (e) {
    for (const f of replaced.reverse()) {
      try {
        if (f.existed) fs.renameSync(f.old, f.filePath);
        else fs.rmSync(f.filePath, { force: true });
      } catch {
        kept.push(f);
      }
    }
    if (kept.length === 0) throw e;
    const where = kept.map((f) => (f.existed ? `${f.filePath} (its old content is in ${f.old})` : `${f.filePath} (delete it)`)).join(", ");
    throw new Error(`${(e as Error).message}; and could not put back ${where}`);
  } finally {
    for (const f of staged) {
      fs.rmSync(f.next, { force: true });
      if (!kept.includes(f)) fs.rmSync(f.old, { force: true });
    }
  }
}

export function atomicWriteFileSync(
  filePath: string,
  body: string | Buffer,
  opts: AtomicWriteOptions = {},
): void {
  const tmp = tempBeside(filePath);
  const writeOpts: fs.WriteFileOptions =
    opts.mode !== undefined ? { mode: opts.mode } : {};
  try {
    fs.writeFileSync(tmp, body, writeOpts);
    if (opts.exactMode && opts.mode !== undefined) fs.chmodSync(tmp, opts.mode);
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* tmp already gone or unreachable — best-effort */
    }
    throw e;
  }
}
