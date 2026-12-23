import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { detectAttachment, type AttachmentState } from "../context/attachment.js";
import { LOGIN_HINT } from "../util/hints.js";
import { detectWorkspace } from "../context/workspace.js";
import {
  AGENT8_LOCK_FILE,
  ENV_FILE,
  ensureVerseIdentity,
  isSafeCliValue,
  readVerseIds,
  resolveVerseIdentity,
  type EnsureVerseIdentityResult,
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
  ProjectWriteError,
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
  onlyImportsAgentsDoc,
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
 * An existing AGENTS.md / CLAUDE.md keeps its own text: the marked
 * verse8-mcp section (skills catalog) is appended after a blank line or
 * refreshed, a pre-#74 doc's unmarked catalog is replaced by it, and a
 * missing counterpart is created as a copy (#74).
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
        "When true, overwrite both AGENTS.md and CLAUDE.md with the current verse8-mcp template — edits in either file are lost (a doc attach cannot safely write, e.g. read-only, is left alone and reported). Default false keeps their own text: it appends (after a blank line) or refreshes the verse8-mcp section with the skills catalog between its marker comments, replaces an older verse8-mcp's unmarked skills list with that section (text after it that attach did not write is kept), and creates a missing one as a copy of the other when that one could be updated (a CLAUDE.md that only imports @AGENTS.md is left as is; a missing AGENTS.md then gets the template).",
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
        "When true, give the project a NEW game id under the currently logged-in wallet, in both .agent8.lock and .env: the next publish creates a new game instead of updating the existing one. Default false keeps the existing id ('once set, never auto-overwritten'). To choose between two existing ids use verseId instead.",
      ),
    verseId: z
      .string()
      .refine(isSafeCliValue, { message: 'verseId must be letters, digits, "_", "." or "-", not starting with "-"' })
      .optional()
      .describe(
        "The user's answer after a `verse_identity_mismatch` (.agent8.lock, .env or the last commit name different games): the id of the game this project is, one of those the error lists. Writes it to both files and does nothing else. Ask the user; never choose for them.",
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
        agentsDocWarning?: string;
        projectMarker: "created" | "already-present";
        skills: SkillWriteResult;
        skillPlugins: SkillPluginsReport;
        env: EnsureVerseIdentityResult;
        gitIgnore: EnsureGitIgnoreResult;
        claudeGitIgnore: EnsureGitIgnoreResult;
      };
      state: AttachmentState;
    }
  /** With `verseId`: only the game id was written. */
  | { ok: true; projectDir: string; identity: EnsureVerseIdentityResult; hint: string }
  | { ok: false; error: "invalid_input"; hint: string }
  | { ok: false; error: "not_logged_in"; hint: string }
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

  if (input.verseId !== undefined) return chooseVerse(projectDir, input.verseId, input.overwriteEnv === true);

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

  const walletAddress = input.overwriteEnv ? await loggedInWallet(projectDir) : await resolveWalletAddress(projectDir);
  if (input.overwriteEnv && !walletAddress) {
    return {
      ok: false,
      error: "not_logged_in",
      hint: `overwriteEnv makes a new game under the logged-in account, and that account could not be verified. Nothing was changed. To log in: ${LOGIN_HINT}; then re-run verse8_attach.`,
    };
  }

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

