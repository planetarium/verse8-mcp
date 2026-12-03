import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { detectAttachment, type AttachmentState } from "../context/attachment.js";
import { detectWorkspace } from "../context/workspace.js";
import {
  ensureVerse8EnvFile,
  readEnvAccount,
  type EnsureVerse8EnvResult,
} from "../context/envFile.js";
import {
  ensureClaudeGitIgnore,
  ensureVerse8GitIgnore,
  type EnsureGitIgnoreResult,
} from "../context/gitIgnore.js";
import { loadToken } from "../context/token.js";
import { verifyToken } from "../api/v8MemeApi.js";
import {
  listSkillResources,
  vendorPluginsRoot,
} from "../resources/skills.js";
import {
  selectProjectSkills,
  type PluginGateReason,
  type ProjectSkillSelection,
} from "../resources/pluginGate.js";
import {
  writeSkillFiles,
  snapshotFile as snapshotFileBytes,
  type SkillFileChange,
  type SkillWriteResult,
} from "./skillWriter.js";
import { isSafeAbsPath } from "../util/safePath.js";
import {
  isPathInside,
  projectWriter,
  resolveCandidates,
  resolveLoose,
  type ProjectWriter,
} from "../util/projectWrite.js";
import {
  AGENTS_MD_TEMPLATE,
  AGENTS_MD_TEMPLATE_HAS_CATALOG_MARKER,
} from "../prompts/agentsMdTemplate.js";
import {
  renderTemplateDoc,
  upsertManagedBlock,
  type ManagedBlockAction,
} from "../prompts/agentsDocBlock.js";
import { resolveHooksDir, writeHook } from "../context/hooks.js";
import {
  renderPluginInstructions,
  renderSkillsCatalog,
} from "../resources/skillCatalog.js";
import { RollbackJournal } from "../util/rollback.js";

/**
 * `verse8_attach` — bring an already-cloned gitlab.verse8.io project under
 * verse8-mcp governance without going through verse8_new_project.
 *
 * Installs both git hooks (pre-commit origin check, commit-msg V8 format
 * validator), drops AGENTS.md so the host LLM is explicitly guided to use
 * verse8_checkpoint for commits, and ensures `.verse8/project.json` exists.
 *
 * Idempotent: running on an already-attached project re-verifies files
 * without clobbering existing content (unless `overwriteAgentsDoc` is true).
 * An existing AGENTS.md / CLAUDE.md keeps its text; only the marked
 * verse8-mcp section (skills catalog) is added or refreshed (#74).
 */

export const attachInputSchema = z
  .object({
    projectDir: z
      .string()
      .min(1)
      .refine(isSafeAbsPath, {
        message:
          "projectDir must not contain `..`, NUL byte, or redundant separators (rejected at MCP dispatch boundary)",
      })
      .optional()
      .describe(
        "Absolute path to the project root. Defaults to process.cwd(). Use when the MCP server's cwd is a parent of the project.",
      ),
    overwriteAgentsDoc: z
      .boolean()
      .default(false)
      .describe(
        "When true, overwrite both AGENTS.md and CLAUDE.md with the current verse8-mcp template — edits in either file are lost. Default false keeps their text and only adds or refreshes the verse8-mcp section (between its marker comments) with the skills catalog.",
      ),
    overwriteAllSkills: z
      .boolean()
      .default(false)
      .describe(
        "When true, force-overwrite every bundled skill file under .claude/skills/, ignoring any hash-drift signals that would normally protect a user-edited copy. Default false preserves user edits.",
      ),
    pruneOrphanedSkills: z
      .boolean()
      .default(false)
      .describe(
        "When true, delete .claude/skills/<name>/SKILL.md for skills no longer bundled by verse8-mcp, but only where the file still carries an unedited verse8-mcp hash marker (proving we wrote it and the user has not changed it). Other files in the folder are kept; the folder goes only if that leaves it empty. Default false leaves orphans on disk to preserve user work.",
      ),
    overwriteEnv: z
      .boolean()
      .default(false)
      .describe(
        "When true, force-write the `.env` file's VITE_AGENT8_ACCOUNT / VITE_AGENT8_VERSE keys from the currently logged-in wallet, minting a fresh VITE_AGENT8_VERSE timestamp. Default false preserves any pre-existing account binding per the 'once set, never auto-overwritten' contract.",
      ),
  })
  .strict();

