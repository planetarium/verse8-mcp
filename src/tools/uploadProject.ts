import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import { getAgent8BackendBaseUrl, tolerantJsonParse } from "../api/agent8Backend.js";
import { getConfigTokenPath, rejectedTokenHint, resolveToken, type TokenWhere } from "../context/token.js";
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
import { buildWebEditorLink, deriveProjectPathFromOrigin } from "./preview.js";

/**
 * `verse8_upload_project` — upload a local game folder as a NEW Verse8
 * project, the way the web editor's project import does (agent8 backend
 * `POST /api/upload-project-stream`: a newline-delimited body, a header line
 * `{title, projectRepo}` and then one `{path, content, encoding}` line per
 * file; the answer is one JSON object `{project: {id, name, path}, commit}`
 * whose `path` is GitLab's `path_with_namespace`). The project is created
 * with the files as its first commit on `develop`; verse8_open_project then
 * clones it onto this machine.
 *
 * The agent picks the folder, so what goes out is decided here, not by it:
 *
 *  - a source folder that is, or sits inside, a secret or history folder
 *    (`.git`, `.verse8`, `.ssh`, … or the Verse8 config folder) is refused;
 *  - inside it, secret files, dependencies, build output and repository
 *    history are always left out (UPLOAD_EXCLUDED_DIRS / excludedFile), and
 *    the preview shows what was left out and why;
 *  - links inside it are never followed (a symbolic link or a Windows
 *    junction is left out and listed), the source folder may not be one, and
 *    a file is read only when the opened file is still the regular file that
 *    was examined;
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
      .describe("The local game folder to upload (absolute, `~/…`, or relative to the MCP server's cwd). Its contents become the project's files; the folder itself is not changed."),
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
 * MAX_PROJECT_UPLOAD_BODY_MB = 95, times 1024 × 1024): the edge in front of
 * the backend caps the request body, and an upload over it reaches nothing
 * that could answer. Counted on the bytes that go out, JSON escaping and
 * base64 included. The backend's own limits (UPLOAD_MAX_CONTENT_BYTES /
 * UPLOAD_MAX_FILE_COUNT) are unset — unbounded — unless an environment sets
 * them; a refusal from them is reported as an unknown outcome (below).
 */
export const MAX_UPLOAD_REQUEST_BYTES = 95 * 1024 * 1024;
/** Past this many files the folder is not a game folder (a home folder, a drive): the scan stops. */
export const MAX_UPLOAD_FILES = 20_000;
/** Past this many entries seen (files, folders, left-out entries) the scan stops too. */
export const MAX_UPLOAD_ENTRIES = 100_000;
/** The web import waits 5 minutes for the answer (agent8 Chat.ready UPLOAD_TIMEOUT_MS). */
export const UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const UPLOAD_ROUTE = "/api/upload-project-stream";
export const MAX_LISTED = 200;
export const MAX_LISTED_EXCLUDED = 100;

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
  ".docker": "secret",
  ".kube": "secret",
  // A folder named `.env` (a virtualenv, or a folder of env files).
  ".env": "secret",
};

/**
 * Folders that are never a source folder nor inside one: they hold secrets
 * or repository history as a whole (a `.git/config` carries the clone's
 * token in its origin URL).
 */
const NEVER_SOURCE_DIRS = new Set(
  Object.entries(UPLOAD_EXCLUDED_DIRS)
    .filter(([, why]) => why === "secret" || why === "repository_history")
    .map(([name]) => name),
);

