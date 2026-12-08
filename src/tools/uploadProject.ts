import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { getAgent8BackendBaseUrl, tolerantJsonParse } from "../api/agent8Backend.js";
import { rejectedTokenHint, resolveToken, type TokenWhere } from "../context/token.js";
import { atomicWriteFileSync } from "../util/atomicWrite.js";
import { LOGIN_HINT } from "../util/hints.js";
import { redactHead, safeErrorHint } from "../util/redact.js";
import { isSafeAbsPath } from "../util/safePath.js";
import {
  checkPlan,
  isApproved,
  opFail,
  planGate,
  planIdField,
  type ConfirmHost,
  type OpFail,
  type Plan,
} from "./creatorOps.js";
import { buildWebEditorLink } from "./preview.js";

/**
 * `verse8_upload_project` — upload a local game folder as a NEW Verse8
 * project, the way the web editor's project import does (agent8 backend
 * `POST /api/upload-project-stream`: a newline-delimited body, a header line
 * `{title, projectRepo}` and then one `{path, content, encoding}` line per
 * file). The project is created with the files as its first commit on
 * `develop`; verse8_open_project then clones it onto this machine.
 *
 * The agent picks the folder, so what goes out is decided here, not by it:
 *
 *  - secret files, dependencies, build output and repository history are
 *    always left out (UPLOAD_EXCLUDED_DIRS / excludedFile), and the preview
 *    lists what was left out and why;
 *  - links are never followed (a symbolic link or a Windows junction is left
 *    out and listed), and a file is read only when the opened file is still
 *    the regular file that was examined;
 *  - it runs only with the planId of its own preview, after the user chose
 *    Run in the host's own prompt (RUN_RULES `verse8_upload_project.upload`);
 *  - one plan creates at most one project (the upload record, below).
 *
 * The local folder is never written to.
 */

// ── input ──

export const uploadProjectInputSchema = z
  .object({
    sourceDir: z
      .string()
      .min(1)
      .refine(isSafeAbsPath, {
        message: "sourceDir must not contain `..`, NUL byte, or redundant separators (rejected at MCP dispatch boundary)",
      })
      .describe("The local game folder to upload (absolute, or relative to the MCP server's cwd). Its contents become the project's files; the folder itself is not changed."),
    title: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .describe("The new project's title, as the user wants it. The repository name is made from it, as the web import does."),
    planId: planIdField,
  })
  .strict();

export type UploadProjectInput = z.infer<typeof uploadProjectInputSchema>;

// ── limits ──

/**
 * The request the web editor refuses to send (agent8 frontend
 * MAX_PROJECT_UPLOAD_BODY_MB, 95): the edge in front of the backend caps the
 * request body, and an upload over it reaches nothing that could answer.
 * Counted on the bytes that go out, JSON escaping and base64 included.
 */
export const MAX_UPLOAD_REQUEST_BYTES = 95 * 1024 * 1024;
/** Past this many files the folder is not a game folder (a home folder, a drive): the scan stops. */
export const MAX_UPLOAD_FILES = 20_000;
/** The web import waits 5 minutes for the answer. */
const UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const UPLOAD_ROUTE = "/api/upload-project-stream";
const MAX_LISTED = 200;
const MAX_LISTED_EXCLUDED = 100;

// ── what is always left out ──

export type ExcludeReason =
  | "secret"
  | "dependencies"
  | "build_output"
  | "repository_history"
  | "cache"
  | "system_file"
  | "link"
  | "not_regular_file"
  | "unreadable";

const REASON_TEXT: Record<ExcludeReason, string> = {
  secret: "may hold secret values (keys, tokens, passwords)",
  dependencies: "installed dependencies (reinstalled from the package files)",
  build_output: "build output (made again by the build)",
  repository_history: "version-control history (the new project starts its own)",
  cache: "tool cache",
  system_file: "operating-system file",
  link: "a link (symbolic link or junction): links are not followed",
  not_regular_file: "not a regular file",
  unreadable: "could not be read",
};