export type AttachInput = z.infer<typeof attachInputSchema>;

export type AttachResult =
  | {
      ok: true;
      projectDir: string;
      installed: {
        preCommitHook: "created" | "already-present";
        commitMsgHook: "created" | "already-present";
        agentsDoc: AgentsDocStatus;
        agentsDocFiles: AgentsDocFiles;
        projectMarker: "created" | "already-present";
        skills: SkillWriteResult;
        skillPlugins: SkillPluginsReport;
        env: EnsureVerse8EnvResult;
        gitIgnore: EnsureGitIgnoreResult;
        claudeGitIgnore: EnsureGitIgnoreResult;
      };
      state: AttachmentState;
    }
  | { ok: false; error: "not_a_verse_project"; hint: string }
  | { ok: false; error: "missing_git"; hint: string }
  | { ok: false; error: "attach_failed"; hint: string };

const PRE_COMMIT_SCRIPT = '#!/bin/sh\nexec verse8-mcp hook pre-commit "$@"\n';
const COMMIT_MSG_SCRIPT = '#!/bin/sh\nexec verse8-mcp hook commit-msg "$@"\n';

export async function runAttach(
  input: AttachInput,
  serverCwd: string = process.cwd(),
): Promise<AttachResult> {
  const projectDir = path.resolve(input.projectDir ?? serverCwd);

  // Attachable iff workspaceMode is "attached" (already done, idempotent
  // re-run) or "unattached_clone" (verse8 origin OR legacy marker — either
  // is sufficient). Keeping the two conditions in parallel so fresh clones
  // (origin=gitlab.verse8.io, no marker) pass the gate; the pre-0.5.5 code
  // AND-ed both checks via detectVerseProject, which silently rejected
  // every un-attached clone.
  const workspace = detectWorkspace(projectDir);
  const attachable =
    workspace.workspaceMode === "attached" ||
    workspace.workspaceMode === "unattached_clone";
  if (!attachable) {
    return {
      ok: false,
      error: "not_a_verse_project",
      hint: `${projectDir} is not a verse8 project (originHost=${workspace.originHost ?? "<none>"}, hasMarker=${workspace.hasProjectMarker}, mode=${workspace.workspaceMode}). Expected gitlab.verse8.io origin OR a .verse8/project.json marker.`,
    };
  }

  const gitDir = path.join(projectDir, ".git");
  try {
    if (!fs.statSync(gitDir).isDirectory()) {
      return {
        ok: false,
        error: "missing_git",
        hint: `${projectDir}/.git is not a directory — is this a git working copy?`,
      };
    }
  } catch {
    return {
      ok: false,
      error: "missing_git",
      hint: `${projectDir} has no .git directory`,
    };
  }

  const walletAddress = await resolveWalletAddress(projectDir);

  try {
    const installed = applyAttachmentArtifacts(projectDir, {
      overwrite: input.overwriteAgentsDoc === true,
      projectId: workspace.projectId ?? undefined,
      overwriteAllSkills: input.overwriteAllSkills === true,
      pruneOrphanedSkills: input.pruneOrphanedSkills === true,
      walletAddress,
      overwriteEnv: input.overwriteEnv === true,
    });

    const state = detectAttachment(projectDir);
    return { ok: true, projectDir, installed, state };
  } catch (e) {
    return {
      ok: false,
      error: "attach_failed",
      hint: (e as Error).message,
    };
  }
}