const SECRET_FILE_NAMES = new Set([
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".netrc",
  "_netrc",
  ".git-credentials",
  ".pypirc",
  ".pgpass",
  ".htpasswd",
  ".dev.vars",
  "credentials.json",
  "secrets.json",
]);
const SECRET_FILE_EXTS = new Set([".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".env"]);
const SYSTEM_FILE_NAMES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

/** Why a file of this name is always left out, or null when it is uploaded. Names compare in lower case. */
export function excludedFile(name: string): ExcludeReason | null {
  const n = name.toLowerCase();
  // `.env`, `.env.local`, `.envrc`, `.env_local`, `.env.example`: all of them.
  if (n.startsWith(".env")) return "secret";
  if (SECRET_FILE_NAMES.has(n)) return "secret";
  if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(n)) return "secret";
  if (SECRET_FILE_EXTS.has(path.extname(n))) return "secret";
  if (SYSTEM_FILE_NAMES.has(n)) return "system_file";
  if (n === ".eslintcache") return "cache";
  return null;
}

export function excludedDir(name: string): ExcludeReason | null {
  const n = name.toLowerCase();
  return Object.prototype.hasOwnProperty.call(UPLOAD_EXCLUDED_DIRS, n) ? UPLOAD_EXCLUDED_DIRS[n] : null;
}

/** The folder holding the Verse8 login token and the upload record. */
function verse8ConfigDir(): string {
  return path.dirname(getConfigTokenPath());
}

const samePath = (a: string, b: string): boolean =>
  process.platform === "win32" || process.platform === "darwin" ? a.toLowerCase() === b.toLowerCase() : a === b;

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)) || samePath(child, parent);
}

/**
 * INV-18: Uploading a local folder sends only what the preview listed.
 * Why `sourceDir` may not be uploaded at all, or null. Every component of
 * the path is checked, so `<project>/.git`, `<project>/.git/hooks`,
 * `~/.ssh` and the Verse8 config folder are refused however they are named.
 */
export function refusedSource(sourceDir: string): string | null {
  const parts = path.resolve(sourceDir).split(/[\\/]+/).filter((p) => p.length > 0);
  for (const p of parts) {
    if (NEVER_SOURCE_DIRS.has(p.toLowerCase())) {
      return `it is, or sits inside, a \`${p}\` folder, which holds ${UPLOAD_EXCLUDED_DIRS[p.toLowerCase()] === "repository_history" ? "repository history (and, in a clone, the token in its origin URL)" : "secret values"}`;
    }
  }
  if (isInside(path.resolve(sourceDir), verse8ConfigDir())) return "it is, or sits inside, the Verse8 config folder (the login token and the upload record)";
  return null;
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
  /** Bytes of the request body these lines make (header excluded). */
  lineBytes: number;
  excluded: Excluded[];
}

const posixRel = (rel: string): string => rel.split(path.sep).join("/");

/**
 * Every file under `root` that would be uploaded, and everything left out.
 * Nothing is read yet. Links are lstat'ed, never followed, and the walk
 * stops at MAX_UPLOAD_FILES files or MAX_UPLOAD_ENTRIES entries.
 */
function walk(root: string): { files: Candidate[]; excluded: Excluded[] } | OpFail {
  const files: Candidate[] = [];
  const excluded: Excluded[] = [];
  const stack: string[] = [""];
  const config = verse8ConfigDir();
  let seen = 0;
  const tooMany = (what: string): OpFail =>
    opFail(
      "upload_too_large",
      `Nothing was uploaded: ${root} holds more than ${what} (after leaving out dependencies, build output and history), so it is not one game folder. Pass the game's own folder.`,
    );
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
      if (++seen > MAX_UPLOAD_ENTRIES) return tooMany(`${MAX_UPLOAD_ENTRIES} entries`);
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
        const why = excludedDir(name) ?? (samePath(abs, config) ? "secret" : null);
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
      if (files.length > MAX_UPLOAD_FILES) return tooMany(`${MAX_UPLOAD_FILES} files`);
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

/** Text when the bytes are UTF-8 without NUL (sent as they are, a BOM included), otherwise base64 — as the web import sends binaries. */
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
const lineOf = (l: UploadLine): string => `${JSON.stringify(l)}\n`;
const headerOf = (title: string, projectRepo: string): string => `${JSON.stringify({ title, projectRepo })}\n`;

function scan(sourceDir: string): Scanned | OpFail {
  const refused = refusedSource(sourceDir);
  if (refused) return opFail("invalid_input", `Nothing was uploaded: ${sourceDir} is never uploaded — ${refused}. Pass the game's own folder.`);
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
  let lineBytes = 0;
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
    lineBytes += Buffer.byteLength(lineOf(line), "utf8");
  }
  excluded.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { sourceDir, lines, manifest, rawBytes, lineBytes, excluded };
}

