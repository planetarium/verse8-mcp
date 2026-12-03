import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { z } from "zod";
import { gatewayGet } from "../api/gameserverGateway.js";
import { getVerse } from "../api/v8MemeApi.js";
import { rejectedTokenHint } from "../context/token.js";
import { redactHead, safeErrorHint } from "../util/redact.js";
import {
  PREVIEW_VERSE_ID_DESCRIPTION,
  previewVerseIdField,
  projectDirField,
  resolvePreviewVerse,
  resolveVerseContext,
} from "./verseContext.js";

/**
 * `verse8_deploy_status` — what is live: the published commit (playUrl
 * `sha` / `buildAt`), the latest release note, how the local checkout
 * relates to that commit, and the prod / preview game server state.
 * Read-only.
 */

export const deployStatusInputSchema = z
  .object({
    projectDir: projectDirField,
    verseId: previewVerseIdField.describe(PREVIEW_VERSE_ID_DESCRIPTION),
  })
  .strict();

export type DeployStatusInput = z.infer<typeof deployStatusInputSchema>;

/** Not served by any API today — said in every answer so nobody guesses. */
export const SERVER_UPLOAD_TIME_NOTE =
  "Not available: the game-server gateway exposes no upload time for server.js (that needs a backend endpoint). verse8_deploy and the web editor upload server.js to prod on every publish, so publishedAt is the last prod server upload as long as publishes only go through them. Preview uploads keep no upload time.";

export interface PlayUrlInfo {
  sha: string | null;
  buildAt: string | null;
}

/** `sha` and `buildAt` (ms epoch) from a published playUrl. */
export function parsePlayUrl(playUrl: string | undefined | null): PlayUrlInfo {
  if (!playUrl) return { sha: null, buildAt: null };
  try {
    const u = new URL(playUrl);
    const sha = u.searchParams.get("sha");
    const ms = Number(u.searchParams.get("buildAt"));
    return {
      sha: sha && /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null,
      buildAt: Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null,
    };
  } catch {
    return { sha: null, buildAt: null };
  }
}