/** Writes hooks + agents doc + marker + skills + env. Shared by runAttach and runNewProject. */
export type AttachFailStep =
  | "hooks"
  | "agentsDoc"
  | "marker"
  | "skills"
  | "env"
  | "gitIgnore"
  | "claudeGitIgnore";

export interface ApplyAttachmentArtifactsOptions {
  overwrite: boolean;
  projectId?: string;
  overwriteAllSkills?: boolean;
  pruneOrphanedSkills?: boolean;
  /** Wallet for .env VITE_AGENT8_ACCOUNT; null degrades to skipped-not-logged-in. */
  walletAddress?: string | null;
  overwriteEnv?: boolean;
  /** Test-only: throw after the named step to verify AC-ATOMICITY rollback. */
  __failAfter?: AttachFailStep;
}

export interface ApplyAttachmentArtifactsResult {
  preCommitHook: "created" | "already-present";
  commitMsgHook: "created" | "already-present";
  agentsDoc: AgentsDocStatus;
  agentsDocFiles: AgentsDocFiles;
  projectMarker: "created" | "already-present";
  skills: SkillWriteResult;
  skillPlugins: SkillPluginsReport;
  env: EnsureVerse8EnvResult;
  gitIgnore: EnsureGitIgnoreResult;
  claudeGitIgnore: EnsureGitIgnoreResult;
}

/**
 * `created` / `overwritten`: both docs are the verse8 template.
 * `updated`: an existing doc kept its text and got the verse8-mcp section
 * added or refreshed, or a missing counterpart was copied (#74).
 * `skipped-existing`: nothing changed.
 */
export type AgentsDocStatus = "created" | "skipped-existing" | "overwritten" | "updated";
export type AgentsDocName = "AGENTS.md" | "CLAUDE.md";
/**
 * Per file: `section-added` / `section-updated` — only the marked section
 * changed; `copied` — the file was missing and is now a copy of the other;
 * `malformed-section` — more than one marker pair, or an end before the
 * start, so the file was left as is.
 */
export type AgentsDocFileStatus =
  | "created"
  | "overwritten"
  | "copied"
  | "section-added"
  | "section-updated"
  | "unchanged"
  | "malformed-section";
export type AgentsDocFiles = Record<AgentsDocName, AgentsDocFileStatus>;

/**
 * Which vendored plugins this project gets, and why — read from the
 * project's `package.json` at attach time (see `pluginGate.ts`).
 */
export interface SkillPluginsReport {
  dependencies: "package.json" | "missing" | "invalid";
  active: Array<{ name: string; reason: PluginGateReason; matched?: string[] }>;
  inactive: Array<{ name: string; reason: PluginGateReason; requiresPackage: string[] }>;
}

function reportSkillPlugins(selection: ProjectSkillSelection): SkillPluginsReport {
  return {
    dependencies: selection.dependencies.source,
    active: selection.plugins
      .filter((p) => p.active)
      .map((p) => ({ name: p.name, reason: p.reason, ...(p.matched ? { matched: p.matched } : {}) })),
    inactive: selection.plugins
      .filter((p) => !p.active)
      .map((p) => ({ name: p.name, reason: p.reason, requiresPackage: p.requiresPackage })),
  };
}

