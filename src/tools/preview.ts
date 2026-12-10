import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { parseOverrideHost } from "../util/hostAllowlist.js";
import { sanitizeChildEnv } from "../util/childEnv.js";
import {
  ACCOUNT_KEY,
  AGENT8_LOCK_FILE,
  VERSE_KEY,
  UNUSABLE_VALUE,
  shownValue,
  isSafeCliValue,
  readCliFallback,
  readEnvValue,
  readPreviewVerse,
  verseSourceDifferences,
  type EnvValue,
  type VerseSourceDifference,
} from "../context/envFile.js";
import { loadToken } from "../context/token.js";
import { deployCliCommand } from "../util/deployCli.js";
import { resolveAgent8Pin } from "../util/gameserverPin.js";
import { stepUsesShell, unsafeShellTokens } from "../util/shellArgv.js";
import {
  checkpointInputSchema,
  runCheckpoint,
  type CheckpointResult,
  type EnvCreatedVerse,
} from "./checkpoint.js";
import { isSafeAbsPath } from "../util/safePath.js";
import { LOGIN_HINT } from "../util/hints.js";
import { isLoopbackPortInUse } from "../util/loopback.js";
import { safeErrorHint } from "../util/redact.js";
import {
  DeployInputError,
  assertDeployInputsTrusted,
  deployInputProblem,
  deployCliScript,
  deployedFileProblem,
  readDeployEndpoint,
  writeDeployedFile,
} from "./deployGuard.js";

export const previewInputSchema = z
  .object({
    // V8 commit fields — mirrored from checkpointInputSchema so agents can
    // call this tool exactly like verse8_checkpoint.
    files: z.array(z.string().min(1)).optional(),
    stageAll: z
      .boolean()
      .optional()
      .describe(
        "Mirrored from verse8_checkpoint: false (or VERSE8_CHECKPOINT_REQUIRE_FILES=1) means no `git add -A` when `files` is omitted — the call stops with files_required + changedFiles.",
      ),
    projectDir: z
      .string()
      .min(1)
      .refine(isSafeAbsPath, {
        message:
          "projectDir must not contain `..`, NUL byte, or redundant separators (rejected at MCP dispatch boundary)",
      })
      .optional(),
    userPrompt: z.string().min(1).optional(),
    model: z.string().optional(),
    provider: z.string().optional(),
    mcpServers: z.array(z.string()).optional(),
    reasoning: z.string().optional(),
    problemStatement: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Mirrored from verse8_checkpoint. 1–3 sentences describing how you interpreted the user's request this turn. Required for history continuity.",
      ),
    workSummary: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Mirrored from verse8_checkpoint. 1–5 sentences describing what you did this turn. Required for history continuity.",
      ),
    toolCalls: z
      .array(
        z
          .object({
            name: z.string().min(1),
            status: z.enum(["completed", "error"]).optional(),
            input: z.unknown().optional(),
            output: z.unknown().optional(),
          })
          .strict(),
      )
      .optional(),
    useAutoToolLog: z.boolean().default(true),
    message: z.string().min(1).optional(),
    skipAttachCheck: z.boolean().default(false),

    // Preview-specific
    // Blank commands are refused here: an empty install command would leave
    // no step to run, and the preflight would report a deploy that never ran.
    previewCommand: z
      .string()
      .trim()
      .min(1)
      .default("bun run dev")
      .describe(
        "Shell command to launch the Vite dev server. Verse8 default is `bun run dev`. Override only when the project overrides it in package.json.",
      ),
    previewPort: z
      .number()
      .int()
      .min(1)
      .max(65535)
      .default(5173)
      .describe("Vite dev server port. Default 5173."),
    logPath: z
      .string()
      .default(".verse8/preview.log")
      .describe(
        "Relative path (from projectDir) where preview stdout/stderr will be written. Appended to.",
      ),
    startOnly: z
      .boolean()
      .default(false)
      .describe(
        "If true, skip the checkpoint step and just probe / start the preview. Preflight (install, plus gameserver build + preview deploy) still runs — pass `skipPreflight: true` as well to skip it. Use when the user explicitly asked to 'open the preview again' without code changes.",
      ),
    readinessTimeoutMs: z
      .number()
      .int()
      .min(1000)
      .max(120_000)
      .default(15_000)
      .describe(
        "Max time (ms) to wait for the dev server to bind the preview port after spawn. Default 15000 (Vite cold boot with tsx). If the port never binds (or the child exits), the tool returns dev_server_not_ready with the log tail instead of lying about a running server.",
      ),
    installCommand: z
      .string()
      .trim()
      .min(1)
      .default("bun update")
      .describe(
        "Preflight install/sync command run BEFORE the dev server spawns. Default `bun update`. Override per-project (e.g. `npm install`, `pnpm install`). Runs blocking; failure aborts the preview before the server starts.",
      ),
    serverOnly: z
      .boolean()
      .default(false)
      .describe(
        "Deploy only the game server to preview: `@agent8/gameserver-node build` + `@agent8/deploy --preview`. No checkpoint, no install, no dev server start or restart. server.js is always re-uploaded (its hash is dropped from .deployed right before the deploy step, after the build). Use after changing only server code while the preview is already running.",
      ),
    skipPreflight: z
      .boolean()
      .default(false)
      .describe(
        "When true, skip the install + (when gameserver project) gameserver build + deploy preflight. Use only when you've just run those steps yourself or are working offline. Default false runs the full preflight.",
      ),
    preflightTimeoutMs: z
      .number()
      .int()
      .min(5_000)
      .max(600_000)
      .default(180_000)
      .describe(
        "Per-step timeout (ms) for each preflight command. Default 180000 (3 min) — `bun install` cold caches and `gameserver-node build` can take a while.",
      ),
  })
  .strict();

export type PreviewInput = z.infer<typeof previewInputSchema>;

export interface WebEditorLink {
  url: string;
  projectPath: string;
}

export interface PreflightStepResult {
  command: string;
  durationMs: number;
  exitCode: number;
  stdoutTail?: string;
  stderrTail?: string;
}

export interface PreflightSummary {
  ran: boolean;
  gameserver: boolean;
  steps: PreflightStepResult[];
  skipReason?: "skipPreflight_flag";
  /** Set on a gameserver project whose `.agent8.lock` and env files disagree. */
  verseMismatch?: VerseMismatchNotice;
  /**
   * Gameserver preview deploy: `always` when this call dropped (or found no)
   * server.js hash in `.deployed`, so the deploy uploads it; `if_changed`
   * when this folder's last preview upload went to the same verse with the
   * same hash, so the deploy uploads only changed code.
   */
  serverUpload?: ServerUploadMode;
  /** With `serverUpload: "if_changed"`: what that leaves unchecked. */
  serverUploadHint?: string;
}