/** The user's choice after a mismatch: `verseId`, one of the ids the project or its last commit has, goes into both files. */
function chooseVerse(projectDir: string, verseId: string, overwriteEnv: boolean): AttachResult {
  if (overwriteEnv) {
    return { ok: false, error: "invalid_input", hint: "Pass either verseId (keep one of the existing games) or overwriteEnv (make a new one), not both." };
  }
  const ids = readVerseIds(projectDir);
  if (verseId !== ids.lock && verseId !== ids.env && !ids.git?.includes(verseId)) {
    return {
      ok: false,
      error: "invalid_input",
      hint: `verseId must be an id the project already has: ${AGENT8_LOCK_FILE} has ${ids.lock ?? "none"}, ${ENV_FILE} has ${ids.env ?? "none"}${ids.git ? `, the last commit has ${ids.git.join(" and ")}` : ""}. Nothing was changed.`,
    };
  }
  try {
    return {
      ok: true,
      projectDir,
      identity: ensureVerseIdentity(projectDir, null, { chosenVerse: verseId, tool: "verse8_attach" }),
      hint: `${AGENT8_LOCK_FILE} and ${ENV_FILE} now both name ${verseId}. The next verse8_checkpoint or verse8_deploy commits ${AGENT8_LOCK_FILE}.`,
    };
  } catch (e) {
    return { ok: false, error: "attach_failed", hint: (e as Error).message };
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
  /** Wallet for a new game id; null degrades to skipped-not-logged-in. */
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
  /**
   * Set when attach left a doc as is, did not create it, or migrated it but
   * kept text the user should review.
   */
  agentsDocWarning?: string;
  projectMarker: "created" | "already-present";
  skills: SkillWriteResult;
  skillPlugins: SkillPluginsReport;
  env: EnsureVerseIdentityResult;
  gitIgnore: EnsureGitIgnoreResult;
  claudeGitIgnore: EnsureGitIgnoreResult;
}

/**
 * `created`: no doc existed; the missing ones are now the verse8 template.
 * `overwritten`: `overwriteAgentsDoc: true` and at least one doc was
 * written (rewritten or created) as the template — a doc left alone keeps
 * its own per-file status (`unreadable`, `unwritable`, `refused-link`, …).
 * `updated`: an existing doc kept its own text and got the verse8-mcp
 * section added, refreshed or migrated, or a missing counterpart was
 * created (#74).
 * `skipped-existing`: nothing was written.
 */
export type AgentsDocStatus = "created" | "skipped-existing" | "overwritten" | "updated";
export type AgentsDocName = "AGENTS.md" | "CLAUDE.md";
/**
 * Per file:
 * - `created` / `overwritten` — the file is now the verse8 template (it
 *   was missing / it existed);
 * - `section-added` / `section-updated` — only the marked section changed;
 * - `section-migrated` — a doc written before #74: its unmarked catalog was
 *   removed and the section added where a fresh template has it (text after the old table that
 *   is not today's plugin instructions is kept, with a warning);
 * - `copied` — the file was missing and is now a copy of the other;
 * - `unchanged` — already current;
 * - `malformed-section` — one marker without the other, more than one of
 *   either, or the end before the start: left as is;
 * - `legacy-catalog` — a skills list outside any section that attach cannot
 *   safely replace (a pre-#74 catalog without the shape attach wrote, or a
 *   section whose marker lines were deleted): left as is;
 * - `unclosed-code-block` — the doc ends inside a fenced code block, so an
 *   appended section would be code: left as is;
 * - `imports-agents` — a CLAUDE.md that only imports `@AGENTS.md`: left
 *   as is, the agent reads the section through AGENTS.md;
 * - `unreadable` — exists but is not a readable regular file: left as is;
 * - `refused-link` — a link that leads out of the project (or into its
 *   `.git` folder), or to a file inside it that is not an `AGENTS.md` /
 *   `CLAUDE.md` (e.g. `.verse8/token`, `.env`, `package.json`): not read,
 *   written or copied, left as is (INV-14);
 * - `dangling-link` — a link to a file that does not exist (other than the
 *   other agents doc): left as is;
 * - `not-utf8` — not valid UTF-8 text (UTF-16, a legacy code page such as
 *   CP949): left as is, since rewriting it would garble its text (a UTF-8
 *   byte-order mark is fine and is kept);
 * - `unwritable` — read-only and out of date: left as is (a read-only doc
 *   that is already current is `unchanged`);
 * - `not-created` — missing, and the other doc could not be used as its
 *   source (any of the left-as-is states above). Only a doc that is
 *   `section-added`, `section-updated`, `section-migrated` or `unchanged`
 *   is copied.
 */
export type AgentsDocFileStatus =
  | "created"
  | "overwritten"
  | "copied"
  | "section-added"
  | "section-updated"
  | "section-migrated"
  | "unchanged"
  | "malformed-section"
  | "legacy-catalog"
  | "unclosed-code-block"
  | "imports-agents"
  | "unreadable"
  | "refused-link"
  | "dangling-link"
  | "unwritable"
  | "not-utf8"
  | "not-created";
export type AgentsDocFiles = Record<AgentsDocName, AgentsDocFileStatus>;

/**
 * What happened to AGENTS.md / CLAUDE.md, for tools that attach as one step
 * of a larger flow (`verse8_new_project_confirm`, `verse8_open_project`).
 */
export interface AgentsDocReport {
  status: AgentsDocStatus;
  files: AgentsDocFiles;
  warning?: string;
}

export function agentsDocReport(installed: ApplyAttachmentArtifactsResult): AgentsDocReport {
  return {
    status: installed.agentsDoc,
    files: installed.agentsDocFiles,
    ...(installed.agentsDocWarning ? { warning: installed.agentsDocWarning } : {}),
  };
}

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
    // Each doc's undo is recorded before that doc is written, so a failed
    // second write still puts the first one back.
    const {
      status: agentsDoc,
      files: agentsDocFiles,
      warning: agentsDocWarning,
    } = writeAgentsDoc(writer, projectDir, opts.overwrite, selection, journal);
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

    // Step 5 — the game id, in .agent8.lock and .env.
    const identityFiles = [AGENT8_LOCK_FILE, ENV_FILE].map((name) => {
      const p = path.join(projectDir, name);
      return { name, p, snapshot: snapshotFile(p, name === AGENT8_LOCK_FILE ? fs.lstatSync : fs.statSync) };
    });
    const env = ensureVerseIdentity(projectDir, opts.walletAddress ?? null, {
      overwrite: opts.overwriteEnv === true,
      tool: "verse8_attach",
    });
    for (const f of identityFiles) {
      if ("written" in env && env.written.includes(f.name)) journal.record(() => restoreFile(writer, f.p, f.snapshot));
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
      ...(agentsDocWarning ? { agentsDocWarning } : {}),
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

/** With `lstatSync`, a link is not followed: it counts as absent and is not read. */
function snapshotFile(p: string, statOf: (p: string) => fs.Stats = fs.statSync): FileSnapshot {
  try {
    const stat = statOf(p);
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

type AgentsDocState =
  | { kind: "missing" }
  | { kind: "unreadable" }
  /** A link that leads out of the project: never read (INV-14). */
  | { kind: "refused-link" }
  /** A link to a missing file that is not the other agents doc. */
  | { kind: "dangling" }
  /** A link to the other agents doc, which does not exist yet. */
  | { kind: "alias" }
  | {
      kind: "file";
      /** The file's bytes, as read: what an undo writes back. */
      bytes: Buffer;
      /** Decoded text; "" when `utf8` is false. */
      text: string;
      /** False when the bytes are not UTF-8 text (see `decodeUtf8`). */
      utf8: boolean;
      mode: number;
      real: string;
      writable: boolean;
    };

function isNotFound(e: unknown): boolean {
  return (e as NodeJS.ErrnoException)?.code === "ENOENT";
}

/** True when anything — a file, a folder, a link (even a broken one) — is at `p`. */
function pathEntryExists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** True when `a` and `b` both open, and open the same file. */
function sameFile(a: string, b: string): boolean {
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}

/**
 * The text of an agents doc, or null when its bytes are not UTF-8 text: an
 * invalid UTF-8 sequence (a CP949 / EUC-KR file), a UTF-16 byte-order mark,
 * or a NUL character (UTF-16 without a mark). Reading those as UTF-8 and
 * writing them back would turn their text into U+FFFD. A UTF-8 byte-order
 * mark is kept in the text, so it is written back unchanged.
 */
function decodeUtf8(bytes: Buffer): string | null {
  if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) {
    return null;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
  return text.includes("\0") ? null : text;
}

/**
 * Read one agents doc. Only a path that does not exist at all counts as
 * missing. A link out of the project is reported, never read, so outside
 * content is neither copied in nor kept for an undo (INV-14). A link to a
 * missing file is reported too, unless it points at the other agents doc
 * (`otherPath`), which attach is about to write.
 */
function readAgentsDoc(writer: ProjectWriter, p: string, otherPath: string): AgentsDocState {
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(p);
  } catch (e) {
    return isNotFound(e) ? { kind: "missing" } : { kind: "unreadable" };
  }
  try {
    writer.assertInside(p);
  } catch (e) {
    if (e instanceof ProjectWriteError) return { kind: "refused-link" };
    throw e;
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(p);
  } catch (e) {
    if (!isNotFound(e)) return { kind: "unreadable" };
    // Where the kernel would land, walked hop by hop as the writer's check
    // does — never by folding the link text, which reads `sub/../x` as `x`
    // even when `sub` is itself a link.
    // Only while the other doc really does not exist (not even as a link):
    // attach is about to create it there. Whether the link then opens it is
    // checked again after the write (`writeAgentsDoc`).
    if (lst.isSymbolicLink() && !pathEntryExists(otherPath)) {
      const readings = resolveCandidates(p);
      const other = resolveLoose(otherPath);
      if (readings.every((r) => r === other)) return { kind: "alias" };
    }
    return { kind: "dangling" };
  }
  try {
    if (!stat.isFile()) return { kind: "unreadable" };
    // The file the path ends at, as the kernel resolves it (the same answer
    // the writer's inside check uses), spelled under the project folder the
    // writer checks against. The name check, the read, the write and the
    // undo all use this one path, so they cannot see different files.
    const real = lst.isSymbolicLink()
      ? path.join(writer.root, path.relative(fs.realpathSync.native(writer.root), fs.realpathSync.native(p)))
      : p;
    // A link is followed only to an agents doc. One to any other file in
    // the project (`.verse8/token`, `.env`, `package.json`, …) is neither
    // read — it would be copied into the other doc and committed — nor
    // written, which would put markdown into that file.
    if (real !== p && !AGENTS_DOC_NAMES.includes(path.basename(real) as AgentsDocName)) {
      return { kind: "refused-link" };
    }
    const bytes = fs.readFileSync(real);
    const text = decodeUtf8(bytes);
    let writable = true;
    try {
      fs.accessSync(real, fs.constants.W_OK);
    } catch {
      writable = false;
    }
    return {
      kind: "file",
      bytes,
      text: text ?? "",
      utf8: text !== null,
      mode: stat.mode & 0o777,
      real,
      writable,
    };
  } catch {
    return { kind: "unreadable" };
  }
}

const BLOCK_STATUS: Record<ManagedBlockAction, AgentsDocFileStatus> = {
  added: "section-added",
  updated: "section-updated",
  unchanged: "unchanged",
  migrated: "section-migrated",
  "migrated-kept-text": "section-migrated",
  malformed: "malformed-section",
  "legacy-unrecognized": "legacy-catalog",
  "unclosed-fence": "unclosed-code-block",
};

/** Actions after which the doc can be the source of a missing counterpart. */
const COPY_SOURCE: AgentsDocFileStatus[] = ["section-added", "section-updated", "section-migrated", "unchanged"];

const WARNING_TEXT: Partial<Record<AgentsDocFileStatus, string>> = {
  "malformed-section":
    "its verse8-mcp section markers are broken, so the skills list was not refreshed — keep exactly one `<!-- verse8-mcp:start` line and one `<!-- verse8-mcp:end -->` line after it, or delete the whole section (both marker lines and everything between them), then re-run verse8_attach",
  "legacy-catalog":
    "it has a verse8 skills list (`## Available Verse8 skills`) outside any verse8-mcp section that attach could not safely replace, so it was left as is — put the section's two marker lines back around it, or delete it together with the verse8 rules and plugin rules that came with it (in an older verse8 template: from `## Available Verse8 skills` up to, not including, `## If you are not sure this project is attached`), then re-run verse8_attach",
  "unclosed-code-block":
    "it ends inside a code block (a ``` or ~~~ fence that is never closed), so the skills list was not added — close the code block and re-run verse8_attach",
  "refused-link":
    "it is a link that leads outside the project, into its .git folder, or to a file that is not an AGENTS.md / CLAUDE.md, so it was not read or changed",
  "dangling-link": "it is a link to a file that does not exist, so it was left as is",
  unreadable: "it exists but is not a readable file, so it was left as is",
  unwritable: "it is read-only, so attach did not change it — make it writable and re-run verse8_attach",
  "not-utf8":
    "it is not UTF-8 text (for example UTF-16 or a legacy code page such as CP949), so it was left as is and its skills list was not refreshed — save it as UTF-8 and re-run verse8_attach",
  "not-created": "it is missing and was not created, because the other doc could not be used as its source",
};

function writeAgentsDoc(
  writer: ProjectWriter,
  projectDir: string,
  overwrite: boolean,
  selection: ProjectSkillSelection,
  journal: RollbackJournal,
): { status: AgentsDocStatus; files: AgentsDocFiles; warning?: string } {
  // Dual-write: AGENTS.md (OMC/OpenAI) + CLAUDE.md (Claude Code native).
  const paths: Record<AgentsDocName, string> = {
    "AGENTS.md": path.join(projectDir, "AGENTS.md"),
    "CLAUDE.md": path.join(projectDir, "CLAUDE.md"),
  };
  const state: Record<AgentsDocName, AgentsDocState> = {
    "AGENTS.md": readAgentsDoc(writer, paths["AGENTS.md"], paths["CLAUDE.md"]),
    "CLAUDE.md": readAgentsDoc(writer, paths["CLAUDE.md"], paths["AGENTS.md"]),
  };
  // A broken link is not a doc to keep or refresh, but it is not a missing
  // file either: it is left alone (or, pointing at the other doc, follows it).
  const existsAny = AGENTS_DOC_NAMES.some((n) =>
    ["file", "unreadable", "refused-link"].includes(state[n].kind),
  );
  const leftAlone: Partial<Record<AgentsDocState["kind"], AgentsDocFileStatus>> = {
    unreadable: "unreadable",
    "refused-link": "refused-link",
    dangling: "dangling-link",
  };
  // Active plugins' instructions follow the catalog, as the container
  // appends them after its base instructions.
  const parts = {
    catalog: renderSkillsCatalog(selection.active),
    instructions: renderPluginInstructions(selection.plugins),
  };
  const template = () => renderTemplateDoc(AGENTS_MD_TEMPLATE, parts);

  /** Content to write, per doc; absent = leave the file as it is. */
  const next: Partial<Record<AgentsDocName, string>> = {};
  const files = {} as AgentsDocFiles;
  const settle = (name: AgentsDocName, s: AgentsDocState, content: string, ok: AgentsDocFileStatus) => {
    if (s.kind === "file" && content === s.text) files[name] = "unchanged";
    else if (s.kind === "file" && !s.writable) files[name] = "unwritable";
    else {
      next[name] = content;
      files[name] = ok;
    }
  };

  const otherOf = (name: AgentsDocName): AgentsDocName => (name === "AGENTS.md" ? "CLAUDE.md" : "AGENTS.md");
  /** Docs migrated from before #74 whose text after the old table was kept. */
  const keptText: AgentsDocName[] = [];

  if (!existsAny || overwrite) {
    for (const name of AGENTS_DOC_NAMES) {
      const s = state[name];
      const alone = leftAlone[s.kind];
      if (alone) files[name] = alone;
      else if (s.kind !== "alias") settle(name, s, template(), s.kind === "missing" ? "created" : "overwritten");
    }
  } else {
    // #74: an existing doc (a web template's AGENTS.md, or the user's own)
    // keeps its own text; the marked verse8-mcp section is appended (after a
    // blank line) or refreshed, and a pre-#74 doc's unmarked catalog is
    // replaced by it. A missing counterpart becomes a copy, as both are written
    // together everywhere else — Claude Code reads only CLAUDE.md.
    for (const name of AGENTS_DOC_NAMES) {
      const s = state[name];
      const alone = leftAlone[s.kind];
      if (alone) {
        files[name] = alone;
      } else if (s.kind !== "file") {
        continue; // missing / alias: handled below
      } else if (!s.utf8) {
        files[name] = "not-utf8";
      } else if (name === "CLAUDE.md" && onlyImportsAgentsDoc(s.text)) {
        files[name] = "imports-agents";
      } else {
        const r = upsertManagedBlock(s.text, parts);
        if (r.content === s.text && r.action !== "unchanged") files[name] = BLOCK_STATUS[r.action];
        else settle(name, s, r.content, BLOCK_STATUS[r.action]);
        // Only when the migration was written (not a read-only doc).
        if (r.action === "migrated-kept-text" && files[name] === "section-migrated") keptText.push(name);
      }
    }
    for (const name of AGENTS_DOC_NAMES) {
      if (state[name].kind !== "missing") continue;
      const other = otherOf(name);
      const os = state[other];
      if (os.kind === "file" && COPY_SOURCE.includes(files[other])) {
        next[name] = next[other] ?? os.text;
        files[name] = "copied";
      } else if (files[other] === "imports-agents") {
        // CLAUDE.md imports an AGENTS.md that is not there yet.
        next[name] = template();
        files[name] = "created";
      } else {
        files[name] = "not-created";
      }
    }
  }
  // A link to the other doc gets whatever that doc got.
  for (const name of AGENTS_DOC_NAMES) {
    if (state[name].kind === "alias") files[name] = files[otherOf(name)] ?? "not-created";
  }

  // CLAUDE.md may be a link to AGENTS.md: write that file once.
  const writtenReals = new Set<string>();
  let wrote = false;
  for (const name of AGENTS_DOC_NAMES) {
    const content = next[name];
    if (content === undefined) continue;
    const s = state[name];
    const p = paths[name];
    if (s.kind === "file") {
      if (writtenReals.has(s.real)) continue;
      writtenReals.add(s.real);
      journal.record(() => writer.writeFileAtomic(s.real, s.bytes, s.mode));
      // Temp file + rename on the link's target: a failed write leaves the
      // user's text whole, and a link stays a link.
      writer.writeFileAtomic(s.real, content, s.mode);
    } else {
      journal.record(() => writer.removeFile(p));
      writer.writeFile(p, content);
    }
    wrote = true;
  }
  // A link counted as following the other doc must now open that very file;
  // otherwise (a missing folder on the way, say) it is still a broken link.
  for (const name of AGENTS_DOC_NAMES) {
    if (state[name].kind === "alias" && !sameFile(paths[name], paths[otherOf(name)])) {
      files[name] = "dangling-link";
    }
  }

  const problems = AGENTS_DOC_NAMES.filter((n) => WARNING_TEXT[files[n]]).map(
    (n) => `${n}: ${WARNING_TEXT[files[n]]}.`,
  );
  for (const n of keptText) {
    problems.push(
      `${n}: its skills list from an older verse8-mcp was removed and the section added in its new place, but the text after that list did not match today's plugin instructions and was kept where it was — review it (it may repeat older plugin instructions).`,
    );
  }
  const status: AgentsDocStatus = !wrote
    ? "skipped-existing"
    : !existsAny
      ? "created"
      : overwrite
        ? "overwritten"
        : "updated";
  return { status, files, ...(problems.length > 0 ? { warning: problems.join(" ") } : {}) };
}

// Back-compat re-exports — skillWriter.test.mjs imports these names from
// attach.ts. Source of truth lives in src/prompts/agentsMdTemplate.ts (M1b-1).
export const AGENTS_MD_TEMPLATE_SOURCE = AGENTS_MD_TEMPLATE;
export { AGENTS_MD_TEMPLATE_HAS_CATALOG_MARKER };

/** Resolve wallet: the project's account (immutable once set) > the login's > null. */
async function resolveWalletAddress(projectDir: string): Promise<string | null> {
  const id = resolveVerseIdentity(projectDir);
  return (id.ok ? id.account : null) ?? loggedInWallet(projectDir);
}

async function loggedInWallet(projectDir: string): Promise<string | null> {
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