// INV-7: `overwriteAllSkills: true` does not cascade to .env (and vice-versa)
export function applyAttachmentArtifacts(
  projectDir: string,
  opts: ApplyAttachmentArtifactsOptions,
): ApplyAttachmentArtifactsResult {
  const hooksDir = resolveHooksDir(projectDir);
  const defaultHooksDir = path.join(projectDir, ".git", "hooks");
  if (hooksDir !== defaultHooksDir) {
    console.error(
      `[verse8-attach] writing hooks to custom core.hooksPath: ${hooksDir}`,
    );
  }
  // Only skills that apply to this project: top-level ones plus those of
  // plugins whose `requiresPackage` the project's package.json satisfies.
  const selection = selectProjectSkills(listSkillResources(), projectDir, vendorPluginsRoot());
  const journal = new RollbackJournal();
  // INV-14: Attach writes never leave the project folder
  const writer = projectWriter(projectDir, { tool: "verse8_attach" });
  let preCommitHook: "created" | "already-present" = "already-present";
  let commitMsgHook: "created" | "already-present" = "already-present";
  const { hooksWriter, hooksWriteDir } = pickHooksWriter(projectDir, hooksDir, writer);

  try {
    // Step 1 — hooks. A hook this run replaces gets its bytes and mode back
    // on rollback; one it created is removed.
    for (const [name, script] of [
      ["pre-commit", PRE_COMMIT_SCRIPT],
      ["commit-msg", COMMIT_MSG_SCRIPT],
    ] as const) {
      const p = path.join(hooksWriteDir, name);
      const before = snapshotFileBytes(p);
      const status = writeHook(hooksWriter, hooksWriteDir, name, script);
      if (name === "pre-commit") preCommitHook = status;
      else commitMsgHook = status;
      if (status === "created") {
        journal.record(() =>
          before
            ? hooksWriter.writeFileAtomic(p, before.bytes, before.mode)
            : hooksWriter.removeFile(p),
        );
      }
    }
    maybeFail(opts.__failAfter, "hooks");

    // Step 2 — AGENTS.md / CLAUDE.md.
    const agentsSnapshot = snapshotAgentsDocs(projectDir);
    const { status: agentsDoc, files: agentsDocFiles } = writeAgentsDoc(
      writer,
      projectDir,
      opts.overwrite,
      selection,
    );
    if (agentsDoc !== "skipped-existing") {
      journal.record(() => restoreAgentsDocs(writer, projectDir, agentsSnapshot));
    }
    maybeFail(opts.__failAfter, "agentsDoc");

    // Step 3 — project marker.
    const markerSnapshot = snapshotMarker(projectDir);
    const projectMarker = ensureProjectMarker(writer, projectDir, opts.projectId);
    if (projectMarker === "created") {
      journal.record(() => restoreMarker(writer, projectDir, markerSnapshot));
    }
    maybeFail(opts.__failAfter, "marker");

    // Step 4 — skills.
    const skillsRoot = path.join(projectDir, ".claude", "skills");
    const createdDirs = {
      claude: !safeIsDir(path.dirname(skillsRoot)),
      skillsRoot: !safeIsDir(skillsRoot),
    };
    // Registered before writing: `changes` fills in as files change, so a
    // throw halfway through (EACCES, ENOSPC, …) still rolls back the skills
    // already written, overwritten or removed.
    const changes: SkillFileChange[] = [];
    journal.record(() => reverseSkillWrites(writer, skillsRoot, changes, createdDirs));
    const result = writeSkillFiles(projectDir, selection.active, {
      overwriteAll: opts.overwriteAllSkills === true,
      pruneOrphaned: opts.pruneOrphanedSkills === true,
      retire: selection.inactive.map((s) => s.name),
      onChange: (change) => changes.push(change),
    });
    maybeFail(opts.__failAfter, "skills");

    // Step 5 — .env.
    const envPath = path.join(projectDir, ".env");
    const envSnapshot = snapshotFile(envPath);
    const env = ensureVerse8EnvFile(projectDir, opts.walletAddress ?? null, {
      overwrite: opts.overwriteEnv === true,
      tool: "verse8_attach",
    });
    if (
      env.status === "created" ||
      env.status === "added-missing" ||
      env.status === "overwrote"
    ) {
      journal.record(() => restoreFile(writer, envPath, envSnapshot));
    }
    maybeFail(opts.__failAfter, "env");

    // Step 6 — .verse8/.gitignore.
    const gitIgnorePath = path.join(projectDir, ".verse8", ".gitignore");
    const gitIgnoreSnapshot = snapshotFile(gitIgnorePath);
    const gitIgnore = ensureVerse8GitIgnore(projectDir);
    if (gitIgnore.status !== "already-present") {
      journal.record(() => restoreFile(writer, gitIgnorePath, gitIgnoreSnapshot));
    }
    maybeFail(opts.__failAfter, "gitIgnore");

    // Step 7 — .claude/.gitignore (keeps vendored skill bundle out of git).
    const claudeGitIgnorePath = path.join(projectDir, ".claude", ".gitignore");
    const claudeGitIgnoreSnapshot = snapshotFile(claudeGitIgnorePath);
    const claudeGitIgnore = ensureClaudeGitIgnore(projectDir);
    if (claudeGitIgnore.status !== "already-present") {
      journal.record(() =>
        restoreFile(writer, claudeGitIgnorePath, claudeGitIgnoreSnapshot),
      );
    }
    maybeFail(opts.__failAfter, "claudeGitIgnore");

    return {
      preCommitHook,
      commitMsgHook,
      agentsDoc,
      agentsDocFiles,
      projectMarker,
      skills: result,
      skillPlugins: reportSkillPlugins(selection),
      env,
      gitIgnore,
      claudeGitIgnore,
    };
  } catch (e) {
    journal.rollback();
    throw e;
  }
}

