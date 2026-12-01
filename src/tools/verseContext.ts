import * as path from "node:path";
import { z } from "zod";
import { VERSE_KEY, readEnvValue, readEnvVerse } from "../context/envFile.js";
import { resolveToken, type TokenResolution, type TokenWhere } from "../context/token.js";
import { isSafeAbsPath } from "../util/safePath.js";
import { LOGIN_HINT } from "../util/hints.js";

/**
 * Shared inputs + resolution for tools that act on "this project's verse":
 * the verse id comes from `<projectDir>/.env` VITE_AGENT8_VERSE unless the
 * caller names one, and the Verse8 login token from the usual lookup.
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
  .describe(
    "Verse id to act on. Defaults to VITE_AGENT8_VERSE in <projectDir>/.env; a preview lookup uses the verse the client reads (.env.local / .env.development[.local] win over .env), where verse8_preview deploys.",
  );

export type VerseContext =
  | {
      ok: true;
      projectDir: string;
      verseId: string;
      token: string;
      /** Where `token` came from, for the hint when the server rejects it. */
      tokenWhere: TokenWhere;
    }
  | { ok: false; error: "not_logged_in" | "missing_verse_env" | "invalid_input"; hint: string };

/**
 * `auth` lets a caller that already resolved the token for this project
 * folder pass it in, so token and source come from one lookup.
 */
export function resolveVerseContext(
  input: { projectDir?: string; verseId?: string },
  serverCwd: string,
  auth?: TokenResolution,
): VerseContext {
  const projectDir = path.resolve(input.projectDir ?? serverCwd);
  const { token, ...tokenWhere } = auth ?? resolveToken(projectDir);
  if (!token) {
    return {
      ok: false,
      error: "not_logged_in",
      hint: LOGIN_HINT,
    };
  }
  const verseId = input.verseId ?? readEnvVerse(projectDir);
  if (!verseId) {
    return {
      ok: false,
      error: "missing_verse_env",
      hint: `No verseId given and VITE_AGENT8_VERSE is absent from ${path.join(projectDir, ".env")}. Pass verseId, or projectDir of an attached verse8 project.`,
    };
  }
  if (!VERSE_ID.test(verseId)) {
    return { ok: false, error: "invalid_input", hint: "VITE_AGENT8_VERSE in .env contains unexpected characters." };
  }
  return { ok: true, projectDir, verseId, token, tokenWhere };
}

/**
 * The verse whose `-preview` copy verse8_preview deploys to: the caller's
 * `verseId` if given, else VITE_AGENT8_VERSE as the game client reads it
 * during development (env files in Vite's dev order, so a `.env.local` value
 * wins over `.env`). Falls back to the `.env` verse when no file sets one.
 */
export function resolvePreviewVerse(
  input: { verseId?: string },
  ctx: { projectDir: string; verseId: string },
): { ok: true; verseId: string; file: string | null } | { ok: false; error: "invalid_input"; hint: string } {
  if (input.verseId) return { ok: true, verseId: input.verseId, file: null };
  const client = readEnvValue(ctx.projectDir, VERSE_KEY);
  if (!client.value) return { ok: true, verseId: ctx.verseId, file: ".env" };
  if (!VERSE_ID.test(client.value)) {
    return { ok: false, error: "invalid_input", hint: `VITE_AGENT8_VERSE in ${client.file} contains unexpected characters.` };
  }
  return { ok: true, verseId: client.value, file: client.file };
}