export interface VerseMismatchNotice {
  differences: VerseSourceDifference[];
  /**
   * The verse the game client connects to during development: the env files
   * in Vite's dev order (`.env.development.local` > `.env.development` >
   * `.env.local` > `.env`), plus `-preview`.
   */
  clientVerse: string | null;
  /**
   * The verse / account the preview deploy of this call was given and the
   * file each came from; null when no deploy ran (`skipPreflight`, or a step
   * before the deploy failed).
   */
  deployedWith: { verse: DeployedValue; account: DeployedValue } | null;
  hint: string;
}

export interface DeployedValue {
  value: string | null;
  /** An env file name, `.agent8.lock`, or null when neither had a value. */
  source: string | null;
}

/** Env-file values passed to `@agent8/deploy --preview` as flags. */
export interface PreviewDeployTarget {
  verse?: string | null;
  account?: string | null;
}

export type PreviewResult =
  | {
      ok: true;
      commit: CheckpointResult | null;
      preflight: PreflightSummary;
      preview:
        | {
            status: "started";
            url: string;
            pid: number | undefined;
            command: string;
            logPath: string;
          }
        | {
            status: "already_running";
            url: string;
          };
      webEditor: WebEditorLink | null;
    }
  | {
      ok: true;
      serverOnly: true;
      preflight: PreflightSummary;
      /** `.deployed` had a server.js hash that was dropped to force the upload. */
      forcedServerUpload: boolean;
      verse: string | null;
    }
  | {
      ok: false;
      stage: "server_only";
      error: "no_gameserver" | "not_logged_in";
      hint: string;
    }
  | {
      ok: false;
      stage: "checkpoint";
      checkpoint: CheckpointResult;
      hint: string;
    }
  | {
      ok: false;
      stage: "preflight_failed";
      /**
       * Set when the deploy step was refused before it ran because of a
       * project file it would trust (the `.env` upload endpoint, a `.deployed`
       * link); absent for a step that ran and failed.
       */
      error?: "invalid_input";
      hint: string;
      failedStep: PreflightStepResult;
      stepsCompleted: PreflightStepResult[];
      gameserver: boolean;
      /** As on a successful preflight; the mismatch may be why it failed. */
      verseMismatch?: VerseMismatchNotice;
      /** The checkpoint this call made before the preflight (absent for serverOnly, null for startOnly). */
      commit?: CheckpointResult | null;
    }
  | {
      ok: false;
      stage: "preview_spawn_failed";
      error: string;
      hint: string;
      command: string;
      /** The checkpoint and preflight ran before the spawn; as on success. */
      commit: CheckpointResult | null;
      preflight: PreflightSummary;
    }
  | {
      ok: false;
      stage: "dev_server_not_ready";
      error: "dev_server_not_ready" | "dev_server_exited";
      hint: string;
      command: string;
      pid: number | undefined;
      logPath: string;
      logTail: string;
      exitCode: number | null;
      /** The checkpoint and preflight ran before the spawn; as on success. */
      commit: CheckpointResult | null;
      preflight: PreflightSummary;
    };

const DEFAULT_CREATE_URL = "https://create.verse8.io";

function isAllowedCreateUrl(url: string): boolean {
  const p = parseOverrideHost(url);
  if (!p) return false;
  if (!p.isHttp) return true;
  if (p.isLoopback) return true;
  return p.host === "verse8.io" || p.host.endsWith(".verse8.io");
}

export function getCreateBaseUrl(): string {
  const override = process.env.VERSE8_CREATE_URL;
  if (!override || override.length === 0) return DEFAULT_CREATE_URL;
  // Local policy enumeration so the web-editor link allow-set can drift
  // independently from the proxy / auth allow-sets if requirements
  // diverge. The harm of widening here is only a confusing link; we keep
  // the bar uniform with other tools.
  if (!isAllowedCreateUrl(override)) {
    console.error(
      `[verse8-preview] rejecting VERSE8_CREATE_URL=${override} — host not on .verse8.io allow-list. Using default ${DEFAULT_CREATE_URL}.`,
    );
    return DEFAULT_CREATE_URL;
  }
  return override.replace(/\/+$/, "");
}