/**
 * Which writer the hooks go through, and the folder to write them in.
 *
 * - Hooks folder inside the working tree (default `.git/hooks`, or a
 *   relative `core.hooksPath` that stays in the project): the project writer,
 *   so a working-tree link out of the project is refused.
 * - Hooks folder under `<project>/.git` whose real location is elsewhere
 *   (`.git` or `.git/hooks` is a link): git cannot commit a `.git` entry, so
 *   no clone produces this; it is the user's own setup, like `core.hooksPath`.
 *   Writes go to that real folder, confined to it.
 * - `core.hooksPath` outside the project (absolute or relative): the user's
 *   own git setting; writes are confined to that folder.
 */
function pickHooksWriter(
  projectDir: string,
  hooksDir: string,
  writer: ProjectWriter,
): { hooksWriter: ProjectWriter; hooksWriteDir: string } {
  if (!isPathInside(projectDir, hooksDir)) {
    return { hooksWriter: projectWriter(hooksDir, { tool: "verse8_attach" }), hooksWriteDir: hooksDir };
  }
  if (isPathInside(path.join(projectDir, ".git"), hooksDir)) {
    // Two readings (win32) that disagree fall through to the project
    // writer, which refuses whichever of them leads outside.
    const readings = resolveCandidates(hooksDir);
    const realHooks = readings[0];
    if (readings.length === 1 && !isPathInside(resolveLoose(projectDir), realHooks)) {
      return { hooksWriter: projectWriter(realHooks, { tool: "verse8_attach" }), hooksWriteDir: realHooks };
    }
  }
  return { hooksWriter: writer, hooksWriteDir: hooksDir };
}

function maybeFail(
  failAfter: AttachFailStep | undefined,
  step: AttachFailStep,
): void {
  if (failAfter === step) {
    throw new Error(`__failAfter:${step}`);
  }
}

interface FileSnapshot {
  existed: boolean;
  content?: string;
  mode?: number;
}

function snapshotFile(p: string): FileSnapshot {
  try {
    const stat = fs.statSync(p);
    if (!stat.isFile()) return { existed: false };
    return {
      existed: true,
      content: fs.readFileSync(p, "utf8"),
      mode: stat.mode & 0o777,
    };
  } catch {
    return { existed: false };
  }
}

function restoreFile(writer: ProjectWriter, p: string, snap: FileSnapshot): void {
  if (snap.existed && typeof snap.content === "string") {
    writer.mkdirp(path.dirname(p));
    writer.writeFile(p, snap.content, snap.mode ? { mode: snap.mode } : undefined);
  } else {
    try {
      writer.removeFile(p);
    } catch {
      /* already gone */
    }
  }
}