function git(cwd: string, args: string[]): string | null {
  try {
    // --no-optional-locks: a read-only status must not refresh (rewrite) the index.
    return execFileSync("git", ["--no-optional-locks", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

export interface LocalRelation {
  head: string | null;
  /** The published sha exists in this clone. */
  publishedCommitKnown: boolean;
  /** HEAD contains the published commit. */
  publishedIsAncestorOfHead: boolean | null;
  /** Commits on HEAD after the published one. */
  commitsSincePublished: number | null;
  uncommittedPaths: number;
}

export function relateLocalToPublished(cwd: string, sha: string | null): LocalRelation {
  const head = git(cwd, ["rev-parse", "HEAD"]);
  const status = git(cwd, ["status", "--porcelain", "--untracked-files=all", "--", "."]);
  const uncommittedPaths = status ? status.split(/\r?\n/).filter(Boolean).length : 0;
  if (!sha || !head) {
    return { head, publishedCommitKnown: false, publishedIsAncestorOfHead: null, commitsSincePublished: null, uncommittedPaths };
  }
  const known = git(cwd, ["cat-file", "-e", `${sha}^{commit}`]) !== null;
  if (!known) {
    return { head, publishedCommitKnown: false, publishedIsAncestorOfHead: null, commitsSincePublished: null, uncommittedPaths };
  }
  const ancestor = git(cwd, ["merge-base", "--is-ancestor", sha, "HEAD"]) !== null;
  const count = ancestor ? Number(git(cwd, ["rev-list", "--count", `${sha}..HEAD`])) : null;
  return {
    head,
    publishedCommitKnown: true,
    publishedIsAncestorOfHead: ancestor,
    commitsSincePublished: count !== null && Number.isFinite(count) ? count : null,
    uncommittedPaths,
  };
}

/** A game server's state, plus the gateway's HTTP status when it refused. */
async function serverStateWithStatus(
  verse: string,
  token: string,
): Promise<{ state: Record<string, unknown>; status?: number }> {
  try {
    const view = await gatewayGet<{ version?: string | null }>(verse, "/server-view", token);
    if (!view.ok) return { state: { verse, error: `HTTP ${view.status}: ${view.error}` }, status: view.status };
    const overview = await gatewayGet<{ state?: string }>(verse, "/overview", token);
    return {
      state: {
        verse,
        version: view.data.version ?? null,
        state: overview.ok ? overview.data.state ?? null : null,
      },
    };
  } catch (e) {
    return { state: { verse, error: safeErrorHint(e) } };
  }
}

async function serverState(verse: string, token: string): Promise<Record<string, unknown>> {
  return (await serverStateWithStatus(verse, token)).state;
}

export type DeployStatusResult =
  /** `verseId` and `published` are null when `.env` has no verse and only the preview was looked up. */
  | { ok: true; verseId: string | null; published: boolean | null; [k: string]: unknown }
  | { ok: false; error: string; hint: string; status?: number };

export async function runDeployStatus(
  input: DeployStatusInput,
  serverCwd: string = process.cwd(),
): Promise<DeployStatusResult> {
  const ctx = resolveVerseContext(input, serverCwd);
  // The preview server is where verse8_preview deployed it: the verse the
  // client reads (a `.env.local` can override `.env`, or be the only file
  // that sets it), else the one the deploy CLI fell back to.
  const pv = resolvePreviewVerse(input, path.resolve(input.projectDir ?? serverCwd));
  if (!ctx.ok) {
    // No `.env` verse, so nothing is published from here (verse8_deploy
    // publishes the `.env` verse), but a preview may still be deployed.
    if (ctx.error !== "missing_verse_env") return ctx;
    // The preview verse is the one to fix (e.g. an unusable `.env.local`
    // value), so its hint goes back, as verse8_gameserver's preview does.
    if (!pv.ok) return pv.error === "invalid_input" ? pv : ctx;
    const pctx = resolveVerseContext(input, serverCwd, undefined, { preview: true });
    if (!pctx.ok) return pctx;
    // The only upstream call here is the gateway: a refused login has to end
    // as it does on the getVerse path, not as an odd preview error.
    const preview = await serverStateWithStatus(`${pv.verseId}-preview`, pctx.token);
    if (preview.status === 401 || preview.status === 403) {
      return {
        ok: false,
        error: preview.status === 401 ? "unauthorized" : "forbidden",
        status: preview.status,
        hint: `The game server gateway refused the preview lookup (${String(preview.state.error)})${preview.status === 401 ? `. ${rejectedTokenHint(pctx.tokenWhere)}.` : ""}`,
      };
    }
    return {
      ok: true,
      verseId: null,
      // Not looked up: there is no .env verse to ask about.
      published: null,
      hint: `${ctx.hint} Only the preview server (${pv.verseId}-preview, from ${pv.file}) is looked up; whether any verse is published was not checked (verse8_deploy publishes the .env verse).`,
      local: relateLocalToPublished(pctx.projectDir, null),
      gameServer: {
        prod: { verse: null, error: ctx.hint },
        preview: preview.state,
        serverCodeUploadedAt: null,
        serverCodeUploadedAtNote: SERVER_UPLOAD_TIME_NOTE,
      },
    };
  }
  let verse;
  try {
    verse = await getVerse(ctx.verseId, ctx.token);
  } catch (e) {
    return { ok: false, error: "upstream_unreachable", hint: safeErrorHint(e) };
  }
  const [prodServer, previewServer] = await Promise.all([
    serverState(ctx.verseId, ctx.token),
    pv.ok ? serverState(`${pv.verseId}-preview`, ctx.token) : Promise.resolve({ verse: null, error: pv.hint }),
  ]);
  const gameServer = { prod: prodServer, preview: previewServer, serverCodeUploadedAt: null, serverCodeUploadedAtNote: SERVER_UPLOAD_TIME_NOTE };

  if (!verse.ok) {
    if (verse.status === 404) {
      return {
        ok: true,
        verseId: ctx.verseId,
        published: false,
        hint: "This verse has never been published (verse8_deploy makes the first deploy).",
        local: relateLocalToPublished(ctx.projectDir, null),
        gameServer,
      };
    }
    const error = verse.status === 401 ? "unauthorized" : verse.status === 403 ? "forbidden" : "upstream_error";
    return { ok: false, error, status: verse.status, hint: `GET /v1/verse/verseId failed: HTTP ${verse.status} ${redactHead(verse.body, 200)}${verse.status === 401 ? `. ${rejectedTokenHint(ctx.tokenWhere)}.` : ""}` };
  }

  const v = verse.data;
  const { sha, buildAt } = parsePlayUrl(v.playUrl);
  const note = v.latestReleaseNote as Record<string, unknown> | null | undefined;
  return {
    ok: true,
    verseId: ctx.verseId,
    published: true,
    isOwner: v.isOwner ?? null,
    title: v.title ?? null,
    visibility: v.visibility ?? null,
    reviewStatus: (v.reviewStatus as string | undefined) ?? null,
    publishedSha: sha,
    publishedAt: buildAt,
    playUrl: v.playUrl ?? null,
    latestReleaseNote: note
      ? {
          buildVersion: note.buildVersion ?? null,
          title: note.title ?? null,
          releaseTypes: note.releaseTypes ?? null,
          createdAt: note.createdAt ?? null,
          reviewStatus: note.reviewStatus ?? null,
        }
      : null,
    local: relateLocalToPublished(ctx.projectDir, sha),
    gameServer,
  };
}