function tooLarge(sourceDir: string, bytes: number, files: Array<{ rel: string; size: number }>, excluded: Excluded[], request = false): OpFail {
  const largest = [...files].sort((a, b) => b.size - a.size).slice(0, 10).map((f) => ({ path: f.rel, bytes: f.size }));
  return opFail(
    "upload_too_large",
    `Nothing was uploaded: the ${request ? "request (base64 and JSON escaping included)" : "files"} from ${sourceDir} come to ${mb(bytes)}, and an import must stay under ${mb(MAX_UPLOAD_REQUEST_BYTES)} (the web import's limit). Show the largest files to the user; they can move large assets out of the folder, or upload them later with verse8_upload_asset.`,
    { bytes, limitBytes: MAX_UPLOAD_REQUEST_BYTES, largest, excludedCount: excluded.length },
  );
}

/**
 * The repository name the web import makes from a title (agent8 Chat.ready
 * projectRepoFor), cut to 60 characters. A name the account already uses is
 * made unique by the backend (agent8 GitlabService createProject escalates
 * on a clash).
 */
export function projectRepoFor(title: string): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "project";
  return slug.slice(0, 60).replace(/-$/, "") || "project";
}

/** The request body: a header line, then one line per file, in one buffer. */
function requestBody(title: string, projectRepo: string, s: Scanned): Buffer {
  const head = headerOf(title, projectRepo);
  const out = Buffer.allocUnsafe(Buffer.byteLength(head, "utf8") + s.lineBytes);
  let at = out.write(head, 0, "utf8");
  for (const l of s.lines) at += out.write(lineOf(l), at, "utf8");
  return out;
}

const requestBytesOf = (title: string, projectRepo: string, s: Scanned): number => Buffer.byteLength(headerOf(title, projectRepo), "utf8") + s.lineBytes;

// ── the upload record: one plan, at most one project ──
//
// A run sends a request that creates a project on the server, so running
// the same plan twice would make two. Right before the request goes out,
// under a lock and with no wait in between, the record
// ${XDG_CONFIG_HOME:-~/.config}/verse8/uploads.json is read again and the
// run is claimed there as `sending` (with the process that sends it); the
// answer turns it into `created` (with the project) or removes it (the
// request was refused before anything was created). Any other end — a
// dropped connection, a timeout, a 5xx, a server restart mid-request —
// leaves the outcome unknown: a project may exist. So, for a planId:
//
//   created   it returns that project; nothing is sent.
//   sending   upload_in_flight while the process sending it is alive and
//             within the upload timeout; otherwise it counts as unknown.
//   unknown   refused (upload_outcome_unknown). A fresh preview says so and
//             returns a NEW planId (`attempt` is part of the plan), so a
//             second upload is a decision the user makes after checking the
//             web, never a retry of the same call.
//
// The record is kept per login (a hash of the login token, never the token).
// A planId is looked up on its own, before the folder is read. The preview's
// warnings look up earlier uploads of the same folder and title even when
// the files changed since. A record that cannot be read or written stops the
// run with nothing sent. `sending` and `unknown` entries are never dropped;
// `created` ones are dropped after RECORD_KEEP_MS.

export const UPLOAD_RECORD_FILE = "uploads.json";
const RECORD_KEEP_MS = 90 * 24 * 60 * 60 * 1000;
const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 30_000;
/** A `sending` entry of another process older than this is not being sent any more. */
const SENDING_STALE_MS = UPLOAD_TIMEOUT_MS + 60_000;

type AttemptStatus = "sending" | "created" | "unknown";
interface Attempt {
  planId: string;
  status: AttemptStatus;
  at: string;
  /** The same login, folder and title (not the files): what the preview warns about. */
  folder: string;
  owner?: { pid: number; id: string };
  project?: { id: number | string; path: string; name?: string };
  commitId?: string;
  detail?: string;
}
type RecordFile = Record<string, { attempts: Attempt[] }>;

const PROCESS_ID = randomBytes(8).toString("hex");