interface AgentsSnapshot {
  agents: FileSnapshot;
  claude: FileSnapshot;
}

function snapshotAgentsDocs(projectDir: string): AgentsSnapshot {
  return {
    agents: snapshotFile(path.join(projectDir, "AGENTS.md")),
    claude: snapshotFile(path.join(projectDir, "CLAUDE.md")),
  };
}

function restoreAgentsDocs(
  writer: ProjectWriter,
  projectDir: string,
  snap: AgentsSnapshot,
): void {
  restoreFile(writer, path.join(projectDir, "AGENTS.md"), snap.agents);
  restoreFile(writer, path.join(projectDir, "CLAUDE.md"), snap.claude);
}

interface MarkerSnapshot {
  file: FileSnapshot;
  dirExistedBefore: boolean;
}

function snapshotMarker(projectDir: string): MarkerSnapshot {
  const verse8Dir = path.join(projectDir, ".verse8");
  const file = snapshotFile(path.join(verse8Dir, "project.json"));
  return { file, dirExistedBefore: safeIsDir(verse8Dir) };
}

function restoreMarker(
  writer: ProjectWriter,
  projectDir: string,
  snap: MarkerSnapshot,
): void {
  const verse8Dir = path.join(projectDir, ".verse8");
  restoreFile(writer, path.join(verse8Dir, "project.json"), snap.file);
  // If we created .verse8/ AND it's now empty, remove it.
  if (!snap.dirExistedBefore) writer.removeDirIfEmpty(verse8Dir);
}

function safeIsDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Undo exactly the file changes `writeSkillFiles` reported, newest first.
 * A skill directory is removed only when this run created it; one that
 * already existed (a retired skill's folder can keep the user's notes)
 * loses at most the SKILL.md this run wrote. `.claude/skills/` and
 * `.claude/` go only if this run created them and they end up empty.
 */
// INV-6: Skills outside the bundle are never touched
function reverseSkillWrites(
  writer: ProjectWriter,
  skillsRoot: string,
  changes: SkillFileChange[],
  createdDirs: { claude: boolean; skillsRoot: boolean },
): void {
  for (const change of [...changes].reverse()) {
    const dir = path.join(skillsRoot, change.name);
    const file = path.join(dir, "SKILL.md");
    try {
      if (change.kind === "created") {
        writer.removeFile(file);
        if (change.dirCreated) writer.removeDirIfEmpty(dir);
      } else {
        // overwritten / removed: put the previous bytes and mode back.
        writer.mkdirp(dir);
        writer.writeFileAtomic(file, change.previous.bytes, change.previous.mode);
      }
    } catch {
      /* best-effort */
    }
  }
  if (createdDirs.skillsRoot) writer.removeDirIfEmpty(skillsRoot);
  if (createdDirs.claude) writer.removeDirIfEmpty(path.dirname(skillsRoot));
}

const AGENTS_DOC_NAMES = ["AGENTS.md", "CLAUDE.md"] as const;

