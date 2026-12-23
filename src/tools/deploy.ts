import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import {
  checkVerseIdAvailable,
  createVerse,
  getVerse,
  updateVerse,
  type VerseInfo,
} from "../api/v8MemeApi.js";
import { detectAttachment } from "../context/attachment.js";
import { resolveVerseIdentity } from "../context/envFile.js";
import { resolveJamProject, type JamProject } from "../context/msuProject.js";
import { rejectedTokenHint, resolveToken, type TokenWhere } from "../context/token.js";
import { detectVerseProject } from "../context/verseProject.js";
import { parseV8CommitMessage } from "../format/v8CommitMessage.js";
import { sanitizeChildEnv } from "../util/childEnv.js";
import { deployCliCommand } from "../util/deployCli.js";
import { resolveAgent8Pin } from "../util/gameserverPin.js";
import { safeErrorHint, safeHint } from "../util/redact.js";
import { stepUsesShell, unsafeShellTokens } from "../util/shellArgv.js";
import { LOGIN_HINT } from "../util/hints.js";
import {
  checkpointInputSchema,
  readGitVerse,
  runCheckpoint,
  type CheckpointResult,
} from "./checkpoint.js";
import {
  buildWebEditorLink,
  getCreateBaseUrl,
  deriveProjectPathFromOrigin,
  detectGameserver,
} from "./preview.js";
import { confirmGate, isCancelledNow, isConfirmed, planId, rereadWith, runConditionOf, type ConfirmHost, type Plan, type PlanProbe } from "./creatorOps.js";
import { uploadLocalMedia, validateLocalMedia } from "./uploadThumbnail.js";
import {
  DEPLOYED_FILE,
  ENV_FILE,
  LOCK_FILE,
  deployCliScript,
  deployInputProblem,
  deployedKind,
  readDeployedFile,
  writeDeployedFile,
  type CheckedFolder,
  type CommittedFile,
} from "./deployGuard.js";
import type { ThemeColors } from "../api/verse8Web.js";
import {
  readOfficialTags,
  readReleaseTypeOptions,
  readThemeColors,
  rejectedTagsHint,
  officialTagsNotice,
  lookUpTags,
  matchTags,
  type OfficialTags,
  type ReleaseTypeOptions,
  type TagLookup,
  releaseTypeFallbackNotice,
  reservedTags,
  themeColorStandInWarning,
  RELEASE_NOTE_TYPES,
  tagOptionsOf,
  themeColorFailedWarning,
  themeColorPlaceholder,
  themeColorSource,
  unknownReleaseTypes,
} from "./publishInfo.js";

/**
 * verse8_deploy — publish the project to Verse8 (first deploy or update),
 * replicating the web editor's Launch flow without a browser:
 *
 *   1. resolve mode   GET /v1/verse/verseId (404 → first, 200 → update)
 *   2. checkpoint     V8 commit of pending changes (playUrl pins the sha)
 *   3. media          thumbnailPath / videoPath → contents.verse8.io
 *   4. build          rm -rf dist → install → `bun run build --base ./`
 *                     → `@agent8/gameserver-node build` (gameserver projects)
 *                     — in the project folder, or with `buildFrom: "head"`
 *                     in a temporary clean checkout of the checkpoint's
 *                     HEAD (the sha playUrl records, read once)
 *   5. upload         `@agent8/deploy --prod --verse <id> --account <acct>`
 *   6. publish        theme colors (POST /api/analyze-image) when the cover
 *                     changes with no video or a video is added — from the
 *                     new cover, else the current one (publishInfo) — then,
 *                     after an update re-reads the game,
 *                     POST /v1/verse/create | /v1/verse/update/:verseId
 *
 * Before step 2 the run condition is checked (creatorOps RUN_RULES): a deploy
 * that widens who can see the game asks the user in the host's own prompt.
 * Before step 6 an update reads the game again and publishes from that
 * reading; if it would then widen the visibility in a way the user did not
 * confirm, it stops without publishing.
 *
 * Mirrors agent8 container-agent deploy (message-handler.ts
 * handleDeployOperation + deploy-command.ts) and verse8-vibe's publish
 * handler (creator/editor/page.tsx).
 *
 * The verse id is NEVER re-minted here: VX Shop products, the deployed
 * server.js ($onItemPurchased) and crossramp setup are all keyed by the
 * verse id, so silently switching ids would orphan them. Conflicts stop
 * with an error instead.
 */

const GAMES_BASE_URL = "https://agent8-games.verse8.io";
/**
 * Reading the game again before the publish call: how many tries, the wait
 * before try n (× n), and the time one try may take before it is aborted.
 * Exported so a test can shorten the waits.
 *
 * tryMs is not measured — the response times of this API have not been
 * recorded. It is the limit this server already gives one JSON request to
 * a Verse8 API (gameserverGateway's REQUEST_TIMEOUT_MS, 20 s; the token
 * exchange uses 15 s). The read stands between a finished upload and its
 * publish, so a slow answer that would have come is worth waiting for: 5 s
 * threw such answers away. Everything together is bounded by
 * rereadTotalMs() — 61.2 s with these values.
 */
export const REREAD = { tries: 3, waitMs: 400, tryMs: 20_000 };
/** The longest the whole read can take: every try at its limit, plus the waits between them. */
export function rereadTotalMs(): number {
  return REREAD.tries * REREAD.tryMs + (REREAD.waitMs * REREAD.tries * (REREAD.tries - 1)) / 2;
}
const PUBLISH_ALLOWED_SYSTEM_TAGS = new Set(["__MSU", "__9C", "__review_required"]);
const JAM_SYSTEM_TAGS: Record<NonNullable<JamProject>, string[]> = {
  MSU: ["__MSU", "__review_required"],
  "9C": ["__9C", "__review_required"],
};
/** Paths listed in the `buildFrom: "head"` without-`files` warning; the rest are counted. */
const CHECKPOINT_PATHS_SHOWN = 10;
const NINE_CHRONICLES_REVIEW_WARNING =
  "This update adds `__review_required`, which sends the game to review and may hide it until it is approved. Confirm with the user before deploying.";
export { RELEASE_NOTE_TYPES };
export type ReleaseNoteType = (typeof RELEASE_NOTE_TYPES)[number];
/**
 * Field limits of the web publish dialog (verse8-vibe
 * `GAME_INFO_FORM_LENGTH`). The server accepts less (title + description
 * only), but the web is the product contract — release note types feed the
 * web's release-note components and follower notifications — so the MCP
 * enforces the same shape. Strict → lenient is backward compatible; the
 * reverse is not.
 */
export const WEB_PUBLISH_FORM = {
  TITLE_MIN: 4,
  TITLE_MAX: 50,
  SHORT_DESCRIPTION_MAX: 100,
  DESCRIPTION_MAX: 1000,
  TAGS_MAX: 5,
  RELEASE_NOTE_TITLE_MAX: 50,
  RELEASE_NOTE_DESCRIPTION_MAX: 1000,
  RELEASE_NOTE_TYPES_MAX: 3,
} as const;
/**
 * Tokens of `installCommand` that could be interpreted by a shell. The
 * command is split on whitespace and runs through the shell on Windows
 * (`stepsUseShell`), so it is checked with the same charset as
 * verse8_preview's preflight — here up front, before any network call.
 */
export function unsafeInstallCommandTokens(installCommand: string): string[] {
  return unsafeShellTokens(installCommand.trim().split(/\s+/));
}

export const deployInputSchema = checkpointInputSchema
  .extend({
    title: z
      .string()
      .min(WEB_PUBLISH_FORM.TITLE_MIN)
      .max(WEB_PUBLISH_FORM.TITLE_MAX)
      .optional()
      .describe("Verse title (4–50 chars, same as the web dialog). Required on first deploy; defaults to the current title on update."),
    shortDescription: z
      .string()
      .max(WEB_PUBLISH_FORM.SHORT_DESCRIPTION_MAX)
      .optional()
      .describe("One-line game preview text (≤100 chars)."),
    description: z
      .string()
      .max(WEB_PUBLISH_FORM.DESCRIPTION_MAX)
      .optional()
      .describe("Full verse description (≤1000 chars)."),
    thumbnailPath: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Local cover image (png/jpg/jpeg/gif/webp, ≤4 MB), absolute or relative to projectDir. Uploaded to contents.verse8.io and sent as imageUrl. First deploy needs this or imageUrl.",
      ),
    imageUrl: z
      .string()
      .url()
      .optional()
      .describe("Already-hosted cover image URL (e.g. from verse8_upload_thumbnail). Mutually exclusive with thumbnailPath."),
    videoPath: z
      .string()
      .min(1)
      .optional()
      .describe("Local preview video (mp4, ≤10 MiB). Uploaded and sent as videoUrl."),
    videoUrl: z
      .string()
      .url()
      .optional()
      .describe("Already-hosted preview video URL. Mutually exclusive with videoPath."),
    visibility: z
      .enum(["Public", "Unlisted", "Private"])
      .optional()
      .describe("Public (listed), Unlisted (link only), Private (owner only). First deploy default Public; update keeps the current value."),
    tags: z
      .array(z.string().min(1).max(50))
      .max(WEB_PUBLISH_FORM.TAGS_MAX)
      .optional()
      .describe(
        "User tags (1–5, each ≤50 characters with no comma, no `__` prefix). First deploy needs at least one; update keeps the current user tags when omitted. Prefer existing tags (dryRun lists them as tagOptions); one that matches an existing tag in another letter case is sent with the existing spelling. A new tag the web could not type (over 15 characters, characters other than letters, digits and spaces) is still sent, with a notice.",
      ),
    allowRemix: z.boolean().optional(),
    isMobileSupported: z.boolean().optional(),
    releaseNoteTitle: z
      .string()
      .min(1)
      .max(WEB_PUBLISH_FORM.RELEASE_NOTE_TITLE_MAX)
      .optional()
      .describe("Release note title (≤50 chars). Required on every deploy, like the web dialog's Notes step."),
    releaseNoteTypes: z
      .array(z.enum(RELEASE_NOTE_TYPES))
      .min(1)
      .max(WEB_PUBLISH_FORM.RELEASE_NOTE_TYPES_MAX)
      .optional()
      .describe("1–3 release note types the server offers (dryRun returns them as releaseNoteTypeOptions). Required on every deploy."),
    releaseNoteDescription: z
      .string()
      .min(1)
      .max(WEB_PUBLISH_FORM.RELEASE_NOTE_DESCRIPTION_MAX)
      .optional()
      .describe("Release note body (≤1000 chars). Required on every deploy."),
    sendNotificationToFollowers: z
      .boolean()
      .default(false)
      .describe("Notify followers about this release. Default false (same as the web dialog)."),
    installCommand: z
      .string()
      .min(1)
      .default("bun update")
      .describe("Dependency sync before the build. Default `bun update` (same as the web editor). Plain argv only — no shell operators."),
    buildFrom: z
      .enum(["workingTree", "head"])
      .default("workingTree")
      .describe(
        "Where install / build / upload run. Both modes deploy the checkpoint commit, and without `files` the checkpoint commits every change in the project folder (`git add -A`) — another session's edits in the same folder included. When another session shares the folder, pass `files` to scope that commit. workingTree (default): the project folder as it is during the build, so paths the commit left out and edits made after it ship too; a warning counts the ones present when the build starts (usually none without `files`). head: a temporary clean checkout of the deployed commit (HEAD read once after the checkpoint; playUrl records the same sha), so only that commit ships; untracked local files @agent8/deploy reads (.env*, .agent8.lock, .crossramp, .secret, .deployed) are copied in and .deployed is copied back. head without `files` warns and lists the paths the checkpoint committed. Slower: dependencies install from scratch.",
      ),
    stepTimeoutMs: z
      .number()
      .int()
      .min(5_000)
      .max(1_800_000)
      .default(600_000)
      .describe("Per-step timeout for install / build / upload. Default 600000 (10 min)."),
    dryRun: z
      .boolean()
      .default(false)
      .describe(
        "When true, only resolve first-vs-update, validate metadata and return the planned steps + publish body, plus the server's releaseNoteTypeOptions and tagOptions (existing tags) to pick from. No commit, upload, build, publish or theme color read.",
      ),
  })
  .strict();

