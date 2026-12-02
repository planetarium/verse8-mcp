import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { DuplicateMessageError, invokeA2A } from "../a2a/client.js";
import { allowedDownloadUrl, configuredDownloadOrigins, IpAssetError } from "../util/ipAssetHttp.js";
import { DOWNLOAD_BUDGET_MS, downloadToTemp, placeDownloaded, sweepStaleDownloads, type DownloadedFile } from "../util/ipAssetDownload.js";
import { loadToken } from "../context/token.js";
import { atomicWriteFileSync } from "../util/atomicWrite.js";
import { isSafeAbsPath } from "../util/safePath.js";
import { LOGIN_HINT } from "../util/hints.js";

export const ipAssetsInputSchema = z.object({
  pool: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/),
  method: z.enum(["message/send", "message/stream", "tasks/get", "tasks/cancel", "tasks/resubscribe"]),
  text: z.string().min(1).max(64 * 1024).optional(),
  messageId: z.string().min(1).max(256).optional(),
  taskId: z.string().min(1).max(256).optional(),
  contextId: z.string().min(1).max(256).optional(),
  projectDir: z.string().refine(value => path.isAbsolute(value) && isSafeAbsPath(value)).optional(),
}).strict();
type Input = z.infer<typeof ipAssetsInputSchema>;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Linear scan: repeated-group regexes can exhaust V8's stack on multi-MiB assets. */
function isBase64(value: string): boolean {
  if (value.length % 4 !== 0) return false;
  let dataEnd = value.length;
  if (value.endsWith("==")) dataEnd -= 2;
  else if (value.endsWith("=")) dataEnd--;
  for (let index = 0; index < dataEnd; index++) {
    const code = value.charCodeAt(index);
    if (!((code >= 65 && code <= 90) || (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) || code === 43 || code === 47)) return false;
  }
  return dataEnd === value.length || dataEnd >= 2;
}

// Older attached projects may lack the ip-assets/ entry in .verse8/.gitignore.
async function ensureAssetIgnore(directory: string): Promise<void> {
  const ignore = path.join(directory, ".gitignore");
  let stat;
  try {
    stat = await fs.lstat(ignore);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    atomicWriteFileSync(ignore, "*\n", { mode: 0o600 });
    return;
  }
  if (!stat.isFile() || !["*", "*\n", "*\r\n"].includes(await fs.readFile(ignore, "utf8"))) {
    throw new IpAssetError("artifact_invalid");
  }
}

async function privateOutputDirectory(projectDir: string, namespace: string): Promise<string> {
  const root = await fs.realpath(projectDir);
  let current = root;
  for (const segment of [".verse8", "ip-assets", namespace]) {
    current = path.join(current, segment);
    await fs.mkdir(current, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => { if (e.code !== "EEXIST") throw e; });
    const stat = await fs.lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new IpAssetError("artifact_invalid");
    if (segment === "ip-assets") await ensureAssetIgnore(current);
  }
  return current;
}

/**
 * Saves the file parts of complete artifacts: inline bytes, and file URLs on
 * an operator-listed download origin. A file URL is never returned or logged.
 */