/** Folder names (any depth, any letter case) that are left out whole. */
export const UPLOAD_EXCLUDED_DIRS: Readonly<Record<string, ExcludeReason>> = {
  ".git": "repository_history",
  ".hg": "repository_history",
  ".svn": "repository_history",
  node_modules: "dependencies",
  bower_components: "dependencies",
  jspm_packages: "dependencies",
  ".pnpm-store": "dependencies",
  ".yarn": "dependencies",
  ".venv": "dependencies",
  venv: "dependencies",
  dist: "build_output",
  build: "build_output",
  ".next": "build_output",
  ".nuxt": "build_output",
  ".output": "build_output",
  ".svelte-kit": "build_output",
  ".vercel": "build_output",
  ".netlify": "build_output",
  coverage: "build_output",
  ".cache": "cache",
  ".vite": "cache",
  ".turbo": "cache",
  ".parcel-cache": "cache",
  __pycache__: "cache",
  // `.verse8/token` holds a Verse8 login token.
  ".verse8": "secret",
  ".ssh": "secret",
  ".aws": "secret",
  ".gnupg": "secret",
};

const SECRET_FILE_NAMES = new Set([
  ".npmrc",
  ".yarnrc.yml",
  ".netrc",
  "_netrc",
  ".git-credentials",
  ".pypirc",
  ".pgpass",
  ".htpasswd",
  "credentials.json",
]);
const SECRET_FILE_EXTS = new Set([".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"]);
const SYSTEM_FILE_NAMES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

/** Why a file of this name is always left out, or null when it is uploaded. Names compare in lower case. */
export function excludedFile(name: string): ExcludeReason | null {
  const n = name.toLowerCase();
  if (n === ".env" || n.startsWith(".env.")) return "secret";
  if (SECRET_FILE_NAMES.has(n)) return "secret";
  if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(n)) return "secret";
  if (SECRET_FILE_EXTS.has(path.extname(n))) return "secret";
  if (SYSTEM_FILE_NAMES.has(n)) return "system_file";
  if (n === ".eslintcache") return "cache";
  return null;
}

function excludedDir(name: string): ExcludeReason | null {
  const n = name.toLowerCase();
  return Object.prototype.hasOwnProperty.call(UPLOAD_EXCLUDED_DIRS, n) ? UPLOAD_EXCLUDED_DIRS[n] : null;
}

// ── scanning the folder ──

interface Candidate {
  rel: string;
  abs: string;
  size: number;
  dev: number;
  ino: number;
}

export interface Excluded {
  path: string;
  reason: ExcludeReason;
}

interface UploadLine {
  path: string;
  content: string;
  encoding: "text" | "base64";
}

interface Scanned {
  sourceDir: string;
  lines: UploadLine[];
  /** path, encoding, size, sha256 of each uploaded file, in upload order. */
  manifest: Array<[string, string, number, string]>;
  rawBytes: number;
  excluded: Excluded[];
}

type ScanFail = OpFail;

const posixRel = (rel: string): string => rel.split(path.sep).join("/");

/**
 * Every file under `root` that would be uploaded, and everything left out.
 * Nothing is read yet. Links are lstat'ed, never followed, and the walk
 * stops at MAX_UPLOAD_FILES.
 */