export function uploadRecordPath(): string {
  return path.join(verse8ConfigDir(), UPLOAD_RECORD_FILE);
}

class RecordError extends Error {}

/** The record. Missing is empty; anything else that is not a readable record is an error, never "empty". */
function readRecords(): RecordFile {
  let raw: string;
  try {
    raw = fs.readFileSync(uploadRecordPath(), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new RecordError(`could not be read (${safeErrorHint(e)})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RecordError("is not valid JSON (move it aside if it is damaged)");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new RecordError("is not a record object (move it aside if it is damaged)");
  return parsed as RecordFile;
}

const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** Read, change and write the record under an exclusive lock file, so two server processes cannot overwrite each other. */
function updateRecords<T>(change: (all: RecordFile) => T): T {
  const file = uploadRecordPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const start = Date.now();
  let fd: number | undefined;
  while (fd === undefined) {
    try {
      fd = fs.openSync(lock, "wx", 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new RecordError(`lock could not be taken (${safeErrorHint(e)})`);
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.unlinkSync(lock);
      } catch {
        /* gone meanwhile */
      }
      if (Date.now() - start > LOCK_WAIT_MS) throw new RecordError(`is locked by another process (${lock})`);
      sleepSync(20);
    }
  }
  try {
    const all = readRecords();
    const out = change(all);
    const now = Date.now();
    for (const k of Object.keys(all)) {
      const as = all[k]?.attempts ?? [];
      if (as.length === 0 || as.every((a) => a.status === "created" && now - Date.parse(a.at) > RECORD_KEEP_MS)) delete all[k];
    }
    atomicWriteFileSync(file, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
    return out;
  } finally {
    try {
      fs.closeSync(fd);
      fs.unlinkSync(lock);
    } catch {
      /* stale after LOCK_STALE_MS */
    }
  }
}

function findByPlanId(all: RecordFile, planId: string): { key: string; attempt: Attempt } | null {
  for (const [key, entry] of Object.entries(all)) {
    const a = entry?.attempts?.find((x) => x.planId === planId);
    if (a) return { key, attempt: a };
  }
  return null;
}

/** planIds this process is sending now. */
const inFlight = new Set<string>();

/** Test-only helper to reset process-local state between cases (a restarted server). */
export function _resetUploadProjectStateForTests(): void {
  inFlight.clear();
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A `sending` attempt that nobody is sending any more is unknown. */
function statusOf(a: Attempt): AttemptStatus {
  if (a.status !== "sending") return a.status;
  if (a.owner?.id === PROCESS_ID) return inFlight.has(a.planId) ? "sending" : "unknown";
  if (!a.owner || Date.now() - Date.parse(a.at) > SENDING_STALE_MS) return "unknown";
  return pidAlive(a.owner.pid) ? "sending" : "unknown";
}

// ── the plan ──

function planOf(s: Scanned, title: string, projectRepo: string, account: string, attempt: number, verse8Project: string | null): Plan {
  return {
    op: "verse8_upload_project.upload",
    target: { sourceDir: s.sourceDir, backend: getAgent8BackendBaseUrl(), account, attempt },
    body: { title, projectRepo, files: s.manifest },
    // Only what is sent. What is left out is shown in the preview but not
    // bound: a new `.env` or cache file does not change the request.
    state: {
      fileCount: s.lines.length,
      rawBytes: s.rawBytes,
      verse8Project,
    },
  };
}

/** The key of the upload record: the plan without its attempt number. */
function recordKey(s: Scanned, title: string, projectRepo: string, account: string): string {
  return sha256(JSON.stringify([s.sourceDir, getAgent8BackendBaseUrl(), account, title, projectRepo, s.manifest]));
}

/** The same login, folder and title, whatever the files: for the preview's warnings. */
function folderKey(sourceDir: string, title: string, account: string): string {
  return sha256(JSON.stringify([sourceDir, getAgent8BackendBaseUrl(), account, title]));
}

/** The Verse8 project the folder already is (`.verse8/` or a gitlab.verse8.io origin), or null. */
function alreadyVerse8(sourceDir: string): string | null {
  const fromOrigin = deriveProjectPathFromOrigin(sourceDir);
  if (fromOrigin) return fromOrigin;
  try {
    fs.lstatSync(path.join(sourceDir, ".verse8"));
    return "(a .verse8 folder)";
  } catch {
    return null;
  }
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
      ? { hint: `This plan was already run at ${a.at}: it created ${project.path}. Nothing was sent again. To upload the folder as another project, preview again.` }
      : {}),
  };
}

/** The answer for a planId that is already in the record. */
function recorded(sourceDir: string, a: Attempt): UploadProjectResult {
  const status = statusOf(a);
  if (status === "created" && a.project) return created(sourceDir, a, true);
  if (status === "sending") {
    return opFail("upload_in_flight", `This upload is still being sent (started ${a.at}). Wait, then call again with the same planId to get the project; nothing is sent again.`);
  }
  return opFail(
    "upload_outcome_unknown",
    `Nothing was sent: this planId was already run at ${a.at} and its outcome is unknown (${a.detail ?? "the server stopped while sending"}), so a project may exist. Ask the user to check their projects on the Verse8 web. If there is none and they still want it, preview again (no planId): the preview returns a new planId.`,
  );
}

function preview(s: Scanned, title: string, projectRepo: string, requestBytes: number) {
  const largest = s.lines
    .map((l, i) => ({ path: l.path, bytes: s.manifest[i][2] }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 10);
  const byReason: Partial<Record<ExcludeReason, number>> = {};
  for (const e of s.excluded) byReason[e.reason] = (byReason[e.reason] ?? 0) + 1;
  const summary = `${s.lines.length} files, ${mb(s.rawBytes)} (request ${mb(requestBytes)} of the ${mb(MAX_UPLOAD_REQUEST_BYTES)} limit)`;
  return {
    action: "upload",
    sourceDir: s.sourceDir,
    title,
    projectRepo,
    changes: [
      `Creates a new Verse8 project "${title}" with ${summary}`,
      `Leaves out ${s.excluded.length} item(s): ${Object.entries(byReason).map(([r, n]) => `${n} ${r}`).join(", ") || "none"} (see excluded)`,
    ],
    files: {
      count: s.lines.length,
      bytes: s.rawBytes,
      requestBytes,
      limitBytes: MAX_UPLOAD_REQUEST_BYTES,
      summary,
      largest,
      list: s.lines.slice(0, MAX_LISTED).map((l) => l.path),
      ...(s.lines.length > MAX_LISTED ? { notListed: s.lines.length - MAX_LISTED } : {}),
    },
    excluded: excludedView(s.excluded),
    creates: "A NEW Verse8 project owned by the logged-in account, with these files as its first commit. The local folder is not changed.",
  };
}

function excludedView(excluded: Excluded[]) {
  const byReason: Partial<Record<ExcludeReason, number>> = {};
  for (const e of excluded) byReason[e.reason] = (byReason[e.reason] ?? 0) + 1;
  return {
    count: excluded.length,
    byReason,
    reasons: Object.fromEntries(Object.keys(byReason).map((r) => [r, REASON_TEXT[r as ExcludeReason]])),
    list: excluded.slice(0, MAX_LISTED_EXCLUDED),
    ...(excluded.length > MAX_LISTED_EXCLUDED ? { notListed: excluded.length - MAX_LISTED_EXCLUDED } : {}),
    note: "Always left out, whatever the arguments: secret files, dependencies, build output, repository history, caches and links.",
  };
}

// ── run ──

function messageOf(body: string): string {
  let message = redactHead(body, 300);
  const j = tolerantJsonParse<{ error?: unknown; details?: unknown }>(body);
  if (j && typeof j === "object") {
    const parts = [j.error, j.details].filter((x) => typeof x === "string" && x.length > 0);
    if (parts.length > 0) message = redactHead(parts.join(": "), 300);
  }
  return message;
}

/** A refusal that came before the project was created: nothing exists. */
function refusedBeforeCreate(status: number, body: string, where: TokenWhere): OpFail {
  const message = messageOf(body);
  if (status === 401) {
    return opFail(
      "unauthorized",
      `Nothing was uploaded: the Verse8 login was rejected (HTTP 401). ${rejectedTokenHint(where)} The planId is tied to the login, so after logging in again preview again (no planId) and run with the new planId.`,
      { status },
    );
  }
  if (status === 402 || /insufficient credit/i.test(message)) {
    return opFail("insufficient_credits", `Nothing was uploaded: the backend refused for lack of credit (HTTP ${status}: ${message}). Show this to the user; the backend checks the account's credit before an import, as on the web.`, { status });
  }
  if (status === 403) return opFail("forbidden", `Nothing was uploaded: HTTP 403 ${message}. Show this message to the user.`, { status });
  if (status === 413) return opFail("upload_too_large", `Nothing was uploaded: the server refused the request as too large (HTTP 413 ${message}). Make the folder smaller and preview again.`, { status });
  if (status >= 300 && status < 400) return opFail("upload_failed", `Nothing was uploaded: the backend answered with a redirect (HTTP ${status}), which is not followed with the folder's files. Try again later.`, { status });
  return opFail("bad_request", `Nothing was uploaded: HTTP ${status} ${message}.`, { status });
}

/**
 * The 400s the backend gives before it creates the project (agent8
 * upload.ts: the body and header checks). Its other 400 ("Upload is
 * malformed") and its 413 ("Upload is too large") come while the commit is
 * written, after the project exists.
 */
const HEADER_400 = new Set(["a request body is required", "upload is empty", "the first line must be a json header", "projectrepo is required"]);

/**
 * Whether an answer means nothing was created. Unsure is "no": an unknown
 * outcome only asks the user to look, a wrong "nothing was created" lets
 * the same plan create a second project. `body` is null when it could not
 * be read.
 */
function nothingCreated(status: number, body: string | null): boolean {
  if (status === 401 || status === 402 || status === 403) return true;
  if (status >= 300 && status < 400) return true;
  if (body === null) return false;
  const j = tolerantJsonParse<{ error?: unknown }>(body);
  const err = j && typeof j === "object" && typeof j.error === "string" ? j.error.trim().toLowerCase() : null;
  // The edge's own 413 carries no JSON error; the backend's does.
  if (status === 413) return err === null;
  if (status === 400) return err !== null && HEADER_400.has(err);
  return false;
}

/** Errors thrown before a connection carried any byte of the request: nothing was sent. */
const BEFORE_CONNECT = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

function causeCode(e: unknown): string | undefined {
  const c = (e as { cause?: { code?: unknown } } | null)?.cause?.code ?? (e as { code?: unknown } | null)?.code;
  return typeof c === "string" ? c : undefined;
}

async function send(s: Scanned, title: string, projectRepo: string, id: string, token: string, where: TokenWhere): Promise<UploadProjectResult> {
  const forget = (f: OpFail): OpFail => {
    try {
      updateRecords((all) => {
        for (const entry of Object.values(all)) entry.attempts = entry.attempts.filter((a) => a.planId !== id);
      });
    } catch {
      /* left as `sending`: once this process stops sending it reads as unknown, which only asks the user to check */
    }
    return f;
  };
  const settle = (change: Partial<Attempt>): void => {
    try {
      updateRecords((all) => {
        const found = findByPlanId(all, id);
        if (found) Object.assign(found.attempt, change);
      });
    } catch {
      /* the `sending` entry stays; once this process stops sending it counts as unknown */
    }
  };
  const unknown = (detail: string): OpFail => {
    settle({ status: "unknown", detail });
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
        body: requestBody(title, projectRepo, s) as unknown as Uint8Array<ArrayBuffer>,
        // Never re-send the folder to wherever a 3xx points.
        redirect: "manual",
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      });
    } catch (e) {
      const code = causeCode(e);
      if (code && BEFORE_CONNECT.has(code)) {
        return forget(opFail("upstream_unreachable", `Nothing was uploaded: the backend could not be reached (${code}), so nothing was sent. The same planId can be run again once it is reachable.`));
      }
      return unknown(safeErrorHint(e));
    }
    let raw: string | null;
    try {
      raw = await res.text();
    } catch {
      raw = null;
    }
    if (res.status >= 200 && res.status < 300) {
      const data = raw === null ? undefined : tolerantJsonParse<{ project?: { id?: unknown; path?: unknown; name?: unknown }; commit?: { id?: unknown } }>(raw);
      const p = data?.project;
      if (!p || typeof p.path !== "string" || p.path.length === 0 || (typeof p.id !== "number" && typeof p.id !== "string")) {
        return unknown(`HTTP ${res.status} without a project in the answer: ${redactHead(raw ?? "(unreadable)", 200)}`);
      }
      const done: Partial<Attempt> = {
        status: "created",
        at: new Date().toISOString(),
        project: { id: p.id, path: p.path, ...(typeof p.name === "string" ? { name: p.name } : {}) },
        ...(data?.commit?.id !== undefined ? { commitId: String(data.commit.id) } : {}),
      };
      settle(done);
      return { ...created(s.sourceDir, { planId: id, folder: "", ...done } as Attempt, false), title, files: { count: s.lines.length, bytes: s.rawBytes } };
    }
    if (nothingCreated(res.status, raw)) return forget(refusedBeforeCreate(res.status, raw ?? "", where));
    return unknown(`HTTP ${res.status}: ${redactHead(raw ?? "(the answer could not be read)", 200)}`);
  } finally {
    inFlight.delete(id);
  }
}

