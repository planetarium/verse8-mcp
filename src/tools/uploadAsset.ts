import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { uploadAttachment } from "../api/agent8Backend.js";
import { detectAttachment } from "../context/attachment.js";
import { resolveVerseIdentity } from "../context/envFile.js";
import { loadToken } from "../context/token.js";
import { detectVerseProject } from "../context/verseProject.js";
import {
  detectContentType,
  isAllowedAttachmentExt,
} from "../format/attachmentExts.js";
import { resolveCdnPath } from "../format/assetShortcuts.js";
import { safeHint } from "../util/redact.js";
import { isSafeAbsPath } from "../util/safePath.js";
import { LOGIN_HINT } from "../util/hints.js";

/**
 * verse8_upload_asset — upload a single local file to the Verse8 CDN via
 * agent8-backend's /api/upload-attachment route.
 *
 * Preflight order (cheapest → most expensive):
 *   verse-project → token → attachment → env → file stat → extension →
 *   cdnPath resolution → multipart POST.
 *
 * This is the raw single-file upload: it does not touch `src/assets.json`
 * and does not record meme-api's `/v1/activity/upload-asset`. The web
 * editor's upload (several files, registered in `src/assets.json`, activity
 * recorded) is `verse8_assets` action `upload` (tools/assets.ts), which
 * reuses the gates below.
 *
 * The V8 asset convention uses `src/assets.json` as the single source of
 * truth for asset URLs; CDN subpaths vary per-template. This tool does NOT
 * impose a canonical subpath layout — callers must pass `cdnPath`
 * verbatim (after inspecting the project's existing manifest) and, after
 * upload, register the returned URL into `src/assets.json` themselves.
 */

export const uploadAssetInputSchema = z
  .object({
    filePath: z
      .string()
      .min(1)
      .describe(
        "Absolute path, or path relative to projectDir, of the local file to upload.",
      ),
    cdnPath: z
      .string()
      .min(1)
      .describe(
        "CDN subpath under the verse (e.g. 'assets/images', 'assets/3d/characters'). Required — inspect the project's src/assets.json first to match existing URL patterns. Must be relative (no leading '/'), no '..' segments, no NUL, and no '#', '?' or '%' (the backend puts it into the asset URL as text).",
      ),
    projectDir: z
      .string()
      .min(1)
      .refine(isSafeAbsPath, {
        message:
          "projectDir must not contain `..`, NUL byte, or redundant separators",
      })
      .optional()
      .describe(
        "Absolute path to the verse8 project. Defaults to process.cwd().",
      ),
    filename: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Override the filename sent to the backend. Defaults to basename(filePath). Must not contain path separators or NUL.",
      ),
  })
  .strict();

export type UploadAssetInput = z.infer<typeof uploadAssetInputSchema>;

export type UploadAssetResult =
  | {
      ok: true;
      url: string;
      filename: string;
      cdnPath: string;
      verse: string;
      sizeBytes: number;
      contentType: string;
    }
  | { ok: false; error: string; hint: string; [k: string]: unknown };

function fail(
  error: string,
  hint: string,
  extras: Record<string, unknown> = {},
): UploadAssetResult {
  return { ok: false, error, hint: safeHint(hint), ...extras };
}

function resolveInputPath(filePath: string, projectDir: string): string {
  return path.isAbsolute(filePath)
    ? filePath
    : path.resolve(projectDir, filePath);
}

// MCP-UP-2: `cdnPath` traversal rejected before the network
function isSafeFilename(name: string): boolean {
  if (name.length === 0) return false;
  if (name.indexOf(String.fromCharCode(0)) >= 0) return false;
  if (name.includes("/") || name.includes("\\")) return false;
  return true;
}

export type UploadFail = Extract<UploadAssetResult, { ok: false }>;

/**
 * Steps 1–4: the project gates every CDN upload passes (verse project →
 * token → attachment → verse env). Shared with `verse8_assets` upload.
 */
