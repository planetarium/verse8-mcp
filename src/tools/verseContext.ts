import * as path from "node:path";
import { z } from "zod";
import { isSafeCliValue, readPreviewVerse, resolveVerseIdentity } from "../context/envFile.js";
import { resolveToken, type TokenResolution, type TokenWhere } from "../context/token.js";
import { isSafeAbsPath } from "../util/safePath.js";
import { LOGIN_HINT } from "../util/hints.js";

/**
 * Shared inputs + resolution for tools that act on "this project's verse":
 * the verse id is the project's game (`resolveVerseIdentity`: `.agent8.lock`,
 * else `.env`; an error when the two name different games) unless the caller
 * names one, and the Verse8 login token from the usual lookup. A
 * preview lookup (`{ preview: true }`) instead takes the verse the preview
 * deploy uses: the client's env files in Vite's dev order, else
 * `.agent8.lock`, else `.env`.
 */

/** A verse id as the platform mints it (`<wallet>-<n>`) — one safe path segment. */
export const VERSE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export const projectDirField = z
  .string()
  .min(1)
  .refine(isSafeAbsPath, {
    message:
      "projectDir must not contain `..`, NUL byte, or redundant separators (rejected at MCP dispatch boundary)",
  })
  .optional()
  .describe("Absolute path to the verse8 project. Defaults to the MCP server's cwd.");

export const verseIdField = z
  .string()
  .regex(VERSE_ID, "verseId must be letters, digits, `_` or `-`")
  .optional()
  .describe("Verse id to act on. Defaults to the project's game: VITE_AGENT8_VERSE in <projectDir>/.agent8.lock, else .env.");

/**
 * `verseId` of verse8_gameserver, whose preview target accepts the same values
 * the preview deploy accepts from the env files (`isSafeCliValue`, so `.`
 * too), at most 128 characters, and never `.` or `..` alone (the gateway puts
 * the verse into one URL path segment). Its prod target still takes VERSE_ID
 * only: `resolveVerseContext` refuses anything else before a request.
 * verse8_deploy_status always looks up production, so it keeps verseIdField.
 */
export const previewVerseIdField = z
  .string()
  .max(128)
  .refine((v) => isSafeCliValue(v) && v !== "." && v !== "..", {
    message: 'verseId must be letters, digits, "_", "." or "-", not starting with "-"',
  })
  .optional();

/** Description of `verseId` for the tools that also look up the preview server. */
export const PREVIEW_VERSE_ID_DESCRIPTION =
  "Verse id to act on. Defaults to the project's game: VITE_AGENT8_VERSE in <projectDir>/.agent8.lock, else .env. A preview lookup uses the verse verse8_preview deploys to: the verse the client reads (.env.development.local > .env.development > .env.local > .env), else .agent8.lock, else .env — so it works without a .env verse.";

export type VerseContext =
  | {
      ok: true;
      projectDir: string;
      verseId: string;
      token: string;
      /** Where `token` came from, for the hint when the server rejects it. */
      tokenWhere: TokenWhere;
    }
  | { ok: false; error: "not_logged_in" | "missing_verse_env" | "invalid_input" | "verse_identity_mismatch"; hint: string };

/**
 * `auth` lets a caller that already resolved the token for this project
 * folder pass it in, so token and source come from one lookup.
 */
export function resolveVerseContext(
  input: { projectDir?: string; verseId?: string },
  serverCwd: string,
  auth?: TokenResolution,
  opts: { preview?: boolean } = {},
): VerseContext {
  if (opts.preview) return resolvePreviewContext(input, serverCwd, auth);
  const projectDir = path.resolve(input.projectDir ?? serverCwd);
  const { token, ...tokenWhere } = auth ?? resolveToken(projectDir);
  if (!token) {
    return {
      ok: false,
      error: "not_logged_in",
      hint: LOGIN_HINT,
    };
  }
  const id = input.verseId ? null : resolveVerseIdentity(projectDir);
  if (id && !id.ok) return { ok: false, error: id.error, hint: id.hint };
  const verseId = input.verseId ?? id?.verse;
  if (!verseId) {
    return {
      ok: false,
      error: "missing_verse_env",
      hint: `No verseId given and VITE_AGENT8_VERSE is absent from .agent8.lock and .env in ${projectDir}. Pass verseId, or projectDir of an attached verse8 project.`,
    };
  }
  // Production lookups take VERSE_ID only, explicit or from the project, as before
  // the preview lookups were loosened: verse8_gameserver's schema accepts
  // previewVerseIdField for its preview target, so a `.` id must stop here
  // before a production getVerse / gateway request.
  if (!VERSE_ID.test(verseId)) {
    return {
      ok: false,
      error: "invalid_input",
      hint: input.verseId
        ? "verseId must be letters, digits, `_` or `-` for a production lookup."
        : `VITE_AGENT8_VERSE in ${id?.file} contains unexpected characters.`,
    };
  }
  return { ok: true, projectDir, verseId, token, tokenWhere };
}

/**
 * The verse whose `-preview` copy verse8_preview deploys to: the caller's
 * `verseId` if given, else the verse the preview deploy resolves
 * (`readPreviewVerse`: the client's env files in Vite's dev order, so a
 * `.env.local` value wins over `.env`; without one, `.agent8.lock` > `.env`
 * as the deploy CLI resolves it).
 */
export function resolvePreviewVerse(
  input: { verseId?: string },
  projectDir: string,
):
  | { ok: true; verseId: string; file: string | null }
  | { ok: false; error: "invalid_input" | "missing_verse_env"; hint: string } {
  if (input.verseId) return { ok: true, verseId: input.verseId, file: null };
  const pv = readPreviewVerse(projectDir);
  if (!pv.value) {
    return {
      ok: false,
      error: "missing_verse_env",
      hint: `No verseId given and no VITE_AGENT8_VERSE in the env files (.env.development.local, .env.development, .env.local, .env) or .agent8.lock of ${projectDir}. Pass verseId, or projectDir of an attached verse8 project.`,
    };
  }
  // The preview deploy's value rule, so the lookup refuses exactly what the
  // deploy refuses (a leading "-" too, which VERSE_ID alone accepts).
  if (!isSafeCliValue(pv.value)) {
    return { ok: false, error: "invalid_input", hint: `VITE_AGENT8_VERSE in ${pv.file} contains unexpected characters.` };
  }
  return { ok: true, verseId: pv.value, file: pv.file };
}

/** `resolveVerseContext` for a preview lookup: the verse is the preview deploy's. */
function resolvePreviewContext(
  input: { projectDir?: string; verseId?: string },
  serverCwd: string,
  auth?: TokenResolution,
): VerseContext {
  const projectDir = path.resolve(input.projectDir ?? serverCwd);
  const { token, ...tokenWhere } = auth ?? resolveToken(projectDir);
  if (!token) return { ok: false, error: "not_logged_in", hint: LOGIN_HINT };
  const pv = resolvePreviewVerse(input, projectDir);
  if (!pv.ok) return pv;
  return { ok: true, projectDir, verseId: pv.verseId, token, tokenWhere };
}