function walk(root: string): { files: Candidate[]; excluded: Excluded[] } | ScanFail {
  const files: Candidate[] = [];
  const excluded: Excluded[] = [];
  const stack: string[] = [""];
  while (stack.length > 0) {
    const relDir = stack.pop() as string;
    let names: string[];
    try {
      names = fs.readdirSync(path.join(root, relDir)).sort();
    } catch {
      if (relDir === "") return opFail("invalid_input", `Nothing was uploaded: ${root} could not be read.`);
      excluded.push({ path: `${posixRel(relDir)}/`, reason: "unreadable" });
      continue;
    }
    for (const name of names) {
      const rel = relDir === "" ? name : path.join(relDir, name);
      const abs = path.join(root, rel);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(abs);
      } catch {
        excluded.push({ path: posixRel(rel), reason: "unreadable" });
        continue;
      }
      // INV-18: Uploading a local folder sends only what the preview listed.
      // lstat reports Windows junctions as symbolic links too.
      if (st.isSymbolicLink()) {
        excluded.push({ path: posixRel(rel), reason: "link" });
        continue;
      }
      if (st.isDirectory()) {
        const why = excludedDir(name);
        if (why) excluded.push({ path: `${posixRel(rel)}/`, reason: why });
        else stack.push(rel);
        continue;
      }
      // `.git` as a file (a worktree or submodule pointer) is history too.
      const why = name.toLowerCase() === ".git" ? "repository_history" : excludedFile(name);
      if (why) {
        excluded.push({ path: posixRel(rel), reason: why });
        continue;
      }
      if (!st.isFile()) {
        excluded.push({ path: posixRel(rel), reason: "not_regular_file" });
        continue;
      }
      files.push({ rel: posixRel(rel), abs, size: st.size, dev: st.dev, ino: st.ino });
      if (files.length > MAX_UPLOAD_FILES) {
        return opFail(
          "upload_too_large",
          `Nothing was uploaded: ${root} holds more than ${MAX_UPLOAD_FILES} files (after leaving out dependencies, build output and history), so it is not one game folder. Pass the game's own folder.`,
        );
      }
    }
  }
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  excluded.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, excluded };
}

/**
 * The bytes of `c`, read only if the file opened is still the regular file
 * that was examined (not a link swapped in since: O_NOFOLLOW where the
 * platform has it, and the same device, inode and type after opening).
 */
function readExamined(c: Candidate): Buffer | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(c.abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.dev !== c.dev || st.ino !== c.ino) return null;
    return fs.readFileSync(fd);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* nothing to do */
      }
    }
  }
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Text when the bytes are UTF-8 without NUL (sent as they are), otherwise base64 — as the web import sends binaries. */
function toLine(rel: string, bytes: Buffer): UploadLine {
  if (!bytes.includes(0)) {
    try {
      return { path: rel, content: utf8.decode(bytes), encoding: "text" };
    } catch {
      /* not UTF-8 */
    }
  }
  return { path: rel, content: bytes.toString("base64"), encoding: "base64" };
}

const sha256 = (b: string | Buffer): string => createHash("sha256").update(b).digest("hex");
const mb = (n: number): string => `${(n / 1024 / 1024).toFixed(1)} MB`;

function scan(sourceDir: string): Scanned | ScanFail {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(sourceDir);
  } catch {
    return opFail("invalid_input", `Nothing was uploaded: ${sourceDir} does not exist or could not be examined.`);
  }
  if (st.isSymbolicLink()) {
    return opFail("invalid_input", `Nothing was uploaded: ${sourceDir} is a link (symbolic link or junction), and links are not followed. Pass the folder it points to.`);
  }
  if (!st.isDirectory()) return opFail("invalid_input", `Nothing was uploaded: ${sourceDir} is not a folder.`);

  const walked = walk(sourceDir);
  if ("ok" in walked) return walked;
  const { files, excluded } = walked;

  // Raw sizes first: the request is never smaller than the content it
  // carries, so a folder over the limit here is refused without reading it.
  const raw = files.reduce((n, f) => n + f.size, 0);
  if (raw >= MAX_UPLOAD_REQUEST_BYTES) return tooLarge(sourceDir, raw, files, excluded);

  const lines: UploadLine[] = [];
  const manifest: Scanned["manifest"] = [];
  let rawBytes = 0;
  for (const f of files) {
    const bytes = readExamined(f);
    if (bytes === null) {
      excluded.push({ path: f.rel, reason: "unreadable" });
      continue;
    }
    const line = toLine(f.rel, bytes);
    lines.push(line);
    manifest.push([f.rel, line.encoding, bytes.length, sha256(bytes)]);
    rawBytes += bytes.length;
  }
  excluded.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { sourceDir, lines, manifest, rawBytes, excluded };
}