/** The folder `sourceDir` names. Only `~` and `~/…` mean the home folder; `~name` is a relative name. */
export function resolveSourceDir(sourceDir: string, cwd: string, home: string = os.homedir()): string {
  if (sourceDir === "~" || sourceDir.startsWith("~/") || sourceDir.startsWith("~\\")) return path.join(home, sourceDir.slice(1));
  return path.resolve(cwd, sourceDir);
}

const resolveSource = (input: UploadProjectInput, cwd: string): string => resolveSourceDir(input.sourceDir, cwd);

function scanned(input: UploadProjectInput, cwd: string): { s: Scanned; projectRepo: string } | OpFail {
  const sourceDir = resolveSource(input, cwd);
  const s = scan(sourceDir);
  if ("ok" in s) return s;
  if (s.lines.length === 0) {
    return opFail("nothing_to_upload", `Nothing was uploaded: no file of ${sourceDir} would be uploaded (${s.excluded.length} left out — see excluded).`, {
      excluded: excludedView(s.excluded),
    });
  }
  return { s, projectRepo: projectRepoFor(input.title) };
}

const recordFail = (e: unknown): OpFail =>
  opFail(
    "upload_failed",
    `Nothing was uploaded: the upload record ${uploadRecordPath()} ${e instanceof RecordError ? e.message : `failed (${safeErrorHint(e)})`}, and without it a repeated call could create a second project. Fix it (or move a damaged file aside) and run it again.`,
  );