export type DeployInput = z.infer<typeof deployInputSchema>;

export type DeployMode = "first" | "update";

export interface DeployStepResult {
  command: string;
  durationMs: number;
  exitCode: number;
  stdoutTail?: string;
  stderrTail?: string;
}

export type DeployResult =
  | {
      ok: true;
      dryRun: boolean;
      mode: DeployMode;
      verseId: string;
      playUrl: string;
      publishBody: Record<string, unknown>;
      plannedSteps?: string[];
      /** dryRun: what the real run needs — `user_confirm` when it widens who can see the game. */
      runCondition?: "preview" | "user_confirm";
      /** dryRun: the one-line prompt the user is asked before a user_confirm run. */
      confirmation?: string;
      /** dryRun: the release note types the server offers (the web dialog's list). */
      releaseNoteTypeOptions?: string[];
      /** dryRun: the most used existing tags (the web tag picker's list); null when it could not be read. */
      tagOptions?: string[] | null;
      /** Given tags sent with the spelling of an existing tag. */
      tagsMatched?: Array<{ from: string; to: string }>;
      commit?: CheckpointResult;
      steps?: DeployStepResult[];
      verse?: VerseInfo;
      msu: boolean;
      nineChronicles: boolean;
      warnings: string[];
      /**
       * What the server's lists could not tell (a list that could not be
       * read, a search that may have missed a tag). Unlike `warnings`, these
       * say nothing about the listing and need no confirmation.
       */
      notices?: string[];
    }
  | {
      ok: false;
      stage: string;
      error: string;
      hint: string;
      [k: string]: unknown;
    };

function fail(
  stage: string,
  error: string,
  hint: string,
  extras: Record<string, unknown> = {},
): DeployResult {
  return { ok: false, stage, error, hint: safeHint(hint), ...extras };
}

/**
 * The game, read with a limit of `ms`. At the limit the request itself is
 * aborted (not left running with its answer ignored), and the error says
 * that it was the limit, not the network.
 */