function tooLarge(sourceDir: string, bytes: number, files: Array<{ rel: string; size: number }>, excluded: Excluded[], request = false): OpFail {
  const largest = [...files].sort((a, b) => b.size - a.size).slice(0, 10).map((f) => ({ path: f.rel, bytes: f.size }));
  return opFail(
    "upload_too_large",
    `Nothing was uploaded: the ${request ? "request" : "files"} from ${sourceDir} come to ${mb(bytes)}, and an import must stay under ${mb(MAX_UPLOAD_REQUEST_BYTES)} (the web import's limit). Show the largest files to the user; they can move large assets out of the folder, or upload them later with verse8_upload_asset.`,
    { bytes, limitBytes: MAX_UPLOAD_REQUEST_BYTES, largest, excludedCount: excluded.length },
  );
}

/** The repository name the web import makes from a title (agent8 Chat.ready projectRepoFor), cut to 60 characters. */
export function projectRepoFor(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "project";
  return slug.slice(0, 60).replace(/-$/, "") || "project";
}

/** The request body: a header line, then one line per file. */
function requestBody(title: string, projectRepo: string, lines: UploadLine[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`${JSON.stringify({ title, projectRepo })}\n`, "utf8")];
  for (const l of lines) parts.push(Buffer.from(`${JSON.stringify(l)}\n`, "utf8"));
  return Buffer.concat(parts);
}

// ── the upload record: one plan, at most one project ──
//
// A run sends a request that creates a project on the server, so running
// the same plan twice would make two. Before the request goes out, the run
// is written to ${XDG_CONFIG_HOME:-~/.config}/verse8/uploads.json as
// `sending`; the answer turns it into `created` (with the project) or
// removes it (the server refused before creating anything). Any other end —
// a dropped connection, a timeout, a 5xx, a server restart mid-request —
// leaves the outcome unknown: a project may exist. So:
//
//   created   the same planId again returns that project; nothing is sent.
//             A fresh preview of the same folder and title says so.
//   sending   in this process: upload_in_flight. Otherwise (the server
//             stopped mid-request) it counts as unknown.
//   unknown   the same planId is refused (upload_outcome_unknown). A fresh
//             preview says so and returns a NEW planId (`attempt` is part of
//             the plan), so a second upload is a decision the user makes
//             after checking the web, never a retry of the same call.
//
// The record is keyed by the account (a hash of the login token, never the
// token) and the plan without its attempt number.

export const UPLOAD_RECORD_FILE = "uploads.json";
const MAX_RECORDS = 50;

type AttemptStatus = "sending" | "created" | "unknown";
interface Attempt {
  planId: string;
  status: AttemptStatus;
  at: string;
  project?: { id: number | string; path: string; name?: string };
  commitId?: string;
  detail?: string;
}
type RecordFile = Record<string, { attempts: Attempt[] }>;

export function uploadRecordPath(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && xdg.length > 0 ? xdg : path.join(os.homedir(), ".config");
  return path.join(base, "verse8", UPLOAD_RECORD_FILE);
}

function readRecords(): RecordFile {
  try {
    const parsed = JSON.parse(fs.readFileSync(uploadRecordPath(), "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as RecordFile) : {};
  } catch {
    return {};
  }
}

function writeRecords(all: RecordFile): void {
  const keys = Object.keys(all);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_RECORDS))) delete all[k];
  const file = uploadRecordPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(file, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
}

