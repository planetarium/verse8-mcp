import * as fs from "node:fs/promises";
import { constants, createReadStream } from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { IpAssetError } from "./ipAssetHttp.js";

/** Per-file cap for URL-delivered files: the storage service's own per-file maximum. */
export const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
/** One budget for every download of a tool call. Signed URLs live about as long. */
export const DOWNLOAD_BUDGET_MS = 300_000;
const TEMP_PREFIX = ".download-";
const STALE_TEMP_MS = 60 * 60 * 1000;

const failed = () => new IpAssetError("artifact_download_failed", true);

export interface DownloadedFile { temp: string; digest: string; size: number; }

/** Remove temp files a killed process left behind. Live downloads are far younger. */
export async function sweepStaleDownloads(directory: string): Promise<void> {
  for (const name of await fs.readdir(directory)) {
    if (!name.startsWith(TEMP_PREFIX)) continue;
    const file = path.join(directory, name);
    const stat = await fs.lstat(file).catch(() => undefined);
    if (stat?.isFile() && Date.now() - stat.mtimeMs > STALE_TEMP_MS) await fs.unlink(file).catch(() => undefined);
  }
}

/**
 * INV-18: Storage downloads carry no credential and follow no redirect.
 * Streams one file into a private temp file in `directory`, hashing as it goes.
 * The caller validated the URL against the origin allowlist. Every transport
 * or storage failure becomes the fixed `artifact_download_failed`: the URL,
 * the host and the storage response body never leave this function. Local
 * write errors propagate as they are. No temp file is left on failure.
 */
export async function downloadToTemp(url: URL, directory: string, signal: AbortSignal): Promise<DownloadedFile> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET", redirect: "error", credentials: "omit", referrerPolicy: "no-referrer", signal,
      // Not a credential: without it fetch decodes the body and Content-Length no longer counts the bytes read.
      headers: { "accept-encoding": "identity" },
    });
  } catch { throw failed(); }
  const reader = response.body?.getReader();
  const onAbort = () => { void reader?.cancel().catch(() => undefined); };
  let handle: fs.FileHandle | undefined;
  let temp: string | undefined;
  try {
    const declared = response.headers.get("content-length") ?? "";
    const encoding = response.headers.get("content-encoding");
    if (response.status !== 200 || response.redirected || !reader || !/^\d{1,15}$/.test(declared) ||
        (encoding !== null && encoding.trim().toLowerCase() !== "identity")) throw failed();
    const expected = Number(declared);
    if (expected > MAX_DOWNLOAD_BYTES) throw new IpAssetError("artifact_too_large", true);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) throw failed();
    temp = path.join(directory, `${TEMP_PREFIX}${randomUUID()}.tmp`);
    handle = await fs.open(temp, "wx", 0o600);
    const hash = createHash("sha256");
    let size = 0;
    while (true) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try { chunk = await reader.read(); } catch { throw failed(); }
      if (chunk.done) break;
      size += chunk.value.byteLength;
      // expected <= MAX_DOWNLOAD_BYTES, so this also holds the cap while reading.
      if (size > expected) throw failed();
      hash.update(chunk.value);
      await handle.writeFile(chunk.value);
    }
    if (signal.aborted || size !== expected) throw failed();
    await handle.close();
    handle = undefined;
    return { temp, digest: hash.digest("hex"), size };
  } catch (e) {
    await handle?.close().catch(() => undefined);
    if (temp) await fs.unlink(temp).catch(() => undefined);
    throw e;
  } finally {
    signal.removeEventListener("abort", onAbort);
    await reader?.cancel().catch(() => undefined);
  }
}

async function hashFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * Move a finished download to its content-addressed name without ever
 * replacing a file. Returns true when this call created `target`, false when
 * an identical file was already there. The temp file is always removed.
 */
export async function placeDownloaded(file: DownloadedFile, target: string): Promise<boolean> {
  try {
    try {
      // A hard link appears whole or not at all and fails if the name is taken.
      await fs.link(file.temp, target);
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        if (code !== "EPERM" && code !== "ENOTSUP" && code !== "ENOSYS") throw e;
        // No hard links on this filesystem: exclusive copy, removed again if it fails midway.
        try {
          await fs.copyFile(file.temp, target, constants.COPYFILE_EXCL);
          return true;
        } catch (copyError) {
          if ((copyError as NodeJS.ErrnoException).code !== "EEXIST") {
            await fs.unlink(target).catch(() => undefined);
            throw copyError;
          }
        }
      }
    }
    const stat = await fs.lstat(target);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== file.size ||
        await hashFile(target) !== file.digest) throw new IpAssetError("artifact_invalid", true);
    return false;
  } finally { await fs.unlink(file.temp).catch(() => undefined); }
}