async function saveResults(results: Record<string, unknown>[], projectDir: string, namespace: string) {
  type ArtifactParts = { parts: unknown[]; complete: boolean; hasBase: boolean };
  const artifacts = new Map<string, ArtifactParts>();
  // Provider IDs are arbitrary strings; synthetic message IDs must never share their map.
  const messageParts: Array<[string, ArtifactParts]> = [];
  const messages: string[] = [];
  let messageBytes = 0;
  let messageIndex = 0;
  const addMessage = (message: Record<string, unknown>) => {
    if (Array.isArray(message.parts)) {
      messageParts.push([`message-${messageIndex++}`, { parts: message.parts, complete: true, hasBase: true }]);
    }
  };
  for (const result of results) {
    if (result.kind === "message") addMessage(result);
    if (result.kind === "task") {
      if (Array.isArray(result.history)) for (const m of result.history) if (object(m) && m.role === "agent") addMessage(m);
      if (Array.isArray(result.artifacts)) for (const artifact of result.artifacts) {
        if (!object(artifact) || typeof artifact.artifactId !== "string" || !Array.isArray(artifact.parts)) throw new IpAssetError("artifact_invalid", true);
        artifacts.set(artifact.artifactId, { parts: artifact.parts, complete: true, hasBase: true });
      }
    }
    if (object(result.status) && object(result.status.message)) addMessage(result.status.message);
    if (result.kind === "artifact-update") {
      const a = result.artifact;
      if (!object(a) || typeof a.artifactId !== "string" || !Array.isArray(a.parts)) throw new IpAssetError("artifact_invalid", true);
      const previous = artifacts.get(a.artifactId);
      artifacts.set(a.artifactId, { parts: result.append === true ? [...(previous?.parts ?? []), ...a.parts] : a.parts,
        complete: result.lastChunk === true && (result.append !== true || previous?.hasBase === true),
        hasBase: result.append !== true || previous?.hasBase === true });
    }
  }
  const pending: Array<{ artifactId: string; name: string; source: Buffer | URL; mimeType?: string }> = [];
  const origins = configuredDownloadOrigins();
  for (const [artifactId, artifact] of [...artifacts, ...messageParts]) {
    for (const part of artifact.parts) {
      if (!object(part)) throw new IpAssetError("artifact_invalid", true);
      if (part.kind === "text" && typeof part.text === "string" && messageBytes < 64 * 1024) {
        const text = part.text.slice(0, 64 * 1024 - messageBytes);
        messages.push(text); messageBytes += text.length;
      }
      if (part.kind !== "file") continue;
      const file = part.file;
      if (!object(file)) throw new IpAssetError("artifact_invalid", true);
      let url: URL | undefined;
      if (file.uri !== undefined) {
        // With no origin configured, a file URL is rejected as before URL delivery existed.
        if (file.bytes !== undefined || typeof file.uri !== "string" || origins?.size === 0) throw new IpAssetError("artifact_invalid", true);
        // INV-18: File URLs are fetched only from operator-listed origins.
        url = (origins && allowedDownloadUrl(file.uri, origins)) ?? undefined;
        if (!url) throw new IpAssetError("artifact_download_not_allowed", true);
      } else if (typeof file.bytes !== "string" || !isBase64(file.bytes)) throw new IpAssetError("artifact_invalid", true);
      if (!artifact.complete) continue;
      const source = url ?? Buffer.from(file.bytes as string, "base64");
      const name = typeof file.name === "string" ? path.basename(file.name).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) : "asset.bin";
      if (pending.length >= 128) throw new IpAssetError("artifact_invalid", true);
      pending.push({ artifactId, name: name || "asset.bin", source, ...(typeof file.mimeType === "string" ? { mimeType: file.mimeType } : {}) });
    }
  }
  const files: Array<{ artifactId: string; path: string; name: string; sizeBytes: number; mimeType?: string }> = [];
  if (pending.length) {
    const directory = await privateOutputDirectory(projectDir, namespace);
    const written: string[] = [];
    // Keyed by URL: a part repeated across history and status messages is fetched once.
    const downloads = new Map<string, DownloadedFile>();
    const linked = new Set<DownloadedFile>();
    try {
      // Every download finishes in a temp file before any file gets its final
      // name, so a failed link never removes a file another call may already use.
      let deadline: AbortSignal | undefined;
      for (const { source } of pending) {
        if (!(source instanceof URL) || downloads.has(source.href)) continue;
        if (!deadline) {
          deadline = AbortSignal.timeout(DOWNLOAD_BUDGET_MS);
          await sweepStaleDownloads(directory);
        }
        downloads.set(source.href, await downloadToTemp(source, directory, deadline));
      }
      for (const file of pending) {
        let target: string;
        let sizeBytes: number;
        if (file.source instanceof URL) {
          const downloaded = downloads.get(file.source.href)!;
          target = path.join(directory, `${downloaded.digest}-${file.name}`);
          sizeBytes = downloaded.size;
          if (await placeDownloaded(downloaded, target, linked.has(downloaded))) { written.push(target); linked.add(downloaded); }
        } else {
          const bytes = file.source;
          const digest = createHash("sha256").update(bytes).digest("hex");
          target = path.join(directory, `${digest}-${file.name}`);
          sizeBytes = bytes.length;
          try {
            await fs.writeFile(target, bytes, { flag: "wx", mode: 0o600 });
            written.push(target);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
            const stat = await fs.lstat(target);
            if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== bytes.length) throw new IpAssetError("artifact_invalid", true);
            const existing = await fs.readFile(target);
            if (!existing.equals(bytes)) throw new IpAssetError("artifact_invalid", true);
          }
        }
        files.push({ artifactId: file.artifactId, path: target, name: file.name, sizeBytes,
          ...(file.mimeType ? { mimeType: file.mimeType } : {}) });
      }
    } catch (e) { await Promise.all(written.map(target => fs.unlink(target).catch(() => undefined))); throw e;
    } finally { await Promise.all([...downloads.values()].map(file => fs.unlink(file.temp).catch(() => undefined))); }
  }
  return { files, messages, incompleteArtifacts: [...artifacts].filter(([, value]) => !value.complete).map(([id]) => id) };
}