function updateAttempt(key: string, planId: string, change: Partial<Attempt> | null): void {
  const all = readRecords();
  const entry = all[key] ?? { attempts: [] };
  const i = entry.attempts.findIndex((a) => a.planId === planId);
  if (change === null) {
    if (i >= 0) entry.attempts.splice(i, 1);
  } else if (i >= 0) {
    entry.attempts[i] = { ...entry.attempts[i], ...change };
  } else {
    entry.attempts.push({ planId, status: "sending", at: new Date().toISOString(), ...change });
  }
  delete all[key];
  if (entry.attempts.length > 0) all[key] = entry;
  writeRecords(all);
}

/** Keys of uploads this process is sending now. */
const inFlight = new Set<string>();

/** Test-only helper to reset process-local state between cases. */
export function _resetUploadProjectStateForTests(): void {
  inFlight.clear();
}

/** A `sending` attempt that this process is not sending any more is unknown. */
function statusOf(key: string, a: Attempt): AttemptStatus {
  return a.status === "sending" && !inFlight.has(key) ? "unknown" : a.status;
}

// ── the plan ──

function planOf(s: Scanned, title: string, projectRepo: string, account: string, attempt: number): Plan {
  return {
    op: "verse8_upload_project.upload",
    target: { sourceDir: s.sourceDir, backend: getAgent8BackendBaseUrl(), account, attempt },
    body: { title, projectRepo, files: s.manifest },
    // Only what is sent. What is left out is shown in the preview but not
    // bound: a new `.env` or cache file does not change the request.
    state: {
      fileCount: s.lines.length,
      rawBytes: s.rawBytes,
    },
  };
}

/** The key of the upload record: the plan without its attempt number. */
function recordKey(s: Scanned, title: string, projectRepo: string, account: string): string {
  const p = planOf(s, title, projectRepo, account, 0);
  return sha256(JSON.stringify([p.target, p.body]));
}

// ── result shapes ──

export type UploadProjectResult = { ok: true; [k: string]: unknown } | OpFail;

const OPEN_NEXT = "verse8_open_project";

/** Where to clone the new project: next to the source folder unless a folder of that name is there. */
function nextStep(sourceDir: string, projectPath: string): Record<string, unknown> {
  const slug = projectPath.split("/").pop() ?? projectPath;
  const parent = path.dirname(sourceDir);
  const free = !fs.existsSync(path.join(parent, slug));
  return {
    tool: OPEN_NEXT,
    args: free ? { project: projectPath, targetDir: parent } : { project: projectPath },
    hint: free
      ? `To keep working on it here, call ${OPEN_NEXT} with these args: it clones the new project into ${path.join(parent, slug)} and attaches it. The uploaded folder (${sourceDir}) is not changed and is not a Verse8 project folder; tell the user to work in the clone from now on.`
      : `To keep working on it here, call ${OPEN_NEXT} with project ${projectPath} and a targetDir (parent folder) where no folder named ${slug} exists yet — ${path.join(parent, slug)} is already taken. The uploaded folder (${sourceDir}) is not changed and is not a Verse8 project folder.`,
  };
}

function created(sourceDir: string, a: Attempt, already: boolean): UploadProjectResult {
  const project = a.project as NonNullable<Attempt["project"]>;
  return {
    ok: true,
    ...(already ? { alreadyUploaded: true, uploadedAt: a.at } : {}),
    projectPath: project.path,
    projectId: project.id,
    ...(a.commitId ? { commitId: a.commitId } : {}),
    webEditor: { url: buildWebEditorLink(project.path).url },
    next: nextStep(sourceDir, project.path),
    ...(already
      ? { hint: `This plan was already run at ${a.at}: it created ${project.path}. Nothing was sent again. To upload the folder as another project, preview again with a different title.` }
      : {}),
  };
}