/** Extract `<user>/<repo>` from origin; null when not a gitlab.verse8.io repo. */
export function deriveProjectPathFromOrigin(projectDir: string): string | null {
  let originUrl = "";
  try {
    originUrl = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: projectDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
  if (!originUrl) return null;

  // Accept both http(s):// and SSH-style git@host:path shapes.
  // Examples:
  //   https://oauth2:glpat-X@gitlab.verse8.io/user/proj-ts.git
  //   https://gitlab.verse8.io/user/proj-ts.git
  //   git@gitlab.verse8.io:user/proj-ts.git
  let host = "";
  let pathOnHost = "";
  const sshMatch = originUrl.match(/^git@([^:]+):(.+)$/i);
  if (sshMatch) {
    host = sshMatch[1].toLowerCase();
    pathOnHost = sshMatch[2];
  } else {
    try {
      const parsed = new URL(originUrl);
      host = parsed.hostname.toLowerCase();
      pathOnHost = parsed.pathname;
    } catch {
      return null;
    }
  }
  if (host !== "gitlab.verse8.io") return null;

  // Strip leading slash and trailing .git
  const trimmed = pathOnHost.replace(/^\/+/, "").replace(/\.git$/i, "");
  // Must be at least namespace/slug shape.
  if (!trimmed.includes("/")) return null;
  // Basic sanity: no path traversal, no empty segments.
  const segments = trimmed.split("/").filter(Boolean);
  if (segments.length < 2) return null;
  if (segments.some((s) => s === "." || s === "..")) return null;
  return segments.join("/");
}

export function buildWebEditorLink(projectPath: string): WebEditorLink {
  const base = getCreateBaseUrl();
  return {
    projectPath,
    url: `${base}/creator/editor?chat=${encodeURIComponent(projectPath)}`,
  };
}

function isProcessAlive(pid: number | undefined): boolean {
  if (typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForDevServer(
  port: number,
  pid: number | undefined,
  timeoutMs: number,
): Promise<
  | { ready: true }
  | { ready: false; reason: "timeout" }
  | { ready: false; reason: "child_exited" }
> {
  const deadline = Date.now() + timeoutMs;
  // Short first sleep — Vite rarely binds in under 150ms.
  const initialSleep = 200;
  const pollInterval = 250;
  await new Promise((r) => setTimeout(r, initialSleep));
  while (Date.now() < deadline) {
    if (await isLoopbackPortInUse(port)) return { ready: true };
    if (!isProcessAlive(pid)) return { ready: false, reason: "child_exited" };
    await new Promise((r) => setTimeout(r, pollInterval));
  }
  return { ready: false, reason: "timeout" };
}

function readLogTail(logAbs: string, maxBytes = 16_384): string {
  try {
    const stat = fs.statSync(logAbs);
    if (!stat.isFile()) return "";
    const size = stat.size;
    const start = Math.max(0, size - maxBytes);
    const fd = fs.openSync(logAbs, "r");
    try {
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const text = buf.toString("utf8");
      const lines = text.split("\n");
      return lines.slice(-40).join("\n").trim();
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

function splitCommand(cmd: string): [string, string[]] {
  const parts = cmd.trim().split(/\s+/);
  return [parts[0] ?? "", parts.slice(1)];
}


export function detectGameserver(projectDir: string): boolean {
  for (const entry of ["server.ts", "server.js"]) {
    try {
      if (fs.statSync(path.join(projectDir, entry)).isFile()) return true;
    } catch {
      /* not present */
    }
  }
  try {
    if (fs.statSync(path.join(projectDir, "server")).isDirectory()) return true;
  } catch {
    /* not present */
  }
  return false;
}

function tail(s: string, lines = 20): string {
  if (!s) return "";
  const all = s.split(/\r?\n/);
  return all.slice(-lines).join("\n").trim();
}

interface PreflightSpec {
  command: string;
  cmd: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  /** `cmd` is an executable path, started without a shell on every platform. */
  direct?: true;
}

export function buildPreflightSteps(
  installCommand: string,
  gameserver: boolean,
  opts: {
    baseEnv?: NodeJS.ProcessEnv;
    token?: string | null;
    skipInstall?: boolean;
    target?: PreviewDeployTarget;
  } = {},
): PreflightSpec[] {
  const baseEnv = opts.baseEnv ?? sanitizeChildEnv();
  const steps: PreflightSpec[] = [];
  const [installBin, ...installArgs] = installCommand.trim().split(/\s+/);
  if (!installBin) {
    // Defensive — schema's min(1) should prevent this, but if a caller
    // passes "   ", emit nothing rather than spawning an empty command.
    return steps;
  }
  if (!opts.skipInstall) {
    steps.push({
      command: installCommand.trim(),
      cmd: installBin,
      args: installArgs,
      env: baseEnv,
    });
  }
  if (gameserver) {
    const gsPin = resolveAgent8Pin("gameserver-node");
    steps.push({
      command: `npx -y ${gsPin.nameArg} build`,
      cmd: "npx",
      args: ["-y", gsPin.nameArg, "build"],
      env: baseEnv,
    });
    // The client connects to the env-file verse, but the deploy CLI reads
    // `.agent8.lock` before `.env`. Flags win over both, so the client's
    // values go in as flags and the upload lands where the client looks.
    steps.push({
      command: previewDeployCommand(opts.target),
      // verse8-mcp's own copy of the CLI, run by this node — not `npx` in the
      // project folder, which would prefer a package the project ships.
      // INV-20: the deploy CLI that gets the login token is verse8-mcp's own pinned copy
      cmd: process.execPath,
      args: [deployCliScript(), "--preview", ...previewTargetArgs(opts.target)],
      direct: true,
      // The deploy CLI authenticates preview uploads with V8_ACCESS_TOKEN;
      // only this step sees it (install/build run third-party code), as in
      // verse8_deploy.
      env: opts.token ? { ...baseEnv, V8_ACCESS_TOKEN: opts.token } : baseEnv,
    });
  }
  return steps;
}

/**
 * Drop `server.js` from `.deployed` so the next `@agent8/deploy --preview`
 * uploads it. The file is shared by preview and prod (`--prod` always
 * uploads and records its hash), so after a prod deploy of the same code a
 * preview upload would be skipped and the preview server would keep older
 * code. Returns true when an entry was removed. Unreadable JSON is left as is.
 * Throws `DeployInputError` when `.deployed` is not a regular file (a link,
 * for one), before reading it.
 */
// INV-19: .deployed is a regular file before a deploy rewrites it
export function forgetDeployedServerHash(cwd: string): boolean {
  const file = path.join(cwd, ".deployed");
  const link = deployedFileProblem(cwd);
  if (link) throw new DeployInputError(link);
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return false;
  }
  if (!data || typeof data !== "object" || !("server.js" in data)) return false;
  delete data["server.js"];
  writeDeployedFile(cwd, JSON.stringify(data, null, 2), "verse8_preview");
  return true;
}

/**
 * Where the preview records its last server.js upload: inside the git dir,
 * so `verse8_checkpoint`'s `git add -A` never commits it (a file under
 * `.verse8/` would be committed in projects attached before its `.gitignore`
 * listed it). One entry per project folder (its path in the repo, `.` for
 * the root), since `.deployed` is per folder and one repo may hold several.
 */
export const PREVIEW_UPLOAD_RECORD = "verse8-preview-upload.json";

interface PreviewUploadRecord {
  verse: string;
  /** `.deployed`'s server.js entry right after that upload. */
  serverHash: string;
  /**
   * The upload endpoint the CLI used: `.env`'s VITE_AGENT8_REMOTE_URL (the
   * CLI reads it from `.env` only), null for its default. A record written
   * before this field existed counts as null.
   */
  remoteUrl: string | null;
}

/** Where a preview deploy sends server.js: the verse and the endpoint. */
export interface UploadTarget {
  verse: string | null;
  remoteUrl: string | null;
}

/** The git dir holding the record, and this project's key in it. */
function recordLocation(cwd: string): { file: string; key: string } | null {
  try {
    const [gitDir, prefix = ""] = execFileSync("git", ["rev-parse", "--absolute-git-dir", "--show-prefix"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).split(/\r?\n/);
    if (!gitDir) return null;
    return { file: path.join(gitDir, PREVIEW_UPLOAD_RECORD), key: prefix.replace(/\/$/, "") || "." };
  } catch {
    return null;
  }
}

function readRecordFile(file: string): Record<string, unknown> {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function readDeployedServerHash(cwd: string): string | null {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(cwd, ".deployed"), "utf8"));
    const hash = data && typeof data === "object" ? data["server.js"] : undefined;
    return typeof hash === "string" && hash ? hash : null;
  } catch {
    return null;
  }
}

function readUploadRecord(cwd: string): PreviewUploadRecord | null {
  const at = recordLocation(cwd);
  if (!at) return null;
  const entry = readRecordFile(at.file)[at.key] as Partial<PreviewUploadRecord> | undefined;
  return typeof entry?.verse === "string" && typeof entry?.serverHash === "string"
    ? { verse: entry.verse, serverHash: entry.serverHash, remoteUrl: typeof entry.remoteUrl === "string" ? entry.remoteUrl : null }
    : null;
}

/**
 * How this call's preview deploy treats server.js: `if_changed` when the
 * hash was kept (the CLI uploads only changed code), `always` when it was
 * dropped (or there was none) so the CLI uploads.
 */
export type ServerUploadMode = "if_changed" | "always";

/**
 * The verse the preview deploy goes to, as the upload record keys it: null
 * when there is none or it is not a plain id (`readPreviewVerse` masks such a
 * value, and two different unusable verses must not match as the same one),
 * so the upload always happens and nothing is recorded.
 */
function recordableVerse(cwd: string): string | null {
  const v = readPreviewVerse(cwd).value;
  return v && v !== UNUSABLE_VALUE ? v : null;
}

/**
 * Where the preview deploy sends server.js, read at the moment it is called
 * (right before the deploy step, so a lock or `.env` edit during install and
 * build counts): the verse as `recordableVerse` gives it, and `.env`'s
 * VITE_AGENT8_REMOTE_URL.
 */
export function readUploadTarget(cwd: string): UploadTarget {
  return { verse: recordableVerse(cwd), remoteUrl: readDeployEndpoint(cwd) };
}

/**
 * Right before a full preview's deploy step: keep `.deployed`'s server.js
 * hash only when the last preview upload from this folder went to this same
 * verse and endpoint and `.deployed` still holds the hash that upload
 * recorded. The CLI then uploads only if the code changed, so re-running the
 * preview with the same server code does not make the game server reload the
 * verse (dropping connections and room state). Any other case — another verse
 * or endpoint, a hash a prod deploy rewrote, no record, no git dir — drops the
 * hash so the upload happens. Deciding after install and build leaves only
 * the deploy itself for another session to race with. Throws when `.deployed`
 * cannot be rewritten.
 */
export function prepareServerUpload(cwd: string, target: UploadTarget): ServerUploadMode {
  const record = readUploadRecord(cwd);
  const hash = readDeployedServerHash(cwd);
  if (
    target.verse &&
    record &&
    hash &&
    record.verse === target.verse &&
    record.remoteUrl === target.remoteUrl &&
    record.serverHash === hash
  ) {
    return "if_changed";
  }
  dropDeployedHash(cwd);
  return "always";
}

/**
 * Whether the preview deploy step ran: `uploaded` when every step passed,
 * `deploy_failed` when the deploy step (always the last) failed, `not_run`
 * when something before it failed (install, gameserver build, or preparing
 * `.deployed`). This is the one place that tells a deploy failure from an
 * earlier one; the upload record and the mismatch notice both use it.
 */
export type DeployOutcome = "uploaded" | "deploy_failed" | "not_run";

export function deployOutcome(
  result: { ok: true } | { ok: false; failedStep: PreflightStepResult },
  steps: PreflightSpec[],
): DeployOutcome {
  if (result.ok) return "uploaded";
  const deployStep = steps[steps.length - 1];
  return deployStep !== undefined && result.failedStep.command === deployStep.command ? "deploy_failed" : "not_run";
}

/**
 * After a preview: record the target the deploy step went to with the hash
 * the CLI left in `.deployed`; clear this folder's entry when the deploy step
 * failed or there is nothing to pair (the next preview then uploads). When the
 * deploy step did not run, the server still has what the entry says, so the
 * entry is left alone.
 */
export function recordServerUpload(cwd: string, target: UploadTarget, outcome: DeployOutcome): void {
  if (outcome === "not_run") return;
  const at = recordLocation(cwd);
  if (!at) return;
  const hash = outcome === "uploaded" ? readDeployedServerHash(cwd) : null;
  try {
    const all = readRecordFile(at.file);
    if (target.verse && hash) {
      all[at.key] = { verse: target.verse, serverHash: hash, remoteUrl: target.remoteUrl } satisfies PreviewUploadRecord;
    } else {
      delete all[at.key];
    }
    fs.writeFileSync(at.file, JSON.stringify(all, null, 2));
  } catch {
    /* best effort: a missing entry only costs one more upload */
  }
}

function previewTargetArgs(target: PreviewDeployTarget | undefined): string[] {
  const args: string[] = [];
  if (target?.verse) args.push("--verse", target.verse);
  if (target?.account) args.push("--account", target.account);
  return args;
}

function previewDeployCommand(target?: PreviewDeployTarget): string {
  return deployCliCommand(["--preview", ...previewTargetArgs(target)]);
}

/**
 * What the game client and `@agent8/deploy` would each read, taken once
 * before any preflight step runs, so the notice and the deploy flags come
 * from one read.
 */
export interface VerseSources {
  /** The client's verse / account: the env files in Vite's dev order. */
  verse: EnvValue;
  account: EnvValue;
  differences: VerseSourceDifference[];
  /**
   * What the deploy CLI uses for a value it gets no flag for (`.agent8.lock`,
   * else `.env`) — also when a higher env file sets the key empty, which
   * hides `.env` from the client but not from the CLI.
   */
  cliFallback: { verse: EnvValue; account: EnvValue };
}

export function readVerseSources(cwd: string): VerseSources {
  return {
    verse: readEnvValue(cwd, VERSE_KEY),
    account: readEnvValue(cwd, ACCOUNT_KEY),
    differences: verseSourceDifferences(cwd),
    cliFallback: { verse: readCliFallback(cwd, VERSE_KEY), account: readCliFallback(cwd, ACCOUNT_KEY) },
  };
}

/**
 * The verse / account the preview deploy must use: the values the game
 * client gets from the env files (Vite's dev order, so a `.env.local` value
 * wins over `.env`). A value no file sets is left out, so the CLI falls back
 * to its own lookup for it.
 */
export function readPreviewDeployTarget(
  cwd: string,
): { ok: true; target: PreviewDeployTarget; sources: VerseSources } | { ok: false; hint: string } {
  const sources = readVerseSources(cwd);
  for (const v of [sources.verse, sources.account]) {
    if (v.value && !isSafeCliValue(v.value)) {
      return {
        ok: false,
        hint: `VITE_AGENT8_VERSE / VITE_AGENT8_ACCOUNT in ${v.file} contain unexpected characters (only letters, digits, "_", "." and "-", not leading "-"), so the preview deploy cannot be pointed at the verse the client connects to. Fix the value in ${v.file}, then re-run.`,
      };
    }
  }
  return { ok: true, target: { verse: sources.verse.value, account: sources.account.value }, sources };
}

/**
 * Notice for a gameserver project whose `.agent8.lock` names another verse
 * or account than the env files the client reads. Built from `sources`, read
 * before the steps ran. `target` holds the flags this call passed to the
 * deploy step, so the hint reports what the deploy was given; null when no
 * deploy ran (`skipPreflight`, or an earlier step failed). `createdVerse` is
 * the verse this call's checkpoint wrote into `.env` because it had none.
 */
export function verseMismatchNotice(
  sources: VerseSources,
  target: PreviewDeployTarget | null,
  opts: { createdVerse?: string | null } = {},
): VerseMismatchNotice | undefined {
  const { differences } = sources;
  if (differences.length === 0) return undefined;
  // An env value that is not a plain id (refused as a flag) is masked like a
  // lock value: a cloned repo or other tooling may have written it.
  const clientValue = shownValue(sources.verse.value);
  const clientVerse = !clientValue || clientValue === UNUSABLE_VALUE ? clientValue : `${clientValue}-preview`;
  const listed = differences
    .map((d) => `${d.key}: .agent8.lock ${d.lock}, ${d.envFile ?? "env files"} ${d.env ?? "(not set)"}`)
    .join("; ");
  // What the deploy step was given, per value: the flag this call passed
  // (from the env file it was read from), else what the CLI falls back to
  // without a flag (`.agent8.lock`, else `.env`).
  const used = (flag: string | null | undefined, from: EnvValue, fallback: EnvValue): DeployedValue =>
    flag ? { value: flag, source: from.file } : { value: fallback.value, source: fallback.value ? fallback.file : null };
  const deployedWith = target
    ? {
        verse: used(target.verse, sources.verse, sources.cliFallback.verse),
        account: used(target.account, sources.account, sources.cliFallback.account),
      }
    : null;
  // Why the client has no value: no env file sets it, or the winning one sets it empty.
  const noClientValue = (key: string, from: EnvValue) =>
    from.file ? `${from.file} sets ${key} empty` : `No env file sets ${key}`;
  const parts: string[] = [];
  if (!deployedWith) {
    parts.push(
      `No preview deploy ran in this call. The client connects to ${clientVerse ? `${clientVerse} (from ${sources.verse.file})` : sources.verse.file ? `no verse (${sources.verse.file} sets it empty)` : "no verse (no env file sets one)"}; a deploy run by hand follows .agent8.lock instead.`,
    );
  } else {
    const { verse, account } = deployedWith;
    const say = (v: DeployedValue, suffix = "") => (v.value ? `${v.value}${v.value === UNUSABLE_VALUE ? "" : suffix} (from ${v.source})` : "none");
    parts.push(`The preview deploy ran with verse ${say(verse, "-preview")} and account ${say(account)}.`);
    if (!target?.verse && verse.source) {
      parts.push(
        `${noClientValue(VERSE_KEY, sources.verse)}, so the client has no verse to connect to while the server followed ${verse.source}.`,
      );
    } else if (verse.source) {
      parts.push("That verse is the one the client connects to.");
    }
    if (!target?.account && account.source) {
      parts.push(`${noClientValue(ACCOUNT_KEY, sources.account)}, so the account came from ${account.source}.`);
    }
  }
  // The file a copied verse has to go into for the client to read it: the
  // one that wins in Vite's order (even when it sets the key empty).
  const clientFile = sources.verse.file ?? ".env";
  // A verse only the lock holds: verse8_attach would not copy it but mint a
  // new verse, moving client and server off a verse that may already be
  // published. A missing account alone is not that case — attach then keeps
  // the verse and only adds the account.
  // A lock value that is not a plain id is masked and never offered for copying.
  const lockVerse = differences.find((d) => d.key === VERSE_KEY);
  const copyable = lockVerse !== undefined && lockVerse.lock !== UNUSABLE_VALUE;
  const ask = (after: string) =>
    copyable
      ? `Ask the user which verse is meant; if it is the .agent8.lock one (it may already be published), copy that value into ${clientFile}${after}.`
      : "The .agent8.lock verse is not a valid verse id; tell the user.";
  if (lockVerse && opts.createdVerse) {
    parts.push(
      `verse8_checkpoint created VITE_AGENT8_VERSE=${opts.createdVerse} in .env during this call because .env had none, while .agent8.lock names ${lockVerse.lock}. ` +
        ask(" and re-run"),
    );
  } else if (lockVerse && lockVerse.env === null) {
    // Attach writes `.env` only: it mints a verse when no env file sets the
    // key, but when a higher file sets it empty `.env` may already have one
    // (attach then changes nothing) and the empty value keeps winning anyway.
    parts.push(
      sources.verse.file === null
        ? "verse8_attach does not copy the .agent8.lock verse: it creates a new one. " + ask(" instead of running verse8_attach")
        : `${sources.verse.file} sets VITE_AGENT8_VERSE empty, which hides any .env verse from the client. ` + ask(""),
    );
  }
  return {
    differences,
    clientVerse,
    deployedWith,
    hint: `.agent8.lock disagrees with the env files the client reads (${listed}). ${parts.join(" ")} Tell the user the files disagree.`,
  };
}

/**
 * A gameserver preflight that stops before any step runs: no login, an
 * unsafe env value, or — with `error: "invalid_input"` and
 * `CHECK_DEPLOY_INPUTS_STEP` as the step — an upload endpoint off the
 * allow-list or a `.deployed` that is not a regular file. A regular
 * `.deployed` that cannot be written stops later, right before the deploy
 * step, as a failed `PREPARE_DEPLOYED_STEP`. It carries the verseMismatch
 * notice like a failed step does (no deploy ran, so `deployedWith` is null)
 * and, on the full preview, the checkpoint this call made (null when it
 * stopped before the checkpoint).
 */
function preflightSetupFailure(
  cwd: string,
  hint: string,
  stderrTail: string,
  opts: { commit?: CheckpointResult | null; createdVerse?: string | null; error?: "invalid_input" } = {},
): PreviewResult {
  const verseMismatch = verseMismatchNotice(readVerseSources(cwd), null, { createdVerse: opts.createdVerse });
  return {
    ok: false,
    stage: "preflight_failed",
    ...(opts.error ? { error: opts.error } : {}),
    hint: verseMismatch ? `${hint} See verseMismatch: .agent8.lock and the env files disagree.` : hint,
    failedStep: { command: opts.error ? CHECK_DEPLOY_INPUTS_STEP : previewDeployCommand(), durationMs: 0, exitCode: -1, stderrTail },
    stepsCompleted: [],
    gameserver: true,
    ...(verseMismatch ? { verseMismatch } : {}),
    ...("commit" in opts ? { commit: opts.commit } : {}),
  };
}

const UNSAFE_VALUE_TAIL = "unexpected characters in the env-file verse / account";
const UNTRUSTED_INPUT_TAIL = "a project file the deploy step would trust was refused";

function deployedWriteHint(cwd: string, e: unknown): string {
  return (
    `Could not update ${path.join(cwd, ".deployed")} (${safeErrorHint(e)}), which the preview deploy needs to decide whether to upload server.js. ` +
    "Make the file writable (or delete it), then re-run."
  );
}

/** `forgetDeployedServerHash`, with a write failure explained for the hint. */
function dropDeployedHash(cwd: string): boolean {
  try {
    return forgetDeployedServerHash(cwd);
  } catch (e) {
    if (e instanceof DeployInputError) throw e;
    throw new Error(deployedWriteHint(cwd, e));
  }
}

/**
 * The notice for a preflight that stopped at `failed`, and the line its hint
 * gets. The deploy flags count as used only when the deploy step itself
 * failed. The mismatch can be the cause only then, and only when the CLI took
 * some value from `.agent8.lock` (no flag for it): a flag overrides the lock,
 * and an install or build step does not read the verse.
 */
function failedPreflightNotice(
  sources: VerseSources,
  target: PreviewDeployTarget,
  steps: PreflightSpec[],
  failed: PreflightStepResult,
  opts: { createdVerse?: string | null } = {},
): { notice: VerseMismatchNotice | undefined; hintSuffix: string } {
  const deployRan = deployOutcome({ ok: false, failedStep: failed }, steps) === "deploy_failed";
  const notice = verseMismatchNotice(sources, deployRan ? target : null, opts);
  if (!notice) return { notice, hintSuffix: "" };
  const lockUsed =
    notice.deployedWith?.verse.source === AGENT8_LOCK_FILE || notice.deployedWith?.account.source === AGENT8_LOCK_FILE;
  return {
    notice,
    hintSuffix: lockUsed
      ? "\n.agent8.lock disagrees with the env files (see verseMismatch); the deploy took a value from .agent8.lock, so the mismatch may be why it failed — tell the user."
      : "\n.agent8.lock disagrees with the env files (see verseMismatch) — tell the user.",
  };
}

/** The name a failed `beforeDeploy` hook reports as its step (not the deploy step). */
export const PREPARE_DEPLOYED_STEP = "prepare .deployed for the preview deploy";
/**
 * The step a refused project file is reported as (the `.env` upload endpoint,
 * an `.env`, `.agent8.lock` or `.deployed` that is not a regular file, the
 * deploy CLI's own location): with `error: "invalid_input"`,
 * before any step or right before the deploy step.
 */
export const CHECK_DEPLOY_INPUTS_STEP = "check the project files the preview deploy trusts (.env upload endpoint, .agent8.lock, .deployed)";

/**
 * The hint of a preview stopped by `CHECK_DEPLOY_INPUTS_STEP` right before
 * the deploy step: the reason first, and no `skipPreflight` advice — skipping
 * the preflight would only leave the preview on older server code.
 */
function refusedInputHint(reason: string, ranBefore: string, after: string): string {
  return `${reason} The preview deploy did not run (stopped right before it, after ${ranBefore}). ${after}`;
}

function runPreflightSteps(
  cwd: string,
  steps: PreflightSpec[],
  timeoutMs: number,
  token: string | null,
  /**
   * Runs right before the last step (the gameserver deploy), after install and
   * build. A throw stops the preflight there, reported as a failed step named
   * `PREPARE_DEPLOYED_STEP` with the message as its stderr — or, when it is a
   * `DeployInputError`, named `CHECK_DEPLOY_INPUTS_STEP` with
   * `error: "invalid_input"`.
   */
  beforeDeploy?: () => void,
):
  | { ok: true; results: PreflightStepResult[] }
  | { ok: false; failedStep: PreflightStepResult; completed: PreflightStepResult[]; error?: "invalid_input" } {
  // The deploy CLI evaluates the project's server.js in the process that
  // holds V8_ACCESS_TOKEN, so its output may echo it. Mask the exact value
  // before any of it reaches a result or hint.
  const maskedTail = (s: string) => tail(token ? s.split(token).join("[REDACTED]") : s);
  const completed: PreflightStepResult[] = [];
  for (const [index, step] of steps.entries()) {
    // npx is a .cmd shim on Windows, so the steps run through the shell there
    // (the gameserver build failed with `spawnSync npx ENOENT` without it).
    // The deploy step is node itself with a script path: no shell.
    const shell = stepUsesShell(step);
    if (beforeDeploy && index === steps.length - 1) {
      try {
        beforeDeploy();
      } catch (e) {
        return {
          ok: false,
          failedStep: { command: e instanceof DeployInputError ? CHECK_DEPLOY_INPUTS_STEP : PREPARE_DEPLOYED_STEP, durationMs: 0, exitCode: -1, stdoutTail: "", stderrTail: maskedTail(safeErrorHint(e)) },
          completed,
          ...(e instanceof DeployInputError ? { error: e.code } : {}),
        };
      }
    }
    const start = Date.now();
    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    if (shell) {
      // Refuse rather than let cmd.exe interpret the token. The token is
      // reported as-is: it is the caller's own installCommand, never a secret.
      const unsafe = unsafeShellTokens([step.cmd, ...step.args]);
      if (unsafe.length > 0) {
        return {
          ok: false,
          failedStep: {
            command: step.command,
            durationMs: 0,
            exitCode: -1,
            stdoutTail: "",
            stderrTail: maskedTail(
              `command contains shell syntax (${unsafe.join(" ")}); on Windows preflight steps run through the shell, ` +
                `so pass a plain package-manager command such as "bun update" or "npm ci".`,
            ),
          },
          completed,
        };
      }
    }
    try {
      const out = execFileSync(step.cmd, step.args, {
        cwd,
        env: step.env,
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 50 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
        // npx is a .cmd shim on Windows; every token was checked above.
        shell,
      });
      stdout = String(out);
    } catch (e) {
      const err = e as NodeJS.ErrnoException & {
        stdout?: Buffer | string;
        stderr?: Buffer | string;
        status?: number | null;
        signal?: string | null;
      };
      stdout = String(err.stdout ?? "");
      stderr = String(err.stderr ?? err.message ?? "");
      // execFileSync exit code: status when known, signal when killed,
      // -1 for spawn / timeout errors.
      exitCode =
        typeof err.status === "number"
          ? err.status
          : err.signal
          ? 128
          : -1;
      const result: PreflightStepResult = {
        command: step.command,
        durationMs: Date.now() - start,
        exitCode,
        stdoutTail: maskedTail(stdout),
        stderrTail: maskedTail(stderr),
      };
      return { ok: false, failedStep: result, completed };
    }
    completed.push({
      command: step.command,
      durationMs: Date.now() - start,
      exitCode,
      stdoutTail: maskedTail(stdout),
      stderrTail: maskedTail(stderr),
    });
  }
  return { ok: true, results: completed };
}

/** `serverOnly`: gameserver build + preview upload, nothing else. */
function runServerOnlyPreview(input: PreviewInput, cwd: string): PreviewResult {
  if (!detectGameserver(cwd)) {
    return {
      ok: false,
      stage: "server_only",
      error: "no_gameserver",
      hint: `No game server in ${cwd} (no server.ts / server.js / server/). serverOnly deploys only a game server; use verse8_preview without it.`,
    };
  }
  const token = loadToken(cwd);
  if (!token) {
    return {
      ok: false,
      stage: "server_only",
      error: "not_logged_in",
      hint: `The preview deploy needs the Verse8 login: ${LOGIN_HINT}, then re-run.`,
    };
  }
  const resolved = readPreviewDeployTarget(cwd);
  if (!resolved.ok) return preflightSetupFailure(cwd, resolved.hint, UNSAFE_VALUE_TAIL);
  // INV-3: URL overrides are host-validated
  const untrusted = deployInputProblem(cwd);
  if (untrusted) return preflightSetupFailure(cwd, untrusted, UNTRUSTED_INPUT_TAIL, { error: "invalid_input" });
  // serverOnly is the explicit "deploy my server" call: it always uploads.
  // It still records the upload, so the next full preview knows it is there.
  // The hash is dropped (and the target read) right before the deploy step,
  // after the build, as on a full preview.
  let forcedServerUpload = false;
  let uploadTarget: UploadTarget = { verse: null, remoteUrl: null };
  const steps = buildPreflightSteps(input.installCommand, true, { token, skipInstall: true, target: resolved.target });
  // The verse the CLI deploys to as it can be shown: `UNUSABLE_VALUE` when it
  // is a lock value that is not a plain id (never recorded, but deployed to).
  let shownVerse: string | null = null;
  const result = runPreflightSteps(cwd, steps, input.preflightTimeoutMs, token, () => {
    // Again after the build, which ran project code: the files may have changed.
    assertDeployInputsTrusted(cwd);
    uploadTarget = readUploadTarget(cwd);
    shownVerse = readPreviewVerse(cwd).value;
    forcedServerUpload = dropDeployedHash(cwd);
  });
  recordServerUpload(cwd, uploadTarget, deployOutcome(result, steps));
  if (!result.ok) {
    const { notice: verseMismatch, hintSuffix } = failedPreflightNotice(resolved.sources, resolved.target, steps, result.failedStep);
    return {
      ok: false,
      stage: "preflight_failed",
      ...(result.error ? { error: result.error } : {}),
      hint: result.error
        ? refusedInputHint(result.failedStep.stderrTail ?? "", "the build", "The running dev server was not touched.") + hintSuffix
        : `Server-only preview deploy aborted at: ${result.failedStep.command} (exit ${result.failedStep.exitCode}). The running dev server was not touched.` +
          hintSuffix +
          (result.failedStep.stderrTail ? `\n--- stderr (last lines) ---\n${result.failedStep.stderrTail}` : ""),
      failedStep: result.failedStep,
      stepsCompleted: result.completed,
      gameserver: true,
      ...(verseMismatch ? { verseMismatch } : {}),
    };
  }
  const verseMismatch = verseMismatchNotice(resolved.sources, resolved.target);
  return {
    ok: true,
    serverOnly: true,
    preflight: {
      ran: true,
      gameserver: true,
      steps: result.results,
      ...(verseMismatch ? { verseMismatch } : {}),
      serverUpload: "always",
    },
    forcedServerUpload,
    // Where the deploy went: the flag, or the CLI's fallback without one;
    // `UNUSABLE_VALUE` (no `-preview`) when that is a lock value not shown.
    verse: shownVerse === UNUSABLE_VALUE ? UNUSABLE_VALUE : shownVerse ? `${shownVerse}-preview` : null,
  };
}

export async function runPreview(
  input: PreviewInput,
  serverCwd: string = process.cwd(),
): Promise<PreviewResult> {
  const cwd = path.resolve(input.projectDir ?? serverCwd);

  if (input.serverOnly) return runServerOnlyPreview(input, cwd);

  // The deploy step gets the login token and trusts `.env`'s upload endpoint
  // and `.deployed`. Refused here, before the checkpoint commits and pushes
  // (as verse8_deploy does), when this call would run that step; checked
  // again after the checkpoint and right before the deploy step.
  // INV-3: URL overrides are host-validated
  const untrustedAtStart = !input.skipPreflight && detectGameserver(cwd) ? deployInputProblem(cwd) : null;
  if (untrustedAtStart) {
    return preflightSetupFailure(cwd, untrustedAtStart, UNTRUSTED_INPUT_TAIL, { commit: null, error: "invalid_input" });
  }

  let checkpoint: (CheckpointResult & EnvCreatedVerse) | null = null;
  if (!input.startOnly) {
    // Build the checkpoint input by stripping preview-specific fields.
    const ckInput = checkpointInputSchema.parse({
      files: input.files,
      stageAll: input.stageAll,
      projectDir: input.projectDir,
      userPrompt: input.userPrompt,
      model: input.model,
      provider: input.provider,
      mcpServers: input.mcpServers,
      reasoning: input.reasoning,
      problemStatement: input.problemStatement,
      workSummary: input.workSummary,
      toolCalls: input.toolCalls,
      useAutoToolLog: input.useAutoToolLog,
      message: input.message,
      skipAttachCheck: input.skipAttachCheck,
    });
    checkpoint = await runCheckpoint(ckInput, serverCwd);
    // The preview shows the local working tree. We can safely launch it as
    // long as the change is captured somewhere in git — either already
    // committed (ok:true) OR there's nothing new to commit OR the local
    // commit succeeded but only the push to origin failed (the user can
    // retry push later without losing the preview-matches-local-commit
    // invariant).
    //
    // True blockers: commit couldn't be made at all, tree can't be staged,
    // token/attach missing. Those all mean the user would preview state that
    // never hit git, so we abort.
    const recoverableForPreview = new Set([
      "nothing_to_commit",
      "push_failed", // local commit succeeded; sync can be retried separately
    ]);
    if (
      !checkpoint.ok &&
      !recoverableForPreview.has((checkpoint as { error: string }).error)
    ) {
      return {
        ok: false,
        stage: "checkpoint",
        checkpoint,
        hint: `Preview not started because the checkpoint failed (${(checkpoint as { error: string }).error}). Fix the commit error before re-running verse8_preview. To intentionally show an unpersisted state, pass startOnly: true.`,
      };
    }
  }

  // The checkpoint's .env self-heal may have just minted a verse; the notice
  // says so, since a lock-only verse is then no longer "missing from .env".
  const createdVerse = checkpoint?.envCreatedVerse ?? null;
  let preflightSummary: PreflightSummary;
  if (input.skipPreflight) {
    const gameserver = detectGameserver(cwd);
    const verseMismatch = gameserver ? verseMismatchNotice(readVerseSources(cwd), null, { createdVerse }) : undefined;
    preflightSummary = {
      ran: false,
      gameserver,
      steps: [],
      skipReason: "skipPreflight_flag",
      ...(verseMismatch ? { verseMismatch } : {}),
    };
  } else {
    const gameserver = detectGameserver(cwd);
    // `@agent8/deploy --preview` needs the login. The checkpoint already
    // gates on it, but startOnly skips the checkpoint — fail here rather
    // than after a full install + gameserver build.
    const token = gameserver ? loadToken(cwd) : null;
    const failedEarly = { commit: checkpoint, createdVerse };
    if (gameserver && !token) {
      return preflightSetupFailure(
        cwd,
        `Not logged in to Verse8, and the gameserver preview deploy needs the login: ${LOGIN_HINT}, then re-run verse8_preview.`,
        "not logged in to Verse8",
        failedEarly,
      );
    }
    // Read after the checkpoint: its self-heal may have just written .env.
    const resolved = gameserver ? readPreviewDeployTarget(cwd) : null;
    if (resolved && !resolved.ok) return preflightSetupFailure(cwd, resolved.hint, UNSAFE_VALUE_TAIL, failedEarly);
    // Again after the checkpoint (its self-heal may have written `.env`),
    // before install and build; and once more right before the deploy step.
    // INV-3: URL overrides are host-validated
    const untrusted = gameserver ? deployInputProblem(cwd) : null;
    if (untrusted) {
      return preflightSetupFailure(cwd, untrusted, UNTRUSTED_INPUT_TAIL, { ...failedEarly, error: "invalid_input" });
    }
    // `.deployed` keeps one server.js hash for every verse, and the deploy
    // CLI skips the upload when it matches — so after the target verse
    // changed (an `.env` edit, or the flags replacing the lock's verse) the
    // new verse would get no server while the result says it was deployed.
    // The hash is dropped unless the last preview upload went to this verse
    // and endpoint with this hash (then the CLI's own check skips unchanged
    // code). Decided right before the deploy step, after install and build.
    let uploadTarget: UploadTarget = { verse: null, remoteUrl: null };
    let serverUpload: ServerUploadMode | undefined;
    const steps = buildPreflightSteps(input.installCommand, gameserver, { token, target: resolved?.target });
    const result = runPreflightSteps(
      cwd,
      steps,
      input.preflightTimeoutMs,
      token,
      gameserver
        ? () => {
            assertDeployInputsTrusted(cwd);
            uploadTarget = readUploadTarget(cwd);
            serverUpload = prepareServerUpload(cwd, uploadTarget);
          }
        : undefined,
    );
    if (gameserver) recordServerUpload(cwd, uploadTarget, deployOutcome(result, steps));
    const deployVerse = uploadTarget.verse;
    if (!result.ok) {
      const failed = resolved?.ok
        ? failedPreflightNotice(resolved.sources, resolved.target, steps, result.failedStep, { createdVerse })
        : { notice: undefined, hintSuffix: "" };
      const verseMismatch = failed.notice;
      return {
        ok: false,
        stage: "preflight_failed",
        ...(result.error ? { error: result.error } : {}),
        hint: result.error
          ? refusedInputHint(result.failedStep.stderrTail ?? "", "install and build", "Dev server NOT started.") + failed.hintSuffix
          : `Preflight aborted at: ${result.failedStep.command} (exit ${result.failedStep.exitCode}). ` +
            `Dev server NOT started — fix the failure and re-run, or pass skipPreflight: true if you have already provisioned the environment.` +
            failed.hintSuffix +
            (result.failedStep.stderrTail
              ? `\n--- stderr (last lines) ---\n${result.failedStep.stderrTail}`
              : ""),
        failedStep: result.failedStep,
        stepsCompleted: result.completed,
        gameserver,
        ...(verseMismatch ? { verseMismatch } : {}),
        commit: checkpoint,
      };
    }
    const verseMismatch = resolved?.ok
      ? verseMismatchNotice(resolved.sources, resolved.target, { createdVerse })
      : undefined;
    preflightSummary = {
      ran: true,
      gameserver,
      steps: result.results,
      ...(verseMismatch ? { verseMismatch } : {}),
      ...(serverUpload ? { serverUpload } : {}),
      ...(serverUpload === "if_changed"
        ? {
            serverUploadHint:
              `server.js was uploaded to ${deployVerse}-preview only if it changed since this folder's last preview upload there. ` +
              "If the web editor or another clone may have deployed different server code to that verse, or another deploy in this folder (e.g. verse8_deploy in another session) ran at the same time, re-run with serverOnly: true.",
          }
        : {}),
    };
  }

  const port = input.previewPort;
  const url = `http://localhost:${port}`;
  // Best-effort: derive from origin. The link is additive — missing/null
  // just means the envelope omits it rather than breaking the preview.
  const projectPath = deriveProjectPathFromOrigin(cwd);
  const webEditor = projectPath ? buildWebEditorLink(projectPath) : null;

  const inUse = await isLoopbackPortInUse(port);
  if (inUse) {
    return {
      ok: true,
      commit: checkpoint,
      preflight: preflightSummary,
      preview: { status: "already_running", url },
      webEditor,
    };
  }

  const [cmd, args] = splitCommand(input.previewCommand);
  if (!cmd) {
    return {
      ok: false,
      stage: "preview_spawn_failed",
      error: "empty_command",
      hint: "previewCommand resolved to an empty string",
      command: input.previewCommand,
      commit: checkpoint,
      preflight: preflightSummary,
    };
  }
  const logAbs = path.resolve(cwd, input.logPath);
  try {
    fs.mkdirSync(path.dirname(logAbs), { recursive: true });
  } catch {
    /* non-fatal — spawn will surface the real error below */
  }

  let pid: number | undefined;
  let spawnError: Error | null = null;
  let exitCode: number | null = null;
  try {
    const fd = fs.openSync(logAbs, "a");
    const child = spawn(cmd, args, {
      cwd,
      detached: true,
      stdio: ["ignore", fd, fd],
      env: sanitizeChildEnv(),
    });
    pid = child.pid;
    // Capture async spawn failures (ENOENT on missing `bun`, etc.) that
    // surface AFTER spawn() itself returns. waitForDevServer checks
    // isProcessAlive → the error here is retained for the failure hint.
    child.on("error", (err) => {
      spawnError = err;
    });
    child.on("exit", (code) => {
      exitCode = code;
    });
    child.unref();
    // The child inherits a dup of fd as stdout+stderr, so close the parent
    // handle immediately. Leaving it open leaks a file descriptor for the
    // lifetime of the MCP server (the parent side never sees close).
    try {
      fs.closeSync(fd);
    } catch {
      /* non-fatal */
    }
  } catch (e) {
    return {
      ok: false,
      stage: "preview_spawn_failed",
      error: (e as Error).name || "spawn_failed",
      hint: (e as Error).message,
      command: input.previewCommand,
      commit: checkpoint,
      preflight: preflightSummary,
    };
  }

  // Verify the dev server actually binds the port before claiming success.
  // Without this the tool would happily return "started" even when the
  // child died at boot (missing script, port conflict, missing deps, etc.).
  const readiness = await waitForDevServer(
    port,
    pid,
    input.readinessTimeoutMs,
  );
  if (!readiness.ready) {
    const tail = readLogTail(logAbs);
    const err = spawnError as Error | null;
    const reasonHint =
      readiness.reason === "child_exited"
        ? `Dev server process (pid=${pid}) exited before binding port ${port}${
            exitCode !== null ? ` (exit code ${exitCode})` : ""
          }.${err ? ` spawn error: ${err.message}.` : ""}`
        : `Dev server did not bind port ${port} within ${input.readinessTimeoutMs}ms after spawn.`;
    const tailHint =
      tail.length > 0
        ? ` Last log lines from ${logAbs}:\n${tail}`
        : ` (No output captured in ${logAbs}.)`;
    return {
      ok: false,
      stage: "dev_server_not_ready",
      error:
        readiness.reason === "child_exited"
          ? "dev_server_exited"
          : "dev_server_not_ready",
      hint: `${reasonHint}${tailHint}`,
      command: input.previewCommand,
      pid,
      logPath: logAbs,
      logTail: tail,
      exitCode,
      commit: checkpoint,
      preflight: preflightSummary,
    };
  }

  return {
    ok: true,
    commit: checkpoint,
    preflight: preflightSummary,
    preview: {
      status: "started",
      url,
      pid,
      command: input.previewCommand,
      logPath: logAbs,
    },
    webEditor,
  };
}