export async function runIpAssets(input: Input, cwd = process.cwd()) {
  const projectDir = path.resolve(input.projectDir ?? cwd);
  const source = loadToken(projectDir);
  if (!source) return { ok: false, error: "not_logged_in", hint: LOGIN_HINT };
  const isMessage = input.method.startsWith("message/");
  if ((isMessage && !input.text) || (!isMessage && (!input.taskId || input.text || input.contextId || input.messageId))) {
    return { ok: false, error: "invalid_input", hint: "Messages require text; task operations require taskId only." };
  }
  const messageId = isMessage ? input.messageId ?? randomUUID() : undefined;
  let taskId = input.taskId;
  let contextId = input.contextId;
  let state: string | undefined;
  const observe = (result: Record<string, unknown>) => {
    if (result.kind === "task" && typeof result.id === "string") taskId = result.id;
    else if (typeof result.taskId === "string") taskId = result.taskId;
    if (typeof result.contextId === "string") contextId = result.contextId;
    if (object(result.status) && typeof result.status.state === "string") state = result.status.state;
  };
  const params: Record<string, unknown> = isMessage ? {
    ...(input.method === "message/send" ? { configuration: { blocking: false } } : {}),
    message: { kind: "message", role: "user", messageId, parts: [{ kind: "text", text: input.text }],
      ...(taskId ? { taskId } : {}), ...(contextId ? { contextId } : {}) },
  } : { id: taskId };
  try {
    const reply = await invokeA2A(input.pool, input.method, params, source, observe);
    const namespace = createHash("sha256").update(JSON.stringify([reply.resource, taskId ?? contextId ?? reply.requestId])).digest("hex");
    const assets = await saveResults(reply.results, projectDir, namespace);
    return { ok: true, pool: input.pool, messageId, taskId, contextId, state, ...assets };
  } catch (e) {
    const error = e instanceof IpAssetError ? e.code : "artifact_write_failed";
    if (e instanceof DuplicateMessageError) {
      taskId = e.taskId;
      // The caller may have reused the message ID in a different context.
      contextId = undefined;
    }
    let hint = taskId
      ? "Use tasks/get or tasks/resubscribe with the returned taskId. Do not automatically resend the message."
      : "Keep the messageId and pool for operator dispatch lookup. The message may have executed. Do not automatically resend it.";
    if (error === "artifact_write_failed" || error === "artifact_invalid") {
      hint = "Check the artifact data and local output directory before retrieving the task again.";
    } else if (error === "artifact_download_failed") {
      // Signed file links are short-lived; a task read issues new ones.
      hint = taskId
        ? "A file could not be downloaded from storage; its download link may have expired. Call tasks/get with the returned taskId to obtain a fresh link. Do not resend the message."
        : "A file could not be downloaded from storage and no task ID was returned to fetch it again. Keep the messageId and pool for operator lookup. Do not automatically resend the message.";
    } else if (error === "artifact_too_large") {
      hint = "A file delivered by URL exceeds the 64 MiB per-file limit and was not saved. Retrieving the task again will not help.";
    } else if (error === "artifact_download_not_allowed") {
      hint = "A file was delivered as a URL that is not HTTPS on an origin listed in VERSE8_IP_ASSET_DOWNLOAD_ORIGINS, or that setting is malformed. Nothing was fetched. Ask the operator to check the setting; an expired attachment can also appear this way.";
    } else if (e instanceof IpAssetError && !e.dispatched) {
      hint = "Check the token exchange and A2A endpoints, login and pool eligibility.";
    }
    return { ok: false, error, messageId, taskId, contextId, ...(e instanceof DuplicateMessageError ? { outcome: e.outcome } : {}), hint };
  }
}