export async function runUploadProject(input: UploadProjectInput, cwd: string = process.cwd(), host?: ConfirmHost): Promise<UploadProjectResult> {
  const auth = resolveToken(cwd);
  if (!auth.token) return opFail("not_logged_in", LOGIN_HINT);
  const token = auth.token;
  const account = sha256(`verse8-account\n${token}`).slice(0, 16);
  const title = input.title;

  let records: RecordFile;
  try {
    records = readRecords();
  } catch (e) {
    return recordFail(e);
  }

  // INV-18: one plan creates at most one project. A planId already in the
  // record is answered from it, before the folder is read.
  if (input.planId !== undefined) {
    const found = findByPlanId(records, input.planId);
    if (found) return recorded(resolveSource(input, cwd), found.attempt);
  }

  const first = scanned(input, cwd);
  if ("ok" in first) return first;
  const { s, projectRepo } = first;
  const key = recordKey(s, title, projectRepo, account);
  const folder = folderKey(s.sourceDir, title, account);
  const attempt = records[key]?.attempts?.length ?? 0;
  const verse8Project = alreadyVerse8(s.sourceDir);

  const plan = planOf(s, title, projectRepo, account, attempt, verse8Project);
  const requestBytes = requestBytesOf(title, projectRepo, s);
  if (requestBytes >= MAX_UPLOAD_REQUEST_BYTES) {
    return tooLarge(s.sourceDir, requestBytes, s.lines.map((l, i) => ({ rel: l.path, size: s.manifest[i][2] })), s.excluded, true);
  }

  const earlier = Object.values(records).flatMap((e) => e?.attempts ?? []).filter((a) => a.folder === folder);
  const warnings: string[] = [];
  const done = earlier.find((a) => a.status === "created" && a.project);
  if (done) warnings.push(`This folder with this title was already uploaded at ${done.at} as ${done.project?.path}. Running this plan creates ANOTHER project; to open the existing one use ${OPEN_NEXT}.`);
  if (earlier.some((a) => statusOf(a) === "sending")) warnings.push("An upload of this folder with this title is being sent now. Wait for it to finish before running this plan.");
  if (earlier.some((a) => statusOf(a) === "unknown")) warnings.push("An earlier upload of this folder with this title has an unknown outcome, so a project may already exist. Ask the user to check their projects on the Verse8 web before running this plan.");
  if (verse8Project) warnings.push(`This folder is already a Verse8 project (${verse8Project}). Uploading it makes a separate copy; to save or publish the existing project use verse8_checkpoint / verse8_deploy instead.`);

  const shown = {
    ...preview(s, title, projectRepo, requestBytes),
    ...(done ? { alreadyUploaded: { projectPath: done.project?.path, at: done.at } } : {}),
    ...(earlier.length > 0 ? { earlierAttempts: earlier.map((a) => ({ at: a.at, status: statusOf(a), ...(a.project ? { projectPath: a.project.path } : {}), ...(a.detail ? { detail: a.detail } : {}) })) } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };

  // The scan the confirmation was checked against is the one that is sent.
  let confirmed: Scanned | undefined;
  const reread = async (): Promise<Plan | OpFail> => {
    const again = scanned(input, cwd);
    if ("ok" in again) return again;
    confirmed = again.s;
    return planOf(again.s, title, again.projectRepo, account, attempt, alreadyVerse8(again.s.sourceDir));
  };
  const gate = await planGate(plan, input.planId, shown, host, reread);
  if (!isApproved(gate)) return gate as UploadProjectResult;
  const id = input.planId as string;

  let final = confirmed;
  if (!final) {
    const again = scanned(input, cwd);
    if ("ok" in again) return again;
    final = again.s;
  }
  const check = checkPlan(planOf(final, title, projectRepo, account, attempt, verse8Project), id);
  if (!isApproved(check)) return check;

  // INV-18: one plan creates at most one project. Claimed under the record
  // lock, from a fresh read, with no wait between the check and the claim:
  // a second call with this planId (a parallel call, or a retry sent while
  // this one's prompt was open) finds it and does not send.
  let claim: UploadProjectResult | null;
  try {
    claim = updateRecords((all) => {
      const found = findByPlanId(all, id);
      if (found) return recorded(final.sourceDir, found.attempt);
      const sending = Object.values(all).flatMap((e) => e?.attempts ?? []).find((a) => a.folder === folder && statusOf(a) === "sending");
      if (sending) {
        return opFail("upload_in_flight", `Nothing was sent: an upload of this folder with this title is being sent now (started ${sending.at}). Wait for it to finish, then preview again.`);
      }
      if ((all[key]?.attempts?.length ?? 0) !== attempt) {
        return opFail("plan_mismatch", "Nothing was sent: an upload of these files with this title was recorded since the preview. Preview again (no planId) and show its warnings to the user.");
      }
      const entry = all[key] ?? { attempts: [] };
      entry.attempts.push({ planId: id, status: "sending", at: new Date().toISOString(), folder, owner: { pid: process.pid, id: PROCESS_ID } });
      all[key] = entry;
      return null;
    });
  } catch (e) {
    return recordFail(e);
  }
  if (claim) return claim;
  // Still no wait since the claim: nothing else of this process ran between.
  inFlight.add(id);
  return send(final, title, projectRepo, id, token, auth);
}