export function checkUploadProject(
  cwd: string,
): { ok: true; token: string; verse: string } | UploadFail {
  // 1. Verse project gate
  const project = detectVerseProject(cwd);
  if (!project.isVerse) {
    return fail(
      "not_a_verse_project",
      `${cwd} is not a verse8 project (missing .verse8/project.json or wrong origin).`,
    ) as UploadFail;
  }

  // 2. Token gate
  const token = loadToken(cwd);
  if (!token) {
    return fail(
      "not_logged_in",
      LOGIN_HINT,
    ) as UploadFail;
  }

  // 3. Attachment gate
  const attachment = detectAttachment(cwd);
  if (!attachment.attached) {
    return fail(
      "project_needs_attach",
      `project is not fully attached (${attachment.missing.join(", ")} missing). Call verse8_attach first.`,
      { missing: attachment.missing },
    ) as UploadFail;
  }

  // 4. The project's game: files are stored under its id, so two different
  // ids stop here too.
  const id = resolveVerseIdentity(cwd);
  if (!id.ok) return fail(id.error, id.hint) as UploadFail;
  const verse = id.verse;
  if (!verse) {
    return fail(
      "missing_verse_env",
      "VITE_AGENT8_VERSE is absent from <projectDir>/.agent8.lock and .env. Call verse8_attach to materialize it.",
    ) as UploadFail;
  }
  return { ok: true, token, verse };
}

export interface CheckedUploadFile {
  ok: true;
  absPath: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
}

/**
 * Steps 5–6: the local file checks every CDN upload passes (exists, regular
 * file, safe filename, extension on the ATTACHMENT_EXTS allowlist). Shared
 * with `verse8_assets` upload.
 */
export function checkUploadFile(
  filePath: string,
  cwd: string,
  filenameOverride?: string,
): CheckedUploadFile | UploadFail {
  // 5. Resolve + stat input file
  const absPath = resolveInputPath(filePath, cwd);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return fail("file_not_found", `cannot stat ${absPath}`) as UploadFail;
  }
  if (!stat.isFile()) {
    return fail("file_not_regular", `${absPath} is not a regular file`) as UploadFail;
  }

  // 6. Filename + extension
  const defaultName = path.basename(absPath);
  const filename = filenameOverride ?? defaultName;
  if (!isSafeFilename(filename)) {
    return fail(
      "cdn_path_invalid",
      "filename must not contain path separators or NUL",
    ) as UploadFail;
  }
  if (!isAllowedAttachmentExt(filename)) {
    return fail(
      "invalid_extension",
      `extension not in ATTACHMENT_EXTS allowlist (filename=${filename})`,
    ) as UploadFail;
  }
  return {
    ok: true,
    absPath,
    filename,
    contentType: detectContentType(filename),
    sizeBytes: stat.size,
  };
}

export async function runUploadAsset(
  input: UploadAssetInput,
  serverCwd: string = process.cwd(),
): Promise<UploadAssetResult> {
  const cwd = input.projectDir ?? serverCwd;

  const gate = checkUploadProject(cwd);
  if (!gate.ok) return gate;
  const { token, verse } = gate;

  const checked = checkUploadFile(input.filePath, cwd, input.filename);
  if (!checked.ok) return checked;
  const { absPath, filename, contentType } = checked;

  // 7. Resolve cdnPath
  const resolvedCdn = resolveCdnPath({ cdnPath: input.cdnPath });
  if (!resolvedCdn.ok) {
    return fail(resolvedCdn.error, resolvedCdn.hint);
  }

  // 8. Upload
  const buf = fs.readFileSync(absPath);
  const blob = new Blob([buf], { type: contentType });
  const resp = await uploadAttachment({
    file: blob,
    filename,
    cdnPath: resolvedCdn.cdnPath,
    verse,
    token,
  });
  if (!resp.ok) {
    return fail(resp.error, resp.hint, { status: resp.status });
  }

  return {
    ok: true,
    url: resp.url,
    filename,
    cdnPath: resolvedCdn.cdnPath,
    verse,
    sizeBytes: checked.sizeBytes,
    contentType,
  };
}