function preview(s: Scanned, title: string, projectRepo: string, requestBytes: number) {
  const largest = s.lines
    .map((l, i) => ({ path: l.path, bytes: s.manifest[i][2] }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 10);
  const byReason: Partial<Record<ExcludeReason, number>> = {};
  for (const e of s.excluded) byReason[e.reason] = (byReason[e.reason] ?? 0) + 1;
  return {
    action: "upload",
    sourceDir: s.sourceDir,
    title,
    projectRepo,
    files: {
      count: s.lines.length,
      bytes: s.rawBytes,
      requestBytes,
      limitBytes: MAX_UPLOAD_REQUEST_BYTES,
      summary: `${s.lines.length} files, ${mb(s.rawBytes)} (request ${mb(requestBytes)} of the ${mb(MAX_UPLOAD_REQUEST_BYTES)} limit)`,
      largest,
      list: s.lines.slice(0, MAX_LISTED).map((l) => l.path),
      ...(s.lines.length > MAX_LISTED ? { notListed: s.lines.length - MAX_LISTED } : {}),
    },
    excluded: {
      count: s.excluded.length,
      byReason,
      reasons: Object.fromEntries(Object.keys(byReason).map((r) => [r, REASON_TEXT[r as ExcludeReason]])),
      list: s.excluded.slice(0, MAX_LISTED_EXCLUDED),
      ...(s.excluded.length > MAX_LISTED_EXCLUDED ? { notListed: s.excluded.length - MAX_LISTED_EXCLUDED } : {}),
      note: "Always left out, whatever the arguments: secret files, dependencies, build output, repository history, caches and links.",
    },
    creates: "A NEW Verse8 project owned by the logged-in account, with these files as its first commit. The local folder is not changed.",
  };
}

// ── run ──

function readTokenFailure(status: number, body: string, where: TokenWhere): OpFail {
  let message = redactHead(body, 300);
  const j = tolerantJsonParse<{ error?: unknown; details?: unknown }>(body);
  if (j && typeof j === "object") {
    const parts = [j.error, j.details].filter((x) => typeof x === "string" && x.length > 0);
    if (parts.length > 0) message = redactHead(parts.join(": "), 300);
  }
  if (status === 401) {
    return opFail("unauthorized", `Nothing was uploaded: the Verse8 login was rejected (HTTP 401). ${rejectedTokenHint(where)}`, { status });
  }
  if (/insufficient credit/i.test(message)) {
    return opFail("insufficient_credits", `Nothing was uploaded: the backend refused for lack of credit (HTTP ${status}: ${message}). Show this to the user; importing a project needs credit, as on the web.`, { status });
  }
  if (status === 403) return opFail("forbidden", `Nothing was uploaded: HTTP 403 ${message}. Show this message to the user.`, { status });
  if (status === 413) return opFail("upload_too_large", `Nothing was uploaded: the server refused the request as too large (HTTP 413 ${message}). Make the folder smaller and preview again.`, { status });
  return opFail("bad_request", `Nothing was uploaded: HTTP ${status} ${message}.`, { status });
}

/**
 * Answers that come before the project is created (agent8 backend
 * withV8AuthUser, the header checks, the edge's body cap): nothing exists,
 * so the attempt is forgotten and the same planId can run again. Every
 * other failure may leave a project behind.
 */
const REFUSED_BEFORE_CREATE = new Set([400, 401, 402, 403, 413]);

async function send(
  s: Scanned,
  title: string,
  projectRepo: string,
  key: string,
  id: string,
  token: string,
  where: TokenWhere,
): Promise<UploadProjectResult> {
  try {
    updateAttempt(key, id, { status: "sending", at: new Date().toISOString() });
  } catch (e) {
    return opFail("upload_failed", `Nothing was uploaded: the upload could not be recorded first (${uploadRecordPath()}: ${safeErrorHint(e)}), and without the record a repeated call could create a second project. Fix the folder's permissions and run it again.`);
  }
  inFlight.add(key);
  const forget = (f: OpFail): OpFail => {
    try {
      updateAttempt(key, id, null);
    } catch {
      /* left as `sending`: it reads as unknown later, which only asks the user to check */
    }
    return f;
  };
  const unknown = (detail: string): OpFail => {
    try {
      updateAttempt(key, id, { status: "unknown", detail });
    } catch {
      /* the `sending` record stays; once this process stops sending it counts as unknown */
    }
    return opFail(
      "upload_outcome_unknown",
      `The upload was sent but its outcome is unknown (${detail}): the project may have been created. Ask the user to check their projects on the Verse8 web before anything else. Do not call again with this planId (it is refused); a new preview says what happened and asks again.`,
    );
  };
  try {
    let res: Response;
    try {
      res = await fetch(`${getAgent8BackendBaseUrl()}${UPLOAD_ROUTE}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-ndjson", Authorization: `Bearer ${token}` },
        // A Buffer is a Uint8Array, which fetch takes as it is (no copy).
        body: requestBody(title, projectRepo, s.lines) as unknown as Uint8Array<ArrayBuffer>,
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      });
    } catch (e) {
      return unknown(safeErrorHint(e));
    }
    let raw: string;
    try {
      raw = await res.text();
    } catch (e) {
      return res.ok || !REFUSED_BEFORE_CREATE.has(res.status) ? unknown(`HTTP ${res.status}, the answer could not be read: ${safeErrorHint(e)}`) : forget(readTokenFailure(res.status, "", where));
    }
    if (res.ok) {
      const data = tolerantJsonParse<{ project?: { id?: unknown; path?: unknown; name?: unknown }; commit?: { id?: unknown } }>(raw);
      const p = data?.project;
      if (!p || typeof p.path !== "string" || p.path.length === 0 || (typeof p.id !== "number" && typeof p.id !== "string")) {
        return unknown(`HTTP ${res.status} without a project in the answer: ${redactHead(raw, 200)}`);
      }
      const done: Attempt = {
        planId: id,
        status: "created",
        at: new Date().toISOString(),
        project: { id: p.id, path: p.path, ...(typeof p.name === "string" ? { name: p.name } : {}) },
        ...(data?.commit?.id !== undefined ? { commitId: String(data.commit.id) } : {}),
      };
      try {
        updateAttempt(key, id, done);
      } catch {
        /* the project exists either way; a later call finds the `sending` record and says the outcome is unknown */
      }
      return { ...created(s.sourceDir, done, false), title, files: { count: s.lines.length, bytes: s.rawBytes } };
    }
    if (REFUSED_BEFORE_CREATE.has(res.status) && !refusedAfterCreate(raw)) return forget(readTokenFailure(res.status, raw, where));
    return unknown(`HTTP ${res.status}: ${redactHead(raw, 200)}`);
  } finally {
    inFlight.delete(key);
  }
}

/**
 * The two refusals the backend gives while writing the commit, after it
 * created the project (agent8 upload.ts: UploadTooLargeError → 413
 * "Upload is too large", MalformedUploadLineError → 400 "Upload is
 * malformed"): an empty project may be left behind.
 */
function refusedAfterCreate(raw: string): boolean {
  const j = tolerantJsonParse<{ error?: unknown }>(raw);
  return typeof j?.error === "string" && /^Upload is (too large|malformed)$/.test(j.error);
}

function scanned(input: UploadProjectInput, cwd: string): { s: Scanned; projectRepo: string } | OpFail {
  const sourceDir = path.resolve(cwd, input.sourceDir.startsWith("~") ? path.join(os.homedir(), input.sourceDir.slice(1)) : input.sourceDir);
  const s = scan(sourceDir);
  if ("ok" in s) return s;
  if (s.lines.length === 0) {
    return opFail("nothing_to_upload", `Nothing was uploaded: no file of ${sourceDir} would be uploaded (${s.excluded.length} left out — see excluded).`, {
      excluded: s.excluded.slice(0, MAX_LISTED_EXCLUDED),
    });
  }
  return { s, projectRepo: projectRepoFor(input.title) };
}

export async function runUploadProject(input: UploadProjectInput, cwd: string = process.cwd(), host?: ConfirmHost): Promise<UploadProjectResult> {
  const auth = resolveToken(cwd);
  if (!auth.token) return opFail("not_logged_in", LOGIN_HINT);
  const token = auth.token;
  const account = sha256(`verse8-account\n${token}`).slice(0, 16);

  const first = scanned(input, cwd);
  if ("ok" in first) return first;
  const { s, projectRepo } = first;
  const title = input.title;
  const key = recordKey(s, title, projectRepo, account);

  const attempts = readRecords()[key]?.attempts ?? [];
  const done = attempts.find((a) => a.status === "created" && a.project);
  // INV-18: one plan creates at most one project.
  if (input.planId !== undefined) {
    const mine = attempts.find((a) => a.planId === input.planId);
    if (mine && mine.status === "created" && mine.project) return created(s.sourceDir, mine, true);
    if (mine && statusOf(key, mine) === "sending") {
      return opFail("upload_in_flight", `This upload is still being sent (started ${mine.at}). Wait for that call to finish, then call again with the same planId to get the project.`);
    }
    if (mine) {
      return opFail(
        "upload_outcome_unknown",
        `Nothing was sent: this planId was already run at ${mine.at} and its outcome is unknown (${mine.detail ?? "the server stopped while sending"}), so a project may exist. Ask the user to check their projects on the Verse8 web. If there is none and they still want it, preview again (no planId): the preview returns a new planId.`,
      );
    }
    if (inFlight.has(key)) {
      return opFail("upload_in_flight", "An upload of this folder with this title is being sent now. Wait for it to finish.");
    }
  }

  const attempt = attempts.length;
  const plan = planOf(s, title, projectRepo, account, attempt);
  const requestBytes = requestBody(title, projectRepo, s.lines).length;
  if (requestBytes >= MAX_UPLOAD_REQUEST_BYTES) {
    return tooLarge(s.sourceDir, requestBytes, s.lines.map((l, i) => ({ rel: l.path, size: s.manifest[i][2] })), s.excluded, true);
  }

  const shown = preview(s, title, projectRepo, requestBytes);
  const earlier = done
    ? { alreadyUploaded: { projectPath: done.project?.path, at: done.at, planId: done.planId }, warnings: [`This folder with this title was already uploaded at ${done.at} as ${done.project?.path}. Running this plan creates ANOTHER project; to open the existing one use ${OPEN_NEXT}.`] }
    : attempts.length > 0
      ? { earlierAttempts: attempts.map((a) => ({ at: a.at, status: statusOf(key, a), ...(a.detail ? { detail: a.detail } : {}) })), warnings: [`An earlier upload of this folder with this title has an unknown outcome, so a project may already exist. Ask the user to check their projects on the Verse8 web before running this plan.`] }
      : {};

  const reread = async (): Promise<Plan | OpFail> => {
    const again = scanned(input, cwd);
    if ("ok" in again) return again;
    return planOf(again.s, title, again.projectRepo, account, attempt);
  };
  const gate = await planGate(plan, input.planId, { ...shown, ...earlier }, host, reread);
  if (!isApproved(gate)) return gate as UploadProjectResult;

  // What the user saw is what is sent: the files are read once more and sent
  // only if they still give this planId.
  const last = scanned(input, cwd);
  if ("ok" in last) return last;
  const check = checkPlan(planOf(last.s, title, last.projectRepo, account, attempt), input.planId as string);
  if (!isApproved(check)) return check;
  if (inFlight.has(key)) return opFail("upload_in_flight", "An upload of this folder with this title is being sent now. Wait for it to finish.");
  return send(last.s, title, last.projectRepo, key, input.planId as string, token, auth);
}