function readDocIfFile(p: string): string | null {
  try {
    if (!fs.statSync(p).isFile()) return null;
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

const BLOCK_STATUS: Record<ManagedBlockAction, AgentsDocFileStatus> = {
  added: "section-added",
  updated: "section-updated",
  unchanged: "unchanged",
  malformed: "malformed-section",
};

function writeAgentsDoc(
  writer: ProjectWriter,
  projectDir: string,
  overwrite: boolean,
  selection: ProjectSkillSelection,
): { status: AgentsDocStatus; files: AgentsDocFiles } {
  // Dual-write: AGENTS.md (OMC/OpenAI) + CLAUDE.md (Claude Code native).
  const paths = {
    "AGENTS.md": path.join(projectDir, "AGENTS.md"),
    "CLAUDE.md": path.join(projectDir, "CLAUDE.md"),
  };
  const current = {
    "AGENTS.md": readDocIfFile(paths["AGENTS.md"]),
    "CLAUDE.md": readDocIfFile(paths["CLAUDE.md"]),
  };
  const existsAny = current["AGENTS.md"] !== null || current["CLAUDE.md"] !== null;
  // Active plugins' instructions follow the catalog, as the container
  // appends them after its base instructions.
  const parts = {
    catalog: renderSkillsCatalog(selection.active),
    instructions: renderPluginInstructions(selection.plugins),
  };

  const next: Record<AgentsDocName, string> = { "AGENTS.md": "", "CLAUDE.md": "" };
  const files = {} as AgentsDocFiles;
  if (!existsAny || overwrite) {
    const rendered = renderTemplateDoc(AGENTS_MD_TEMPLATE, parts);
    for (const name of AGENTS_DOC_NAMES) {
      next[name] = rendered;
      files[name] = existsAny ? "overwritten" : "created";
    }
  } else {
    // #74: an existing doc (a web template's AGENTS.md, or the user's own)
    // keeps its text; only the marked verse8-mcp section is added or
    // refreshed. A missing counterpart becomes a copy, as both are written
    // together everywhere else — Claude Code reads only CLAUDE.md.
    for (const name of AGENTS_DOC_NAMES) {
      const text = current[name];
      if (text === null) continue;
      const r = upsertManagedBlock(text, parts);
      next[name] = r.content;
      files[name] = BLOCK_STATUS[r.action];
    }
    for (const name of AGENTS_DOC_NAMES) {
      if (current[name] !== null) continue;
      const other = name === "AGENTS.md" ? "CLAUDE.md" : "AGENTS.md";
      next[name] = next[other];
      files[name] = "copied";
    }
  }

  const toWrite = AGENTS_DOC_NAMES.filter((name) => next[name] !== current[name]);
  // All checked before any is written, so a refused CLAUDE.md does not
  // leave a half-updated pair behind.
  for (const name of toWrite) writer.assertInside(paths[name]);
  for (const name of toWrite) writer.writeFile(paths[name], next[name]);

  const status: AgentsDocStatus = !existsAny
    ? "created"
    : overwrite
      ? "overwritten"
      : toWrite.length > 0
        ? "updated"
        : "skipped-existing";
  return { status, files };
}

// Back-compat re-exports — skillWriter.test.mjs imports these names from
// attach.ts. Source of truth lives in src/prompts/agentsMdTemplate.ts (M1b-1).
export const AGENTS_MD_TEMPLATE_SOURCE = AGENTS_MD_TEMPLATE;
export { AGENTS_MD_TEMPLATE_HAS_CATALOG_MARKER };

/** Resolve wallet: .env (immutable once set) > verifyToken > null. */
async function resolveWalletAddress(projectDir: string): Promise<string | null> {
  const fromEnv = readEnvAccount(projectDir);
  if (fromEnv) return fromEnv;
  const token = loadToken(projectDir);
  if (!token) return null;
  try {
    const resp = await verifyToken(token);
    if (resp.ok) {
      return typeof resp.profile.walletAddress === "string" &&
        resp.profile.walletAddress.length > 0
        ? resp.profile.walletAddress
        : null;
    }
  } catch {
    /* best-effort */
  }
  return null;
}

// INV-2: `.verse8/project.json` carries no secrets
function ensureProjectMarker(
  writer: ProjectWriter,
  projectDir: string,
  projectId: string | undefined,
): "created" | "already-present" {
  const verse8Dir = path.join(projectDir, ".verse8");
  const markerPath = path.join(verse8Dir, "project.json");
  try {
    if (fs.statSync(markerPath).isFile()) return "already-present";
  } catch {
    // missing — create
  }
  writer.assertInside(markerPath);
  writer.mkdirp(verse8Dir);
  const payload = {
    version: 1,
    projectId: projectId ?? "attached",
    attachedAt: new Date().toISOString(),
  };
  writer.writeFile(markerPath, JSON.stringify(payload, null, 2) + "\n");
  return "created";
}