async function getVerseWithin(verseId: string, token: string, ms: number): Promise<Awaited<ReturnType<typeof getVerse>>> {
  // A timer of its own, not AbortSignal.timeout(): that one is unref'd, so
  // it does not keep the process alive, and the limit must hold even when
  // nothing else does.
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return await getVerse(verseId, token, ctl.signal);
  } catch (e) {
    if (ctl.signal.aborted) throw new Error(`no answer within ${Math.round(ms / 100) / 10} s (the request was cancelled)`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

function dropUndefined(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/**
 * Final `tag` array for the publish body. Server rules (g2-sync
 * verseTag.service): ≤5 user tags, and the only `__` tags a user may send
 * are `__MSU` / `__9C` / `__review_required` — any other system tag on the existing
 * verse (admin-owned) must be left out or the update is rejected; the
 * server keeps those itself.
 */
export function buildPublishTags(
  inputTags: string[] | undefined,
  existingTags: string[] | undefined,
  jam: JamProject,
): string[] {
  const existing = existingTags ?? [];
  const userTags = inputTags ?? existing.filter((t) => !t.startsWith("__"));
  const systemTags = existing.filter((t) => PUBLISH_ALLOWED_SYSTEM_TAGS.has(t));
  if (jam) systemTags.push(...JAM_SYSTEM_TAGS[jam]);
  return [...new Set([...userTags, ...systemTags])];
}

export function buildPlayUrl(
  verseId: string,
  sha: string | null,
  projectPath: string | null,
  buildAt: number,
): string {
  const qs = new URLSearchParams();
  if (projectPath) qs.set("chatId", projectPath);
  if (sha) qs.set("sha", sha);
  qs.set("buildAt", String(buildAt));
  return `${GAMES_BASE_URL}/${encodeURIComponent(verseId)}/index.html?${qs.toString()}`;
}

export interface PublishFields {
  title?: string;
  shortDescription?: string;
  description?: string;
  imageUrl?: string;
  videoUrl?: string;
  visibility?: "Public" | "Unlisted" | "Private";
  allowRemix?: boolean;
  isMobileSupported?: boolean;
  releaseNoteTitle?: string;
  releaseNoteTypes?: string[];
  releaseNoteDescription?: string;
  sendNotificationToFollowers: boolean;
  /**
   * Theme colors (publishInfo themeColorSource): read when the cover changes
   * with no video, or a video is added, from the new cover or else the
   * current one. Left out otherwise (a new cover while a video stays, nothing
   * shown changed, the cover or video changed on the web during the build)
   * and when the read fails. On an update the server then keeps the stored
   * colors (g2-sync saves the update DTO spread over the current row). The
   * web's update paths leave `colors` out the same way when they have none:
   * the editor's publish dialog goes through updateGame, which sends
   * `colors` only when set (verse8-vibe services/api.ts), and the General tab
   * likewise. Only the web's first publish (publishGame) sends `colors: null`;
   * a first deploy here is created without them. A string is a dryRun
   * placeholder.
   */
  colors?: ThemeColors | string;
}

/** Request body for /v1/verse/create (first) or /v1/verse/update/:id. */
export function buildPublishBody(args: {
  mode: DeployMode;
  verseId: string;
  playUrl: string;
  fields: PublishFields;
  tags: string[];
  existing: VerseInfo | null;
  parentVerseId: string | null;
}): Record<string, unknown> {
  const { mode, fields, existing } = args;
  const common = {
    shortDescription: fields.shortDescription ?? existing?.shortDescription,
    playUrl: args.playUrl,
    tag: args.tags,
    releaseNoteTitle: fields.releaseNoteTitle,
    releaseNoteTypes: fields.releaseNoteTypes,
    releaseNoteDescription: fields.releaseNoteDescription,
    sendNotificationToFollowers: fields.sendNotificationToFollowers,
    colors: fields.colors,
  };
  if (mode === "first") {
    return dropUndefined({
      verseId: args.verseId,
      title: fields.title,
      description: fields.description ?? "",
      imageUrl: fields.imageUrl,
      videoUrl: fields.videoUrl,
      category: "ALL",
      parentVerseId: args.parentVerseId ?? undefined,
      isPublic: true,
      visibility: fields.visibility ?? "Public",
      allowRemix: fields.allowRemix ?? false,
      isMobileSupported: fields.isMobileSupported ?? false,
      ...common,
    });
  }
  return dropUndefined({
    title: fields.title ?? existing?.title,
    description: fields.description ?? existing?.description,
    imageUrl: fields.imageUrl ?? existing?.imageUrl,
    videoUrl: fields.videoUrl ?? existing?.videoUrl,
    category: existing?.category ?? "ALL",
    isPublic: existing?.isPublic ?? true,
    visibility: fields.visibility ?? existing?.visibility ?? "Public",
    allowRemix: fields.allowRemix ?? existing?.allowRemix,
    isMobileSupported: fields.isMobileSupported ?? existing?.isMobileSupported,
    ...common,
  });
}

/** `verse-from-<parentVerseId>` git tag marks a remix (web editor convention). */
export function readParentVerseId(projectDir: string): string | null {
  try {
    const out = execFileSync("git", ["tag", "-l", "verse-from-*"], {
      cwd: projectDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const first = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    return first ? first.slice("verse-from-".length) || null : null;
  } catch {
    return null;
  }
}

/**
 * The sha pinned in the live verse's playUrl (`…/index.html?sha=<sha>`), i.e.
 * the commit the last deploy was built from. null on first deploy or when
 * the URL carries no sha.
 */
export function readDeployedSha(existing: VerseInfo | null): string | null {
  const playUrl = existing?.playUrl;
  if (typeof playUrl !== "string" || playUrl.length === 0) return null;
  try {
    const sha = new URL(playUrl).searchParams.get("sha");
    return sha && /^[0-9a-f]{7,40}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * Publish fields the web dialog requires and the caller has not supplied.
 * First deploy: Info (title, ≥1 visible tag) + Visuals (cover) + Notes
 * (release note title / types / description). Update: Notes every time;
 * the rest falls back to the live verse.
 */
export function missingPublishFields(
  mode: DeployMode,
  input: Pick<
    DeployInput,
    "title" | "thumbnailPath" | "imageUrl" | "tags" | "releaseNoteTitle" | "releaseNoteTypes" | "releaseNoteDescription"
  >,
  existing: VerseInfo | null,
): string[] {
  const missing: string[] = [];
  const visibleTags = (input.tags ?? existing?.tag ?? []).filter((t) => !t.startsWith("__"));
  if (!input.title && !(mode === "update" && existing?.title)) missing.push("title");
  if (visibleTags.length === 0) missing.push("tags");
  if (!input.thumbnailPath && !input.imageUrl && !(mode === "update" && existing?.imageUrl)) {
    missing.push("thumbnailPath or imageUrl");
  }
  if (!input.releaseNoteTitle) missing.push("releaseNoteTitle");
  if (!input.releaseNoteTypes || input.releaseNoteTypes.length === 0) missing.push("releaseNoteTypes");
  if (!input.releaseNoteDescription) missing.push("releaseNoteDescription");
  return missing;
}

const RELEASE_TYPE_KEYWORDS: Record<ReleaseNoteType, RegExp> = {
  BugFixes: /\b(fix|fixed|fixes|bug|bugs|crash|crashes|error|errors|broken|glitch|regression|patch)\b|수정|버그|오류|크래시/i,
  Balance: /\b(balance|balanced|rebalance|nerf|buff|difficulty|tuning|tuned|damage|cooldown|spawn rate)\b|밸런스|난이도|너프|버프/i,
  Events: /\b(event|events|seasonal|holiday|limited[- ]time|campaign)\b|이벤트|시즌/i,
  Compatibility: /\b(mobile|touch|browser|resolution|aspect ratio|safari|android|ios|compat|compatibility|performance|fps|lag)\b|모바일|호환|해상도|성능/i,
  New: /\b(add|added|adds|new|introduce|introduced|feature|features|level|levels|stage|stages|mode|modes|boss|character|weapon|item)\b|추가|신규|새로운/i,
  Improvements: /\b(improve|improved|improves|improvement|polish|polished|tweak|tweaked|refine|refined|refactor|ui|ux|visual|visuals|animation|sound|music|sfx|art)\b|개선|다듬|리팩터|리팩토링/i,
};

/**
 * Keyword classification of release-note text into the web dialog's types
 * (≤3, most-mentioned first). Falls back to New (first deploy) or
 * Improvements (update) when nothing matches.
 */
export function classifyReleaseTypes(text: string, mode: DeployMode): ReleaseNoteType[] {
  const scored = (Object.keys(RELEASE_TYPE_KEYWORDS) as ReleaseNoteType[])
    .map((type) => ({ type, hits: (text.match(new RegExp(RELEASE_TYPE_KEYWORDS[type].source, "gi")) ?? []).length }))
    .filter((s) => s.hits > 0)
    .sort((a, b) => b.hits - a.hits || RELEASE_NOTE_TYPES.indexOf(a.type) - RELEASE_NOTE_TYPES.indexOf(b.type))
    .slice(0, WEB_PUBLISH_FORM.RELEASE_NOTE_TYPES_MAX)
    .map((s) => s.type);
  if (scored.length > 0) return scored;
  return [mode === "first" ? "New" : "Improvements"];
}

export interface SuggestedReleaseNote {
  title: string;
  types: ReleaseNoteType[];
  description: string;
  basedOn: {
    /** Commit the last deploy was built from; null on first deploy. */
    sinceSha: string | null;
    /** V8 checkpoints summarized. */
    commits: number;
    /** Commits in range without a V8 workSummary (template / manual / bypass commits), left out. */
    skipped: number;
  };
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Draft a release note from the V8 checkpoints made since the last deploy
 * (`sinceSha`..HEAD) or, on first deploy, since the repo started. Each
 * checkpoint's workSummary becomes one bullet; commits without a V8
 * workSummary (template "Initial commit", GitLab "Add README.md",
 * VERSE8_ALLOW_NONCOMPLIANT bypasses) carry nothing to summarize and are
 * skipped. The agent is expected to edit this before the user sees it.
 */
export function suggestReleaseNote(projectDir: string, mode: DeployMode, sinceSha: string | null): SuggestedReleaseNote {
  const range = sinceSha ? `${sinceSha}..HEAD` : "HEAD";
  let raw = "";
  for (const r of [range, "HEAD"]) {
    try {
      raw = execFileSync("git", ["log", "--max-count=200", "--format=%B%x1e", r], {
        cwd: projectDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      break;
    } catch {
      // `sinceSha` may not exist locally (deployed from another clone); fall back to the whole history.
      raw = "";
    }
  }
  const bodies = raw.split("\u001e").map((b) => b.trim()).filter((b) => b.length > 0);
  const bullets: string[] = [];
  let skipped = 0;
  for (const body of bodies) {
    const parsed = parseV8CommitMessage(body);
    const summary = parsed.valid ? parsed.workSummary?.replace(/\s+/g, " ").trim() : undefined;
    if (!summary) {
      skipped += 1;
      continue;
    }
    if (!bullets.includes(summary)) bullets.push(summary);
  }

  const today = new Date().toISOString().slice(0, 10);
  const title = mode === "first" ? "Initial release" : `Update ${today}`;
  let description: string;
  if (bullets.length === 0) {
    description = mode === "first" ? "First release." : "Maintenance update.";
  } else {
    // Oldest first reads like a changelog.
    const lines = [...bullets].reverse().map((b) => `- ${b}`);
    description = lines.join("\n");
    if (description.length > WEB_PUBLISH_FORM.RELEASE_NOTE_DESCRIPTION_MAX) {
      const kept: string[] = [];
      for (const line of lines) {
        if ([...kept, line].join("\n").length > WEB_PUBLISH_FORM.RELEASE_NOTE_DESCRIPTION_MAX - 2) break;
        kept.push(line);
      }
      description = truncate(kept.length > 0 ? `${kept.join("\n")}\n…` : lines[0], WEB_PUBLISH_FORM.RELEASE_NOTE_DESCRIPTION_MAX);
    }
  }
  return {
    title,
    types: classifyReleaseTypes(bullets.join(" "), mode),
    description,
    basedOn: { sinceSha, commits: bullets.length, skipped },
  };
}

function readHeadSha(projectDir: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: projectDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim() || null;
  } catch {
    return null;
  }
}

function isGameserverProject(projectDir: string): boolean {
  // Container rule: `[ -e server ] || [ -f src/server.ts ]`; preview's
  // detectGameserver additionally covers root server.ts / server.js.
  return detectGameserver(projectDir) || fs.existsSync(path.join(projectDir, "src", "server.ts"));
}

/**
 * Untracked files at the project root that a build / `@agent8/deploy`
 * reads but a clean checkout lacks: Vite env files, the agent8 lock,
 * CrossRamp config, secrets and the upload-hash record.
 */
export function isLocalOnlyBuildFile(name: string): boolean {
  return (
    name === ".env" ||
    name.startsWith(".env.") ||
    name === ".agent8.lock" ||
    name === ".crossramp" ||
    name === ".secret" ||
    name === ".deployed"
  );
}

export interface CleanCheckout {
  /** The commit checked out (a full sha). */
  sha: string;
  /** The project dir inside the checkout (same prefix as in the repo). */
  projectDir: string;
  /** Untracked local files copied in from the real project dir. */
  copiedIn: string[];
  /** Copy a `.deployed` the upload rewrote back to the real project dir. */
  syncBack(): void;
  /** Remove the checkout and its worktree record. Never throws. */
  cleanup(): void;
}

function gitOut(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/**
 * Mode and object id by path, from `git ls-files -s -z` (`index`: records are
 * `<mode> <sha> <stage>\t<path>`, unmerged entries left out) or
 * `git ls-tree -z` (`tree`: `<mode> <type> <sha>\t<path>`).
 */
function gitEntries(out: string, from: "index" | "tree"): Map<string, { mode: string; sha: string }> {
  const entries = new Map<string, { mode: string; sha: string }>();
  for (const record of out.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, second, third] = record.slice(0, tab).split(" ");
    if (from === "index" && third !== "0") continue;
    entries.set(record.slice(tab + 1), { mode, sha: from === "index" ? second : third });
  }
  return entries;
}

/**
 * For `buildFrom: "head"`, before the checkpoint runs: the project files the
 * deploy CLI reads, as the commit this deploy will make (and its clean
 * checkout) will hold them — for each one that the checkpoint leaves as git
 * has it. A name is missing from the result when the checkout will get the
 * folder's file instead, and the folder is then what has to be judged:
 *
 *   - git does not track it: the checkpoint adds the folder's file, or it is
 *     copied into the checkout (`isLocalOnlyBuildFile`);
 *   - git tracks it, it differs in the folder, and the checkpoint stages it
 *     (`git add -A`, or `files` that cover it; `.agent8.lock` always).
 *
 * Otherwise the commit keeps the index entry — or, for `.deployed`, HEAD's:
 * a checkpoint never commits an added or changed `.deployed`
 * (`unstageNeverCommitFiles`), only its deletion.
 *
 * This is a forecast for the early stop and for `dryRun`. The upload step
 * checks the checkout itself before the CLI runs.
 */
// INV-21: the project files the deploy CLI reads are regular files, read as the CLI reads them
export function filesAsCommitted(cwd: string, files?: string[]): Record<string, CommittedFile> {
  const names = [ENV_FILE, LOCK_FILE, DEPLOYED_FILE];
  const committed: Record<string, CommittedFile> = {};
  try {
    const index = gitEntries(gitOut(cwd, ["ls-files", "-s", "-z", "--", ...names]), "index");
    if (index.size === 0) return committed;
    const pathspec = files && files.length > 0 ? files : ["."];
    // The checkpoint stages the lock whatever `files` says.
    const restaged = new Set(gitOut(cwd, ["diff-files", "--name-only", "--relative", "-z", "--", ...pathspec, LOCK_FILE]).split("\0"));
    for (const name of names) {
      let entry = index.get(name);
      if (!entry) continue;
      if (name === DEPLOYED_FILE) {
        entry = gitEntries(gitOut(cwd, ["ls-tree", "-z", "HEAD", "--", name]), "tree").get(name);
        if (!entry) continue;
      } else if (restaged.has(name)) {
        continue;
      }
      // A submodule entry has no blob to read; its mode alone gets it refused.
      const body =
        entry.mode === "160000"
          ? Buffer.alloc(0)
          : execFileSync("git", ["cat-file", "blob", entry.sha], { cwd, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 });
      committed[name] = { mode: entry.mode, body };
    }
  } catch {
    // Not readable from git: every file is judged as the folder has it, and
    // again in the checkout before the upload step.
    return {};
  }
  return committed;
}

/** Temp dir name prefix of a clean checkout: `<tmpdir>/verse8-deploy-head-XXXXXX/checkout`. */
const CHECKOUT_TMP_PREFIX = "verse8-deploy-head-";
/** Written next to the checkout: `{ pid, createdAt }` of the deploy that owns it. */
const CHECKOUT_OWNER_FILE = "owner.json";
/**
 * Older than this, a checkout is stale whoever owns it — no deploy runs this
 * long (4 steps × the 30-minute `stepTimeoutMs` cap), and it guards against
 * a recycled pid.
 */
const CHECKOUT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isStaleCheckout(checkoutRoot: string, now: number): boolean {
  if (!fs.existsSync(checkoutRoot)) return true;
  const tmp = path.dirname(checkoutRoot);
  let owner: { pid?: unknown; createdAt?: unknown } = {};
  try {
    owner = JSON.parse(fs.readFileSync(path.join(tmp, CHECKOUT_OWNER_FILE), "utf8"));
  } catch {
    /* no owner record: judge by age only */
  }
  let createdAt = typeof owner.createdAt === "number" ? owner.createdAt : null;
  if (createdAt === null) {
    try {
      createdAt = fs.statSync(tmp).mtimeMs;
    } catch {
      createdAt = now;
    }
  }
  if (now - createdAt > CHECKOUT_MAX_AGE_MS) return true;
  return typeof owner.pid === "number" ? !processAlive(owner.pid) : false;
}

/**
 * Remove clean checkouts a previous deploy left behind when its process died
 * before `cleanup()` ran: the worktree record in the repo and the temp dir.
 * Only worktrees at `<tmp>/verse8-deploy-head-XXXXXX/checkout` are considered —
 * the user's own worktrees are never touched, not even prunable ones (so no
 * plain `git worktree prune`) — and of those only the ones whose folder is
 * gone, whose owning process is no longer running, or that are older than a
 * day. A checkout another deploy is still building in is kept. Temp dirs
 * with no record in this repo are left alone (they may belong to another
 * repo). Returns the removed checkout paths. Never throws.
 */
export function pruneStaleDeployCheckouts(projectDir: string, now: number = Date.now()): string[] {
  let list: string;
  try {
    list = gitOut(projectDir, ["worktree", "list", "--porcelain"]);
  } catch {
    return [];
  }
  const removed: string[] = [];
  // The first entry is the main worktree.
  const roots = list
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => l.slice("worktree ".length).trim())
    .slice(1);
  for (const root of roots) {
    if (path.basename(root) !== "checkout" || !path.basename(path.dirname(root)).startsWith(CHECKOUT_TMP_PREFIX)) continue;
    if (!isStaleCheckout(root, now)) continue;
    try {
      // Also drops the record when the folder is already gone.
      gitOut(projectDir, ["worktree", "remove", "--force", root]);
    } catch {
      continue;
    }
    try {
      fs.rmSync(path.dirname(root), { recursive: true, force: true });
    } catch {
      /* best effort */
    }
    removed.push(root);
  }
  return removed;
}

/**
 * `git worktree add --detach <tmp> <rev>` of the repo that holds
 * `projectDir`, plus copies of its untracked local build files. Hooks are
 * disabled for the checkout (`core.hooksPath` → an empty dir). Checkouts
 * left behind by a deploy whose process died are removed first
 * (`pruneStaleDeployCheckouts`).
 */
export function createCleanCheckout(projectDir: string, rev = "HEAD"): CleanCheckout {
  pruneStaleDeployCheckouts(projectDir);
  const sha = gitOut(projectDir, ["rev-parse", "--verify", `${rev}^{commit}`]).trim();
  const prefix = gitOut(projectDir, ["rev-parse", "--show-prefix"]).trim();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), CHECKOUT_TMP_PREFIX));
  const root = path.join(tmp, "checkout");
  const noHooks = path.join(tmp, "no-hooks");
  const removeTmp = () => {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  };
  try {
    fs.mkdirSync(noHooks);
    fs.writeFileSync(path.join(tmp, CHECKOUT_OWNER_FILE), JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    gitOut(projectDir, ["-c", `core.hooksPath=${noHooks}`, "worktree", "add", "--detach", "--quiet", root, sha]);
  } catch (e) {
    removeTmp();
    throw e;
  }
  const buildDir = path.join(root, prefix);
  const tracked = new Set(gitOut(projectDir, ["ls-files", "-z", "--", "."]).split("\0").filter(Boolean));
  const copiedIn: string[] = [];
  for (const entry of fs.readdirSync(projectDir, { withFileTypes: true })) {
    if (!entry.isFile() || !isLocalOnlyBuildFile(entry.name) || tracked.has(entry.name)) continue;
    fs.copyFileSync(path.join(projectDir, entry.name), path.join(buildDir, entry.name));
    copiedIn.push(entry.name);
  }
  // The checkout's `.deployed` is never read through a link (git may track
  // one, or install / build may make one): unread here, and the upload step
  // is then refused before it runs.
  // INV-19: .deployed is a regular file before a deploy rewrites it
  let deployedBefore: string | null = null;
  try {
    deployedBefore = readDeployedFile(buildDir);
  } catch {
    /* refused at the upload step, with the hint for the user */
  }
  return {
    sha,
    projectDir: buildDir,
    copiedIn,
    syncBack() {
      // Throws when either `.deployed` is not a regular file; nothing is
      // read or copied then. This runs after the upload step, so the error
      // says what was skipped and carries no "re-run" advice (the refusal
      // texts of `deployedFileProblem` are for a deploy that has not run).
      // INV-19: .deployed is a regular file before a deploy rewrites it
      const inCheckout = deployedKind(buildDir);
      if (inCheckout) throw new Error(`.deployed in the clean checkout ${inCheckout}, so it was not read`);
      const inProject = deployedKind(projectDir);
      if (inProject) throw new Error(`${path.join(projectDir, ".deployed")} ${inProject}, so it was not written`);
      const now = readDeployedFile(buildDir);
      if (now !== null && now !== deployedBefore) {
        writeDeployedFile(projectDir, now, "verse8_deploy");
      }
    },
    cleanup() {
      let recordRemoved = false;
      try {
        gitOut(projectDir, ["worktree", "remove", "--force", root]);
        recordRemoved = true;
      } catch {
        /* fall through: delete the files, then drop the record */
      }
      removeTmp();
      if (!recordRemoved) {
        // Only this checkout's record — not `git worktree prune`, which
        // would also drop the user's own prunable worktrees.
        try {
          gitOut(projectDir, ["worktree", "remove", "--force", root]);
        } catch {
          /* best effort; the next head deploy prunes it */
        }
      }
    },
  };
}

/**
 * Paths under `cwd` that differ from HEAD (staged, unstaged or untracked),
 * relative to `cwd`. With `exceptLocalOnly`, untracked local build files at
 * the project root (`isLocalOnlyBuildFile`) are left out — a clean checkout
 * gets those copied in too, and the checkpoint never commits `.deployed` /
 * `.secret`.
 */
export function uncommittedPaths(cwd: string, opts: { exceptLocalOnly?: boolean } = {}): string[] {
  let out: string;
  let prefix: string;
  try {
    out = gitOut(cwd, ["status", "--porcelain", "-z", "--untracked-files=all", "--", "."]);
    prefix = gitOut(cwd, ["rev-parse", "--show-prefix"]).trim();
  } catch {
    return [];
  }
  const records = out.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    // A rename / copy record is followed by its original path, which has no
    // `XY ` prefix — skip it rather than count it as one more path.
    if (xy.includes("R") || xy.includes("C")) i++;
    // Porcelain paths are relative to the repo root, not to `cwd`.
    const full = rec.slice(3);
    const rel = full.startsWith(prefix) ? full.slice(prefix.length) : full;
    if (opts.exceptLocalOnly && xy === "??" && !rel.includes("/") && isLocalOnlyBuildFile(rel)) continue;
    paths.push(rel);
  }
  return paths;
}

/** Paths under `cwd` that commit `sha` touched (relative to `cwd`). */
export function pathsInCommit(cwd: string, sha: string): string[] {
  try {
    return gitOut(cwd, ["diff-tree", "-r", "--root", "--no-commit-id", "--name-only", "--relative", "-z", sha])
      .split("\0")
      .filter(Boolean);
  } catch {
    return [];
  }
}

interface StepSpec {
  command: string;
  cmd: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  /** `cmd` is an executable path, started without a shell on every platform. */
  direct?: true;
}

export function buildDeploySteps(args: {
  installCommand: string;
  gameserver: boolean;
  verseId: string;
  account: string;
  baseEnv: NodeJS.ProcessEnv;
  token: string;
}): StepSpec[] {
  const [installBin, ...installArgs] = args.installCommand.trim().split(/\s+/);
  const steps: StepSpec[] = [];
  if (installBin) {
    steps.push({ command: args.installCommand.trim(), cmd: installBin, args: installArgs, env: args.baseEnv });
  }
  steps.push({
    command: "bun run build --base ./",
    cmd: "bun",
    args: ["run", "build", "--base", "./"],
    env: args.baseEnv,
  });
  if (args.gameserver) {
    const gsPin = resolveAgent8Pin("gameserver-node");
    steps.push({
      command: `npx -y ${gsPin.nameArg} build`,
      cmd: "npx",
      args: ["-y", gsPin.nameArg, "build"],
      env: args.baseEnv,
    });
  }
  const uploadArgs = ["--prod", "--verse", args.verseId, "--account", args.account];
  steps.push({
    command: deployCliCommand(uploadArgs),
    // verse8-mcp's own copy of the CLI, run by this node — not `npx` in the
    // project folder, which would prefer a package the project ships.
    // INV-20: the deploy CLI that gets the login token is verse8-mcp's own pinned copy
    cmd: process.execPath,
    args: [deployCliScript(), ...uploadArgs],
    direct: true,
    // The deploy CLI authenticates uploads with V8_ACCESS_TOKEN; only this
    // step sees it (install/build run third-party code).
    env: { ...args.baseEnv, V8_ACCESS_TOKEN: args.token },
  });
  return steps;
}

function tail(s: string, lines = 20): string {
  if (!s) return "";
  return s.split(/\r?\n/).slice(-lines).join("\n").trim();
}

function runStep(cwd: string, step: StepSpec, timeoutMs: number): DeployStepResult {
  const start = Date.now();
  try {
    const out = execFileSync(step.cmd, step.args, {
      cwd,
      env: step.env,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 50 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      // npx is a .cmd shim on Windows; installCommand was checked with
      // unsafeInstallCommandTokens and verseId / account with isSafeCliValue.
      // The upload step is node itself with a script path: no shell.
      shell: stepUsesShell(step),
    });
    return { command: step.command, durationMs: Date.now() - start, exitCode: 0, stdoutTail: safeHint(tail(String(out))) };
  } catch (e) {
    const err = e as NodeJS.ErrnoException & {
      stdout?: Buffer | string;
      stderr?: Buffer | string;
      status?: number | null;
      signal?: string | null;
    };
    return {
      command: step.command,
      durationMs: Date.now() - start,
      exitCode: typeof err.status === "number" ? err.status : err.signal ? 128 : -1,
      stdoutTail: safeHint(tail(String(err.stdout ?? ""))),
      stderrTail: safeHint(tail(String(err.stderr ?? err.message ?? ""))),
    };
  }
}

/**
 * rm -rf dist → install → build → (gameserver build) → upload, in
 * `buildCwd` (the project dir, or a clean checkout of it).
 */
function runBuildAndUpload(
  buildCwd: string,
  steps: StepSpec[],
  timeoutMs: number,
  /** How a refusal names `buildCwd`: as the project, or as a clean checkout of it. */
  shown: CheckedFolder = {},
): { ok: true; completed: DeployStepResult[] } | { ok: false; result: DeployResult } {
  const distDir = path.join(buildCwd, "dist");
  try {
    fs.rmSync(distDir, { recursive: true, force: true });
  } catch (e) {
    return { ok: false, result: fail("build", "build_failed", `could not clear dist/: ${safeErrorHint(e)}`) };
  }
  const completed: DeployStepResult[] = [];
  const uploadStep = steps[steps.length - 1];
  for (const step of steps) {
    if (step === uploadStep) {
      // The upload step gets the login token and trusts `.env`'s upload
      // endpoint and `.deployed` in the folder it runs in (a clean checkout
      // has the committed `.env` when it is tracked). Checked again here:
      // install and build ran project code since the preflight check.
      // INV-3: URL overrides are host-validated
      const untrusted = deployInputProblem(buildCwd, shown);
      if (untrusted) {
        return {
          ok: false,
          result: fail(
            "upload",
            "invalid_input",
            `${untrusted} The game files were not uploaded (the checkpoint and any cover/video upload already happened).`,
            { stepsCompleted: completed },
          ),
        };
      }
      if (!fs.existsSync(path.join(distDir, "index.html"))) {
        return {
          ok: false,
          result: fail("build", "build_failed", "Build finished but dist/index.html is missing — check the project's build script.", {
            stepsCompleted: completed,
          }),
        };
      }
      if (detectDebugPanelWithoutShim(distDir)) {
        return { ok: false, result: fail(
          "build",
          "plugin_shim_missing",
          "The build references `DebugPanel` but no publish plugin shim is in dist/ (the web editor injects dist/__agent8/plugins/debug-panel-shim.js at publish time; verse8-mcp cannot yet). Publishing would crash the game with ReferenceError: DebugPanel. The game files were not uploaded (the checkpoint and any cover/video upload already happened). Remove the DebugPanel usage from the shipped code, checkpoint, and deploy again — or publish this project from the web editor.",
          { stepsCompleted: completed },
        ) };
      }
    }
    const res = runStep(buildCwd, step, timeoutMs);
    if (res.exitCode !== 0) {
      const isUpload = step === uploadStep;
      return { ok: false, result: fail(
        isUpload ? "upload" : "build",
        isUpload ? "deploy_upload_failed" : "build_failed",
        `Deploy aborted at: ${step.command} (exit ${res.exitCode}).` + (res.stderrTail ? `\n--- stderr (last lines) ---\n${res.stderrTail}` : ""),
        { failedStep: res, stepsCompleted: completed },
      ) };
    }
    completed.push(res);
  }
  return { ok: true, completed };
}

/** Whole-word match so `MyDebugPanelThing` does not count as `DebugPanel` (container publish.ts). */
export function referencesGlobal(source: string, identifier: string): boolean {
  const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9_$])${escaped}([^A-Za-z0-9_$]|$)`).test(source);
}

/**
 * Publish-only plugin shim check. The web container (plugins/publish.ts
 * injectPublishAssets) copies `debug-panel-shim.js` into
 * `dist/__agent8/plugins/` and references it from `dist/index.html` when the
 * built JS references `DebugPanel`, and fails the publish when that
 * injection fails. The MCP has no plugin injection yet, so a build that
 * references `DebugPanel` without the shim would throw ReferenceError in
 * production — the deploy stops before upload instead.
 */
export function detectDebugPanelWithoutShim(distDir: string): boolean {
  if (fs.existsSync(path.join(distDir, "__agent8", "plugins"))) return false;
  const stack = [distDir];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "__agent8") stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith(".js")) {
        try {
          if (referencesGlobal(fs.readFileSync(full, "utf8"), "DebugPanel")) return true;
        } catch {
          /* unreadable file — skip */
        }
      }
    }
  }
  return false;
}

/**
 * Safety net only: v8-meme-api dropped the captcha guard on
 * POST /v1/verse/create for authenticated callers (g2-sync #844/#845), so a
 * first deploy no longer stops here. Kept in case the guard returns.
 */
function looksLikeBotCheck(body: string): boolean {
  return /captcha|turnstile|bot|app.?check/i.test(body);
}

/**
 * Hint for a verse record that could not be written after the game files
 * were uploaded. On a 401 it says where the rejected token came from — the
 * source of the token this deploy resolved at its start. Exported so the
 * wording can be tested without running a build and an upload.
 */
export function publishFailedHint(a: {
  mode: DeployMode;
  status: number;
  body: string;
  playUrl: string;
  tokenWhere: TokenWhere;
}): string {
  const next = a.status === 401 ? `${rejectedTokenHint(a.tokenWhere)}, then` : "Fix the publish fields and";
  return `${a.mode === "first" ? "create" : "update"} verse failed: HTTP ${a.status} ${a.body.slice(0, 300)}. The game files are already uploaded and live at ${a.playUrl} (same order as the web editor); only the verse record was not updated. ${next} run verse8_deploy again — the rebuild re-uploads the same sha.`;
}

export async function runDeploy(
  input: DeployInput,
  serverCwd: string = process.cwd(),
  host?: ConfirmHost,
  probe?: PlanProbe,
  /** What the first pass of this call already read; the re-read after the user's Run reuses it. */
  known?: { releaseTypeOptions: ReleaseTypeOptions; officialTags: OfficialTags | null; tagLookup: TagLookup | null },
): Promise<DeployResult> {
  const cwd = path.resolve(input.projectDir ?? serverCwd);
  const warnings: string[] = [];

  // ── 1. Preflight gates ────────────────────────────────────────────────
  const project = detectVerseProject(cwd);
  if (!project.isVerse) {
    return fail("preflight", "not_a_verse_project", `${cwd} is not a verse8 project (missing .verse8/project.json or wrong origin).`);
  }
  // Resolved once for the whole deploy, which can run for minutes: the source
  // stays with this call for the 401 hints below.
  const auth = resolveToken(cwd);
  const token = auth.token;
  if (!token) {
    return fail("preflight", "not_logged_in", LOGIN_HINT);
  }
  const attachment = detectAttachment(cwd);
  if (!attachment.attached && !input.skipAttachCheck) {
    return fail("preflight", "project_needs_attach", `project is not fully attached (${attachment.missing.join(", ")} missing). Call verse8_attach first.`, {
      missing: attachment.missing,
    });
  }
  // The upload step hands the login token to `@agent8/deploy`, which sends
  // it to `.env`'s VITE_AGENT8_REMOTE_URL and rewrites `.deployed`: refuse
  // an endpoint off the allow-list and a `.deployed` link before anything
  // is committed, uploaded or built (a dryRun reports it too). With
  // buildFrom "head" the CLI runs in a checkout of the commit, so a file
  // the checkpoint leaves as git has it is judged as git has it — not as
  // the folder has it, which the CLI will never see.
  // INV-3: URL overrides are host-validated
  const untrustedInput = deployInputProblem(cwd, input.buildFrom === "head" ? { committed: filesAsCommitted(cwd, input.files) } : {});
  if (untrustedInput) return fail("preflight", "invalid_input", untrustedInput);
  // Which game this publishes to. Two different ids stop here, the dryRun
  // too: publishing to the wrong one updates another game or makes a new one.
  // The values go into the upload step as flags, so the resolver refuses one
  // that starts with "-" (the CLI would read it as another flag).
  // INV-5: the game id is immutable once set, and two different ids are never resolved by picking one
  const identity = resolveVerseIdentity(cwd);
  if (!identity.ok) {
    return fail("preflight", identity.error, identity.hint, "verseIds" in identity ? { verseIds: identity.verseIds } : {});
  }
  const { verse: verseId, account } = identity;
  if (!verseId) {
    return fail("preflight", "missing_verse_env", "VITE_AGENT8_VERSE is absent from <projectDir>/.agent8.lock and .env. Call verse8_attach to materialize it.");
  }
  if (!account) {
    return fail("preflight", "missing_account_env", "VITE_AGENT8_ACCOUNT is absent from <projectDir>/.agent8.lock and .env. Call verse8_attach to materialize it.");
  }
  if (identity.accounts) {
    warnings.push(
      `.agent8.lock and .env name the same game (${verseId}) but different accounts (.agent8.lock ${identity.accounts.lock}, .env ${identity.accounts.env}). The game is not affected; ${account} is used. verse8_attach({projectDir: ${JSON.stringify(cwd)}, verseId: "${verseId}"}) makes the files agree.`,
    );
  }

  // ── 2. Input validation (cheap, before any network) ───────────────────
  if (input.thumbnailPath && input.imageUrl) {
    return fail("validate", "invalid_input", "Pass either thumbnailPath or imageUrl, not both.");
  }
  if (input.videoPath && input.videoUrl) {
    return fail("validate", "invalid_input", "Pass either videoPath or videoUrl, not both.");
  }
  // Judged after trimming: matching ignores surrounding spaces, so " __MSU" is a system tag too.
  const reserved = reservedTags(input.tags);
  if (reserved.length > 0) {
    return fail("validate", "invalid_input", `Tags starting with '__' are reserved: ${reserved.join(", ")}`);
  }
  for (const [field, kind] of [["thumbnailPath", "image"], ["videoPath", "video"]] as const) {
    const given = input[field];
    if (!given) continue;
    const abs = path.isAbsolute(given) ? given : path.resolve(cwd, given);
    const check = validateLocalMedia(abs, kind);
    if (!check.ok) return fail("validate", check.error, `${field}: ${check.hint}`, { field });
  }
  const unsafeTokens = unsafeInstallCommandTokens(input.installCommand);
  if (unsafeTokens.length > 0) {
    return fail(
      "validate",
      "invalid_input",
      `installCommand contains shell syntax (${unsafeTokens.join(" ")}); pass a plain package-manager command such as "bun update" or "npm ci".`,
    );
  }

  // ── 3. First vs update ────────────────────────────────────────────────
  let mode: DeployMode;
  let existing: VerseInfo | null = null;
  try {
    const got = await getVerse(verseId, token);
    if (got.ok) {
      if (got.data.isOwner === false) {
        return fail(
          "resolve_mode",
          "verse_owned_by_other",
          `Verse ${verseId} is already published by another account. This project's game id (.agent8.lock / .env) is someone else's verse; run verse8_attach with overwriteEnv:true to mint a new verse id for your account (a new id starts with no VX Shop products).`,
        );
      }
      mode = "update";
      existing = got.data;
    } else if (got.status === 404) {
      mode = "first";
      const avail = await checkVerseIdAvailable(verseId, token);
      if (avail.ok && avail.data.available === false) {
        return fail(
          "resolve_mode",
          "verse_id_unavailable",
          `Verse id ${verseId} cannot be published (${avail.data.reason ?? "unavailable"}). Run verse8_attach with overwriteEnv:true to mint a new verse id — note VX Shop products and gameserver data are keyed by verse id and do not carry over.`,
          { reason: avail.data.reason },
        );
      }
    } else if (got.status === 401) {
      return fail("resolve_mode", "unauthorized", `Verse8 token rejected. ${rejectedTokenHint(auth)}.`, { status: got.status });
    } else {
      return fail("resolve_mode", "upstream_error", `GET /v1/verse/verseId failed: HTTP ${got.status} ${got.body.slice(0, 200)}`, {
        status: got.status,
      });
    }
  } catch (e) {
    return fail("resolve_mode", "upstream_unreachable", safeErrorHint(e));
  }

  // ── 4. Metadata (web publish dialog rules) ────────────────────────────
  // The lists the web dialog reads from the server: release note types and
  // existing tags (publishInfo). Either falls back to the built-in rules.
  const missing = missingPublishFields(mode, input, existing);
  // The tag list is read only where it is used: shown (dryRun, the missing
  // answer) or matched against (given tags).
  const wantTagList = input.dryRun || missing.length > 0 || input.tags !== undefined;
  // Read once per call: the re-read after the user's Run (confirmGate) is
  // handed these answers (`known`) instead of asking the lists again, so a
  // list that fails for a moment cannot change what the user confirmed.
  const [releaseTypeOptions, officialTags] = known
    ? [known.releaseTypeOptions, known.officialTags]
    : await Promise.all([readReleaseTypeOptions(), wantTagList ? readOfficialTags() : Promise.resolve(null)]);
  const tagOptions = officialTags ? tagOptionsOf(officialTags) : null;
  // List fallbacks are notices, not warnings: they say nothing about the
  // listing, so they must not make the agent stop to confirm an update.
  const notices: string[] = [];
  const typeFallback = releaseTypeFallbackNotice(releaseTypeOptions);
  if (typeFallback) notices.push(typeFallback);
  const tagListDown = officialTags && !input.tags ? officialTagsNotice(officialTags) : null;
  if (tagListDown) notices.push(tagListDown);
  if (missing.length > 0) {
    const suggestedReleaseNote = suggestReleaseNote(cwd, mode, readDeployedSha(existing));
    const offered = suggestedReleaseNote.types.filter((t) => releaseTypeOptions.types.includes(t));
    suggestedReleaseNote.types = offered.length > 0 ? offered : releaseTypeOptions.types.slice(0, 1);
    return fail(
      "validate",
      "invalid_input",
      `${mode === "first" ? "First deploy" : "Update"} of ${verseId} requires: ${missing.join(", ")} (same fields as the web publish dialog). Do not ask the user for them — draft every missing value from the project: title/description from the game itself, tags from tagOptions where one fits (a new tag ideally ≤15 letters, digits or spaces, as the web can type), release note from suggestedReleaseNote (types from releaseNoteTypeOptions), cover via image_asset_generate from the game's theme (pass the result as imageUrl, or download it and pass thumbnailPath). Values the user already gave are used as-is. Then re-run dryRun. ${mode === "first" ? "First deploy: show the user that one dryRun result and deploy after they approve (they may swap the cover or title there); skip the confirmation only if they said to deploy without asking." : "Update: deploy right away without a confirmation step and report playUrl + the release note; confirm first only if the user asked to see it before publishing or the dryRun returns warnings (notices need no confirmation)."}`,
      { mode, missing, suggestedReleaseNote, releaseNoteTypeOptions: releaseTypeOptions.types, tagOptions, notices },
    );
  }
  const unknownTypes = unknownReleaseTypes(input.releaseNoteTypes, releaseTypeOptions.types);
  if (unknownTypes.length > 0) {
    return fail(
      "validate",
      "invalid_input",
      `releaseNoteTypes has types the server does not offer: ${unknownTypes.join(", ")}. Pick 1–${WEB_PUBLISH_FORM.RELEASE_NOTE_TYPES_MAX} of: ${releaseTypeOptions.types.join(", ")}.`,
      { releaseNoteTypeOptions: releaseTypeOptions.types, notices },
    );
  }
  // The user tags as the web would send them: existing spellings, and only
  // new tags the web lets a creator type. Omitted on an update = keep the
  // current ones untouched (buildPublishTags).
  // The same two steps as verse8_verse update (publishInfo lookUpTags, then
  // matchTags in memory); the lookup is the part a re-read reuses.
  let userTags: string[] | undefined;
  let tagsMatched: Array<{ from: string; to: string }> = [];
  const tagLookup = input.tags
    ? known?.tagLookup ?? (await lookUpTags(input.tags, officialTags ?? { names: null, reason: "not read" }, existing?.tag ?? []))
    : null;
  if (input.tags && tagLookup) {
    const resolved = matchTags(input.tags, existing?.tag ?? [], tagLookup);
    notices.push(...resolved.notices);
    if (!resolved.ok) {
      return fail("validate", "invalid_input", rejectedTagsHint(resolved.rejected, tagOptions), {
        rejectedTags: resolved.rejected,
        tagOptions,
        notices,
      });
    }
    userTags = resolved.tags;
    tagsMatched = resolved.matched;
  }
  const jam = resolveJamProject(cwd);
  const msu = jam === "MSU";
  const nineChronicles = jam === "9C";
  const tags = buildPublishTags(userTags, existing?.tag, jam);
  if (mode === "update" && nineChronicles && !existing?.tag?.includes("__review_required")) {
    warnings.push(NINE_CHRONICLES_REVIEW_WARNING);
  }
  const parentVerseId = mode === "first" ? readParentVerseId(cwd) : null;
  const projectPath = deriveProjectPathFromOrigin(cwd);
  const gameserver = isGameserverProject(cwd);
  const fields: PublishFields = {
    title: input.title,
    shortDescription: input.shortDescription,
    description: input.description,
    imageUrl: input.imageUrl,
    videoUrl: input.videoUrl,
    visibility: input.visibility,
    allowRemix: input.allowRemix,
    isMobileSupported: input.isMobileSupported,
    releaseNoteTitle: input.releaseNoteTitle,
    releaseNoteTypes: input.releaseNoteTypes,
    releaseNoteDescription: input.releaseNoteDescription,
    sendNotificationToFollowers: input.sendNotificationToFollowers,
  };
  const thumbnailAbs = input.thumbnailPath
    ? path.isAbsolute(input.thumbnailPath)
      ? input.thumbnailPath
      : path.resolve(cwd, input.thumbnailPath)
    : undefined;
  // The theme colors are read again when the image the listing shows
  // changes, as the web dialog does (publishInfo themeColorSource). Only a
  // value that differs from the live one counts, as in verse8_verse update:
  // re-sending the current cover or video changes nothing on the listing.
  // Judged against a reading of the game: the start one for the dryRun, the
  // one taken right before the publish (step 8) for the real run, so a cover
  // or video changed on the web during the build is what the rule sees.
  const colorPlanFor = (seen: VerseInfo | null) =>
    themeColorSource({
      newImagePath: thumbnailAbs,
      newImageUrl: input.imageUrl !== undefined && input.imageUrl !== seen?.imageUrl ? input.imageUrl : undefined,
      newVideo: !!input.videoPath || (input.videoUrl !== undefined && input.videoUrl !== seen?.videoUrl),
      currentImageUrl: seen?.imageUrl,
      currentVideoUrl: seen?.videoUrl,
    });
  const colorPlan = colorPlanFor(existing);
  const baseEnv: NodeJS.ProcessEnv = {
    ...sanitizeChildEnv(),
    // Vite bakes VITE_* into the bundle; @verse8/platform (VX Shop
    // buyItem) reads VITE_AGENT8_VERSE from it. Set explicitly like the
    // container does instead of trusting whatever the shell exported.
    VITE_AGENT8_ACCOUNT: account,
    VITE_AGENT8_VERSE: verseId,
  };
  const steps = buildDeploySteps({ installCommand: input.installCommand, gameserver, verseId, account, baseEnv, token });

  // ── 4b. Run condition (creatorOps RUN_RULES) ──────────────────────────
  // A deploy that widens who can see the game — a first deploy that is not
  // Private (Public is the default), or an update whose visibility moves
  // towards Public — needs the user's own confirmation, by the same rule
  // and prompt as the game page update. Asked before the checkpoint, so a
  // refusal leaves nothing committed, built, uploaded or published.
  // The plan of the visibility this deploy will publish, against a given
  // reading of the game. Built now for the confirmation and again right
  // before the publish call (step 8), by the same rule.
  const visibilityPlanFor = (seen: VerseInfo | null, seenTags: string[]): Plan => ({
    op: "verse8_deploy.publish",
    target: { verseId },
    // The visibility the publish body will carry (buildPublishBody).
    body: { visibility: input.visibility ?? seen?.visibility ?? "Public" },
    state: {
      visibility: seen?.visibility ?? null,
      published: mode === "update",
      title: input.title ?? seen?.title ?? null,
      tag: seenTags,
    },
  });
  const visibilityPlan = visibilityPlanFor(existing, tags);
  if (probe) {
    probe.plan = visibilityPlan;
    return fail("confirm", "plan_mismatch", "plan probe");
  }
  // After the user's Run the game is read again: a visibility or title
  // changed on the web while the prompt was open ends the deploy here.
  const confirmed = await confirmGate(visibilityPlan, host, {
    ask: !input.dryRun,
    reread: rereadWith((pr) => runDeploy(input, serverCwd, undefined, pr, { releaseTypeOptions, officialTags, tagLookup })),
  });
  if (!isConfirmed(confirmed)) {
    // The refusal happened at the confirmation, whatever step of the second
    // run inside it failed: that step is kept apart, not as `stage`.
    const { error, hint, ok: _ok, stage: rereadStage, ...extras } = confirmed;
    return fail("confirm", error, hint, { mode, ...extras, ...(typeof rereadStage === "string" ? { rereadStage } : {}) });
  }
  const runCondition = {
    runCondition: confirmed.runCondition,
    ...(confirmed.confirmation === undefined ? {} : { confirmation: confirmed.confirmation }),
  };

  if (input.dryRun) {
    const placeholderFields: PublishFields = {
      ...fields,
      imageUrl: input.thumbnailPath ? `<upload:${input.thumbnailPath}>` : fields.imageUrl,
      videoUrl: input.videoPath ? `<upload:${input.videoPath}>` : fields.videoUrl,
      ...(colorPlan ? { colors: themeColorPlaceholder(colorPlan) } : {}),
    };
    const playUrl = buildPlayUrl(verseId, "<checkpoint commit>", projectPath, Date.now());
    return {
      ok: true,
      dryRun: true,
      mode,
      verseId,
      playUrl,
      publishBody: buildPublishBody({ mode, verseId, playUrl, fields: placeholderFields, tags, existing, parentVerseId }),
      plannedSteps: [
        "verse8_checkpoint (pending changes)",
        ...(input.thumbnailPath ? [`upload thumbnail ${input.thumbnailPath}`] : []),
        ...(input.videoPath ? [`upload video ${input.videoPath}`] : []),
        input.buildFrom === "head"
          ? "git worktree add --detach <tmp> <checkpoint commit> (clean checkout; the steps below run there; the commit is HEAD when there is nothing to commit)"
          : "rm -rf dist",
        ...steps.map((s) => s.command),
        // After the build and upload, before the game is read again for the publish.
        ...(colorPlan ? ["read theme colors (POST /api/analyze-image)"] : []),
        mode === "first" ? "POST /v1/verse/create" : `POST /v1/verse/update/${verseId}`,
      ],
      // user_confirm: the real run asks the user in the host's own prompt
      // (the `confirmation` text) before anything is committed or built.
      ...runCondition,
      releaseNoteTypeOptions: releaseTypeOptions.types,
      tagOptions,
      ...(tagsMatched.length > 0 ? { tagsMatched } : {}),
      msu,
      nineChronicles,
      warnings,
      notices,
    };
  }

  // ── 5. Checkpoint ─────────────────────────────────────────────────────
  const ckKeys = Object.keys(checkpointInputSchema.shape) as (keyof typeof checkpointInputSchema.shape)[];
  const ckInput = checkpointInputSchema.parse(
    Object.fromEntries(ckKeys.map((k) => [k, input[k]]).filter(([, v]) => v !== undefined)),
  );
  const commit = await runCheckpoint(ckInput, serverCwd);
  if (!commit.ok) {
    const code = (commit as { error: string }).error;
    if (code === "push_failed") {
      warnings.push("Local commit succeeded but push to gitlab.verse8.io failed; the deployed sha is not on the remote yet. Run `git push origin HEAD` in the project before relying on the web editor history (verse8_checkpoint would report nothing_to_commit).");
    } else if (code !== "nothing_to_commit") {
      return fail("checkpoint", "checkpoint_failed", `Deploy aborted: checkpoint failed (${code}). Fix the commit error first.`, { checkpoint: commit });
    }
  }
  // The deployed commit, fixed once: the clean checkout is made from this sha
  // and playUrl records it, so a commit another session makes during the
  // (minutes-long) build changes neither. It is the checkpoint's own commit
  // when there is one — not a fresh read of HEAD, which another session may
  // already have moved; HEAD only when the checkpoint made none it reports
  // (nothing_to_commit, or push_failed after a local commit).
  const deployedSha = (commit.ok && commit.commitSha) || readHeadSha(cwd);
  // The checkpoint settles the game id again; another session may have changed
  // it since this deploy was planned (and confirmed) for `verseId`.
  const idNow = resolveVerseIdentity(cwd);
  if (!idNow.ok || idNow.verse !== verseId) {
    return fail(
      "checkpoint",
      "verse_identity_mismatch",
      `Not deployed: the project's game id changed while this deploy was starting (it was planned for ${verseId}). ${idNow.ok ? `It is now ${idNow.verse ?? "not set"}. Run verse8_deploy again.` : idNow.hint}`,
      { checkpoint: commit },
    );
  }
  if (readGitVerse(cwd, deployedSha ?? "HEAD", LOCK_FILE) !== verseId) {
    warnings.push(
      `The game id (${verseId}) is not in the repository: the deployed commit has no .agent8.lock with it. ${commit.verseIdentityHint ? `${commit.verseIdentityHint} ` : ""}Until a verse8_checkpoint commits .agent8.lock, opening this project in the web editor or another clone can make a new game instead of updating this one. Tell the user.`,
    );
  }
  const checkpointCommitted = commit.ok || (commit as { error: string }).error === "push_failed";
  if (input.buildFrom === "head" && !(input.files && input.files.length > 0) && checkpointCommitted) {
    const swept = pathsInCommit(cwd, deployedSha ?? "HEAD").filter((p) => p !== LOCK_FILE);
    if (swept.length > 0) {
      const shown = swept.slice(0, CHECKPOINT_PATHS_SHOWN).join(", ");
      const more = swept.length > CHECKPOINT_PATHS_SHOWN ? ` … and ${swept.length - CHECKPOINT_PATHS_SHOWN} more` : "";
      warnings.push(
        `buildFrom: "head" deploys the checkpoint commit, and without \`files\` the checkpoint committed every change in the project folder — including any another session was making there. Committed and deployed (${swept.length} path(s)): ${shown}${more}. If some are not this session's work, they are live now; when another session shares the folder, pass \`files\` so the checkpoint commits only this session's paths.`,
      );
    }
  }

  // ── 6. Media uploads ──────────────────────────────────────────────────
  // The cover's bytes, read once: the upload and the theme color read get
  // the same image.
  let thumbnailBytes: Buffer<ArrayBuffer> | undefined;
  if (thumbnailAbs) {
    try {
      thumbnailBytes = fs.readFileSync(thumbnailAbs);
    } catch {
      // uploadLocalMedia reads it itself and reports why it cannot.
    }
    const up = await uploadLocalMedia(thumbnailAbs, token, "image", undefined, thumbnailBytes);
    if (!up.ok) return { ...up, ok: false, stage: "media", error: up.error, hint: up.hint };
    fields.imageUrl = up.url;
  }
  if (input.videoPath) {
    const abs = path.isAbsolute(input.videoPath) ? input.videoPath : path.resolve(cwd, input.videoPath);
    const up = await uploadLocalMedia(abs, token, "video");
    if (!up.ok) return { ...up, ok: false, stage: "media", error: up.error, hint: up.hint };
    fields.videoUrl = up.url;
  }

  // ── 7. Build + upload ─────────────────────────────────────────────────
  let checkout: CleanCheckout | null = null;
  if (input.buildFrom === "head") {
    if (!deployedSha) {
      return fail("build", "build_failed", `could not read HEAD after the checkpoint for buildFrom: "head".`);
    }
    try {
      checkout = createCleanCheckout(cwd, deployedSha);
    } catch (e) {
      return fail("build", "build_failed", `could not create a clean checkout of ${deployedSha.slice(0, 12)} for buildFrom: "head": ${safeErrorHint(e)}`);
    }
  } else {
    // Counted as the build starts. After a checkpoint without `files`
    // (which commits everything) this is usually empty; it catches paths a
    // `files`-scoped checkpoint left out and edits made since the
    // checkpoint. Local build files a clean checkout gets too are skipped,
    // and edits made while the build runs are not seen.
    const dirty = uncommittedPaths(cwd, { exceptLocalOnly: true });
    const headNow = readHeadSha(cwd);
    if (deployedSha && headNow && headNow !== deployedSha) {
      warnings.push(
        `Built from the working tree: HEAD moved to ${headNow.slice(0, 12)} after the checkpoint (another commit in this folder), so this build likely contains it, while playUrl records the checkpoint commit ${deployedSha.slice(0, 12)}. Pass buildFrom: "head" to build exactly the recorded commit.`,
      );
    }
    if (dirty.length > 0) {
      warnings.push(
        `Built from the working tree: ${dirty.length} path(s) not in the deployed commit (e.g. ${dirty.slice(0, 3).join(", ")}) were in the project folder when the build started, so they are likely in this build — left out of the checkpoint (\`files\`) or changed after it. Pass buildFrom: "head" to build only the commit.`,
      );
    }
  }
  let built: { ok: true; completed: DeployStepResult[] } | { ok: false; result: DeployResult };
  try {
    built = runBuildAndUpload(checkout?.projectDir ?? cwd, steps, input.stepTimeoutMs, checkout ? { cleanCheckoutOf: cwd } : {});
  } finally {
    if (checkout) {
      try {
        checkout.syncBack();
      } catch (e) {
        // Read after a deploy that went through: nothing here may tell the
        // agent to deploy again.
        warnings.push(
          `could not copy .deployed back from the clean checkout: ${safeErrorHint(e)}. ` +
            "The upload itself is not affected: only the project's record of uploaded file hashes was left as it was. " +
            "Tell the user to delete that file before the next deploy; do not deploy again because of this warning.",
        );
      }
      checkout.cleanup();
    }
  }
  if (!built.ok) return built.result;
  const completed = built.completed;

  // ── 8. Publish verse record ───────────────────────────────────────────
  const playUrl = buildPlayUrl(verseId, deployedSha, projectPath, Date.now());
  // The build and upload took minutes. An update is published from what
  // the game is NOW, not from the reading taken at the start: a title or
  // visibility changed on the web meanwhile is kept, not put back. (The
  // update API has no "leave the visibility alone": a body without it
  // makes the game Public, so the current value is always sent.)
  // The colors the start reading asks for, read now, before the game is read
  // again (see the color step right before the publish).
  const earlyColors = colorPlan
    ? { plan: colorPlan, read: await readThemeColors(colorPlan.source, colorPlan.source.kind === "file" ? thumbnailBytes : undefined) }
    : null;
  let current = existing;
  let publishTags = tags;
  if (mode === "update") {
    // What has happened by now, said as it is: the push may have failed
    // (the deploy goes on with the local commit), or there was nothing to
    // commit.
    const checkpointCode = commit.ok ? "" : (commit as { error: string }).error;
    const checkpointDone =
      checkpointCode === "push_failed"
        ? "The checkpoint is committed locally (its push failed)"
        : checkpointCode === "nothing_to_commit"
          ? "There was nothing to commit"
          : "The checkpoint is pushed";
    const uploaded = `${checkpointDone} and the game files are already uploaded at ${playUrl}; only the verse record was not updated.`;
    // One failed read must not cost a finished build and upload: a network
    // error or a 5xx / 429 answer is tried again a moment later.
    let again: Awaited<ReturnType<typeof getVerse>> | undefined;
    let lastError: unknown;
    // Each try has its own limit and is aborted at it, so a request that
    // hangs cannot hold the publish back for longer than rereadTotalMs().
    let tries = 0;
    for (let attempt = 0; attempt < REREAD.tries; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, REREAD.waitMs * attempt));
      tries++;
      try {
        again = await getVerseWithin(verseId, token, REREAD.tryMs);
        lastError = undefined;
        if (again.ok || !(again.status >= 500 || again.status === 429)) break;
      } catch (e) {
        again = undefined;
        lastError = e;
      }
    }
    if (!again) {
      return fail("publish", "upstream_unreachable", `${safeErrorHint(lastError)} The game could not be read again before publishing (${tries} ${tries === 1 ? "try" : "tries"} within ${Math.round(rereadTotalMs() / 1000)} s). ${uploaded} Run verse8_deploy again once the API is reachable.`, { steps: completed, playUrl, filesLive: true });
    }
    if (!again.ok) {
      const next = again.status === 401 ? `${rejectedTokenHint(auth)}, then run verse8_deploy again` : "Run verse8_deploy again";
      return fail(
        "publish",
        again.status === 401 ? "unauthorized" : "upstream_error",
        `The game could not be read again before publishing: HTTP ${again.status} ${again.body.slice(0, 200)}. ${uploaded} ${next}.`,
        { status: again.status, steps: completed, playUrl, filesLive: true },
      );
    }
    current = again.data;
    publishTags = buildPublishTags(userTags, current.tag, jam);
    // INV-17: the same rule as at the start (creatorOps RUN_RULES), against
    // the game as it is now. If publishing would widen who can see it and
    // that is not exactly the change the user confirmed — it was never
    // asked, or the game has since moved (set to Private on the web, renamed)
    // — the deploy stops here instead of publishing.
    const nowPlan = visibilityPlanFor(current, publishTags);
    if (runConditionOf(nowPlan) !== "preview" && planId(nowPlan) !== planId(visibilityPlan)) {
      const was = existing?.visibility ?? "not set";
      const now = current.visibility ?? "not set";
      const to = String((nowPlan.body as { visibility: unknown }).visibility);
      const asked = confirmed.runCondition === "user_confirm" ? `the user confirmed ${was} → ${to} for "${existing?.title ?? ""}"` : `the user was not asked (it was ${was} → ${to} then, not a widening)`;
      return fail(
        "publish",
        "plan_mismatch",
        `Not published: the game changed on the web during the build. It is now ${now} ("${current.title ?? ""}"), so publishing ${to} would make it visible to more people in a way the user did not confirm — ${asked}. ${uploaded} Nothing about who can see the game was changed. Run verse8_deploy again (a dryRun first shows what it will ask the user).`,
        { steps: completed, playUrl, filesLive: true, visibility: { atStart: existing?.visibility ?? null, now: current.visibility ?? null, requested: input.visibility ?? null } },
      );
    }
  }
  // Theme colors, by the rule judged against the game as it is now (the
  // reading just taken): a cover or video changed on the web during the
  // build decides. No request is made here — the game read must stay the
  // last request before the publish, since the body re-sends the visibility
  // it saw. The colors read before it (`earlyColors`) are used only when the
  // rule still points at the same image; when it now points at another one,
  // the colors are left out with a warning instead of being read now. A
  // failure does not stop the deploy (the server does not need colors).
  const nowColorPlan = colorPlanFor(current);
  if (nowColorPlan) {
    const same = earlyColors !== null && JSON.stringify(earlyColors.plan) === JSON.stringify(nowColorPlan);
    const read = same
      ? earlyColors.read
      : { ok: false as const, reason: "the cover or video changed on the web during the build, so they were not recomputed" };
    if (read.ok) {
      fields.colors = read.colors;
      if (nowColorPlan.standsInForVideo) warnings.push(themeColorStandInWarning(`${getCreateBaseUrl()}/creations/${encodeURIComponent(verseId)}`));
    } else warnings.push(themeColorFailedWarning(read.reason));
  }
  const publishBody = buildPublishBody({ mode, verseId, playUrl, fields, tags: publishTags, existing: current, parentVerseId });
  // A call the host has already given up on (its tool timeout passed during
  // the build) must not write the verse record behind the agent's back: the
  // agent has reported a failure and may run the deploy again. The files are
  // uploaded by now, so the result says so (filesLive).
  if (isCancelledNow(host)) {
    return fail(
      "publish",
      "confirm_unavailable",
      `The host cancelled this tool call while the deploy was still running (its tool timeout is shorter than the build), so the verse record was not written. The game files are already uploaded at ${playUrl}; only the verse record was not updated. Raise the host's tool timeout for this server (Claude Code: MCP_TOOL_TIMEOUT, in ms, read when claude starts; Codex: tool_timeout_sec — the Codex plugin fixes it at 300 s, so for longer replace the plugin with your own [mcp_servers.verse8] in config.toml) and run verse8_deploy again.`,
      { steps: completed, playUrl, filesLive: true },
    );
  }
  let published;
  try {
    published = mode === "first" ? await createVerse(publishBody, token) : await updateVerse(verseId, publishBody, token);
  } catch (e) {
    return fail("publish", "upstream_unreachable", `${safeErrorHint(e)} The game files are already uploaded at ${playUrl}; only the verse record was not updated. Run verse8_deploy again once the API is reachable.`, { steps: completed, playUrl, filesLive: true });
  }
  if (!published.ok) {
    const { status, body } = published;
    const webEditor = projectPath ? buildWebEditorLink(projectPath).url : "https://create.verse8.io/";
    if (mode === "first" && status === 403 && looksLikeBotCheck(body)) {
      return fail(
        "publish",
        "captcha_required",
        `Game files are uploaded (${playUrl}) but the first publish needs the web captcha — POST /v1/verse/create rejects headless calls. Finish the first publish in the web editor: ${webEditor}. Later updates work from verse8_deploy.`,
        { status, playUrl, filesLive: true, steps: completed, publishBody },
      );
    }
    const code =
      status === 401 ? "unauthorized" : status === 403 ? "forbidden" : status === 409 ? "verse_owned_by_other" : status >= 400 && status < 500 ? "bad_request" : "verse_publish_failed";
    return fail(
      "publish",
      code,
      publishFailedHint({ mode, status, body, playUrl, tokenWhere: auth }),
      { status, playUrl, filesLive: true, steps: completed, publishBody },
    );
  }

  return {
    ok: true,
    dryRun: false,
    mode,
    verseId,
    playUrl,
    publishBody,
    commit,
    steps: completed,
    verse: published.data,
    ...(tagsMatched.length > 0 ? { tagsMatched } : {}),
    msu,
    nineChronicles,
    warnings,
    notices,
  };
}
