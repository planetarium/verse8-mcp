import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { GitignoreBudgetError, MAX_GITIGNORE_LINE, MAX_GITIGNORE_RULES, matchGitignore, parseGitignore, type GitignoreBudget, type GitignoreRule } from "../util/gitignore.js";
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
  isCancelledNow,
  opFail,
  planGate,
  planIdField,
  type ConfirmHost,
  type OpFail,
  type Plan,
} from "./creatorOps.js";
import { buildWebEditorLink } from "./preview.js";
import { NEVER_COMMIT_FILES } from "./checkpoint.js";

/**
 * `verse8_upload_project` — upload a local game folder as a NEW Verse8
 * project, the way the web editor's project import does.
 *
 * The backend contract, read in agent8 develop 34bb5d62:
 *  - apps/backend/src/routes/upload.ts `POST /upload-project-stream`: the
 *    raw body is read as newline-delimited JSON (the Content-Type is not
 *    checked; the web sends application/x-ndjson, apps/frontend
 *    src/lib/api/agent8.ts uploadProjectStream): a header line
 *    `{title, projectRepo}`, then one `{path, content, encoding}` line per
 *    file. The answer is one JSON object `{project: {id, name, path, …},
 *    commit: {id}}` (`c.json`), `path` being GitLab's
 *    `path_with_namespace`. The files are committed to `develop`
 *    (commitFilesStreaming's branch), which verse8_open_project clones.
 *  - Before the project is created: the auth middleware's 401 / 402
 *    ("Insufficient credit") / 403 (apps/backend/src/middleware/auth.ts
 *    withV8AuthUser, text bodies), the header 400s, and a 503 "GitLab
 *    service is not enabled". After: a 413 "Upload is too large" or a 400
 *    "Upload is malformed" while the commit is written, and a 500.
 *  - The credit is checked (it must be above 0), not spent: the route calls
 *    no consumeUserCredit.
 *  - A repository name the account already uses gets a suffix
 *    (lib/gitlab/service.ts createProject → _createProjectUniquely,
 *    lib/gitlab/utils.ts uniqueProjectName).
 *
 * The agent picks the folder, so what goes out is decided here, not by it
 * (INV-18): which folders may be a source at all, what inside one is always
 * left out, that links are never followed, that it runs only with the
 * planId of its own preview after the user chose Run in the host's prompt,
 * and that one plan creates at most one project (the upload record, below).
 * The local folder is never written to, and no program is run in it.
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
 * The request the web editor refuses to send (agent8 apps/frontend
 * src/utils/constants.ts MAX_PROJECT_UPLOAD_BODY_MB = 95, times 1024 × 1024):
 * the edge in front of the backend caps the request body. Counted on the
 * bytes that go out, JSON escaping and base64 included. The backend's own
 * limits (upload.ts uploadLimitsFrom: UPLOAD_MAX_CONTENT_BYTES /
 * UPLOAD_MAX_FILE_COUNT) are unbounded unless an environment sets them.
 */
export const MAX_UPLOAD_REQUEST_BYTES = 95 * 1024 * 1024;
/** Past this many files the folder is not a game folder: the scan stops. */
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
  | "gitignore"
  | "verse_identity"
  | "never_commit"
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
  verse_identity: "the original game's Verse8 identity (its verse id, deploy scratch): the new project gets its own, as a fork on the web does",
  never_commit: "local state a checkpoint never commits (secrets, the last deploy's record)",
  gitignore: "matched by a .gitignore inside the folder, read with git's pattern rules (also when git already tracks the file; .gitignore files above the folder are not read)",
  secret: "a file or folder with a known secret name, or install settings holding a login, client key or client certificate line (keys, tokens, passwords)",
  dependencies: "installed dependencies (reinstalled from the package files)",
  build_output: "build output (made again by the build): next to a package.json, or at the top of the folder (a top-level build/ only with a package.json there)",
  repository_history: "version-control history (the new project starts its own)",
  cache: "tool cache",
  system_file: "operating-system file",
  link: "a link (symbolic link or junction): links are not followed",
  not_regular_file: "not a regular file",
  unreadable: "could not be read",
};

/**
 * Folder names (any letter case) that are left out whole. Build output
 * only at the top of the source folder or right next to a package.json
 * (a game's own `src/build/` is source); everything else at any depth.
 * The `dependencies` names are judged through dependencyDir (copies
 * count; a `venv` only when it is one).
 */
export const UPLOAD_EXCLUDED_DIRS: Readonly<Record<string, ExcludeReason>> = {
  ".git": "repository_history",
  ".hg": "repository_history",
  ".svn": "repository_history",
  node_modules: "dependencies",
  bower_components: "dependencies",
  jspm_packages: "dependencies",
  ".pnpm-store": "dependencies",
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
  ".azure": "secret",
  ".gnupg": "secret",
  ".docker": "secret",
  ".kube": "secret",
  ".terraform.d": "secret",
  // A folder named `.env` (a virtualenv, or a folder of env files).
  ".env": "secret",
};

/**
 * Root files that carry the original game's verse identity or deploy
 * scratch, by agent8's fork rules (agent8 develop 34bb5d62,
 * apps/backend/src/lib/gitlab/fork-files.ts: FORK_RESET_ENV_FILES `.env`,
 * `.verse8`, `.agent8.lock` are emptied and FORK_EXCLUDE_FILES `.crossramp`
 * is dropped, matched at the project root only). A fork keeps the reset
 * files empty; a new project from an upload leaves them out, and the
 * container writes fresh ones on first mount (apps/container-agent
 * src/utils/env.ts ensureAgent8Env). `.env` is already a secret name, and a
 * `.verse8` folder a secret folder; this covers a `.verse8` file too.
 */
const ROOT_VERSE_IDENTITY_FILES = new Set([".agent8.lock", ".crossramp", ".verse8"]);

/**
 * A bare git repository (`game.git`), whatever its name: an `objects/`
 * folder and a `HEAD` that git would read — a file holding `ref: refs/…`
 * or a commit id, or a link (old git's symbolic HEAD; it is not followed).
 * `refs/` may be missing (git keeps refs packed too). A folder that only
 * happens to hold a file named HEAD and folders named objects/ and refs/
 * is not one.
 */
export function isBareRepository(dir: string): boolean {
  try {
    if (!fs.lstatSync(path.join(dir, "objects")).isDirectory()) return false;
    const head = fs.lstatSync(path.join(dir, "HEAD"));
    if (head.isSymbolicLink()) return true;
    if (!head.isFile() || head.size > 4096) return false;
    const text = fs.readFileSync(path.join(dir, "HEAD"), "utf8").trim();
    return /^ref: refs\/\S+$/.test(text) || /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(text);
  } catch {
    return false;
  }
}

/** Inside a `.yarn` folder: what Yarn makes on install. releases / plugins / sdks are the project's own and go up. */
const YARN_GENERATED_DIRS = new Set(["cache", "unplugged"]);
const YARN_GENERATED_FILES = new Set(["install-state.gz", "build-state.yml"]);
/** Folders under a `.config` folder that hold credentials. */
/** Folders under a `.config` folder (or Windows' `AppData/Roaming`) that hold credentials. `github cli` is the GitHub CLI's folder on Windows. */
const CONFIG_SECRET_DIRS = new Set(["gcloud", "gh", "verse8", "github cli"]);
/** Names of the folders whose logins CONFIG_SECRET_DIRS sits under. */
const CONFIG_PARENT_NAMES = new Set([".config", "roaming"]);
/**
 * Names a checkpoint never commits, by name at any depth, in any letter
 * case and behind a copy suffix, as the agent8 container snapshot leaves
 * them out (apps/container-agent/src/utils/snapshot.ts EXCLUDED_FILES):
 * the plain names of the checkpoint's own NEVER_COMMIT_FILES (`.secret`,
 * `.deployed`). `.secret` is a secret name as well.
 */
const NEVER_COMMIT_NAMES = new Set(NEVER_COMMIT_FILES.filter((p) => !p.includes("/")).map((p) => p.toLowerCase()));

/**
 * Why a file or folder of this name is never committed, or null: the one
 * rule for files, folders and the source folder's path, as the snapshot
 * skips files and folders alike by name.
 */
function neverCommitName(name: string): ExcludeReason | null {
  const o = originalName(winName(name));
  if (!NEVER_COMMIT_NAMES.has(o)) return null;
  return SECRET_FILE_NAMES.has(o) ? "secret" : "never_commit";
}

/** Folder names that are a Python virtual environment only when they hold one (`pyvenv.cfg`). */
const PYTHON_ENV_DIRS = new Set([".venv", "venv"]);

/**
 * Whether the folder `abs` (named `name`, inside a folder named
 * `parentName`) holds installed dependencies: the one rule the walk and
 * refusedSource share, so a copy (`node_modules.bak`, `node_modules (2)`)
 * is judged alike in both. `node_modules` and the like by name; `venv` /
 * `.venv` only when it is a virtual environment (it holds `pyvenv.cfg`), so
 * a folder that is merely named so is not; `.yarn/cache`,
 * `.yarn/unplugged` and `.cargo/registry` under their parents.
 */
export function dependencyDir(abs: string, name: string, parentName: string): boolean {
  const o = originalName(winName(name));
  const up = originalName(winName(parentName));
  if (up === ".yarn" && YARN_GENERATED_DIRS.has(o)) return true;
  if (up === ".cargo" && o === "registry") return true;
  if (!hasOwn(UPLOAD_EXCLUDED_DIRS, o) || UPLOAD_EXCLUDED_DIRS[o] !== "dependencies") return false;
  return PYTHON_ENV_DIRS.has(o) ? isRegularFile(path.join(abs, "pyvenv.cfg")) : true;
}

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

/**
 * The name rules below are the ones that are certain. Everything a project
 * keeps out of git is its .gitignore's to say (gitignored), and these
 * rules apply on top of it — also to a file a .gitignore re-includes with
 * `!`, and in a folder without a .gitignore.
 */
const SECRET_FILE_NAMES = new Set([
  ".netrc",
  "_netrc",
  ".git-credentials",
  ".pypirc",
  ".pgpass",
  ".htpasswd",
  ".dev.vars",
  "credentials.json",
  "secrets.json",
  "client_secret.json",
  // Project secrets (the agent8 container snapshot leaves `.secret` out by
  // name at any depth: apps/container-agent/src/utils/snapshot.ts).
  ".secret",
  // Tools' credential files, by the names those tools give them: AWS
  // (`credentials`), Cargo (`credentials.toml`), gcloud
  // (`application_default_credentials.json`, `adc.json`, `credentials.db`,
  // `access_tokens.db`). None of them is a name a game's own file takes.
  "credentials",
  "credentials.toml",
  "application_default_credentials.json",
  "adc.json",
  "credentials.db",
  "access_tokens.db",
]);
/**
 * Key, certificate-store and Terraform state / variable extensions, rare in
 * source names: wherever they stand in the name (`server.pem.bak`,
 * `terraform.tfvars.json`, `prod.auto.tfvars.json`, `x.p12.png`).
 */
const SECRET_EXTS_ANYWHERE = new Set(["pem", "p12", "pfx", "jks", "keystore", "tfvars", "tfstate"]);
/** Key and secret-variable extensions that are also common words in source names: `env`, `key`. */
const SECRET_EXTS_WORDS = new Set(["key", "env"]);
/** Key, certificate-store and secret-variable files, by their last extension (after copy suffixes are dropped). */
const SECRET_LAST_EXTS = new Set([...SECRET_EXTS_ANYWHERE, ...SECRET_EXTS_WORDS]);
/**
 * Last extensions of a game's own files: code, data, markup, images, audio,
 * video, 3D, fonts. A name that ends in one of these is a game's file even
 * with `env` or `key` before it (`config.env.test.ts`, `door.key.png`).
 */
const SAFE_LAST_EXTS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "json", "jsonc", "json5", "yaml", "yml", "toml", "xml", "csv",
  "md", "mdx", "html", "htm", "css", "scss", "sass", "less", "vue", "svelte", "glsl", "vert", "frag", "wgsl", "hlsl", "lua", "py",
  "png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "ico", "bmp", "tga", "dds", "ktx", "ktx2", "basis", "hdr", "exr", "psd",
  "mp3", "ogg", "wav", "m4a", "aac", "flac", "opus", "mid", "midi", "mp4", "webm", "mov",
  "glb", "gltf", "fbx", "obj", "mtl", "vrm", "ttf", "otf", "woff", "woff2", "atlas",
]);
/** Deployment stages that follow `.env.` / `.key.` in env and key file names. */
const STAGE_WORDS = new Set(["local", "dev", "development", "prod", "production", "staging", "stage", "test", "testing", "qa"]);
/** Plain-text last extensions a key or env file is saved under. */
const TEXT_LAST_EXTS = new Set(["txt", "text"]);
/** `service-account.json`, `my-firebase-adminsdk-x.json`, `client_secret_123.json`. */
const SECRET_NAME_RE = /(service[-_]?account|firebase-adminsdk|client_secret).*\.json$/;
const SYSTEM_FILE_NAMES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);
/** Backup and copy suffixes, at the end: `.bak`, `.old`, `.orig`, `.backup`, `.save`, `.tmp`, `.swp`, `.copy`, `.1`, `~`, ` copy`, ` - copy`, ` (2)`. */
const COPY_SUFFIX_RE = /(\.(bak|old|orig|backup|save|tmp|swp|copy|\d+)|~| copy( \d+)?| - copy( \(\d+\))?| \(\d+\))$/;
/** The same, before the last extension, as Finder and Explorer name copies: `server copy.key`, `credentials - Copy.json`, `id_rsa (2)`. */
const COPY_BEFORE_EXT_RE = /( copy( \d+)?| - copy( \(\d+\))?| \(\d+\))(?=\.[^.]+$)/;

/**
 * The name a backup or copy was made from: `server.key.1`, `tls.key.copy`,
 * `credentials.json.bak`, `.verse8.bak`, `server copy.key` and
 * `.npmrc (2)` are `server.key`, `tls.key`, `credentials.json`, `.verse8`,
 * `server.key` and `.npmrc`. A secret name is not escaped by a copy suffix.
 */
export function originalName(name: string): string {
  let s = name;
  for (;;) {
    const next = s.replace(COPY_SUFFIX_RE, "").replace(COPY_BEFORE_EXT_RE, "");
    if (next === s || next.length === 0) return s;
    s = next;
  }
}
/**
 * Install settings (and their copies): uploaded unless they hold a
 * login line, a client key or a client certificate (`key=`, `cert=`, or an
 * inline private key), or a URL with a login in it
 * (`https-proxy=http://user:pw@host`, `registry=https://user:pw@host/`).
 * A `ca=` line alone is a public CA certificate the install may need, so it
 * does not keep the file back.
 */
export const INSTALL_SETTING_FILES = new Set([".npmrc", ".yarnrc", ".yarnrc.yml"]);
const INSTALL_AUTH_RE = /(_authtoken|_auth\b|_password|\bpassword\b|npmauthtoken|npmauthident|npmalwaysauth|\busername\s*=|(^|[:\s])(key|cert)\s*=|:\/\/[^/\s]*@|-----BEGIN [A-Z ]*PRIVATE KEY)/im;
/** Said wherever these files are reported. */
const INSTALL_LEFT_OUT = "they hold a login, client key or client certificate line";

/** A name as Windows compares it: trailing dots and spaces are dropped. */
const winName = (n: string): string => n.toLowerCase().replace(/[. ]+$/, "") || n.toLowerCase();

/** Why a file of this name is always left out, or null when the name rules let it go up. Names compare in lower case. */
export function excludedFile(name: string): ExcludeReason | null {
  const n = winName(name);
  const o = originalName(n);
  // `.env`, `.env.local`, `.envrc`, `.env_local`, `.env.example`: all of them.
  if (n.startsWith(".env") || o.startsWith(".env")) return "secret";
  if (/^id_(rsa|dsa|ecdsa|ed25519)/.test(o)) return "secret";
  if (SECRET_FILE_NAMES.has(o) || SECRET_NAME_RE.test(o)) return "secret";
  const segs = o.split(".").slice(1);
  const last = segs.length > 0 ? segs[segs.length - 1] : "";
  if (SECRET_LAST_EXTS.has(last)) return "secret";
  if (segs.some((s) => SECRET_EXTS_ANYWHERE.has(s))) return "secret";
  // `env` / `key` before the last extension, in the shapes env and key files
  // take: followed by a deployment stage (`prod.env.local`,
  // `staging.env.production`, `api.env.dev`) or ending in a text extension
  // (`server.key.txt`) — unless the name ends like a game's own file
  // (`config.env.test.ts`, `api.key.dev.js`, `settings.env.local.ts`).
  // `level.env.yaml`, `piano.key.mid` and `door.key.dds` go up too.
  if (!SAFE_LAST_EXTS.has(last)) {
    for (let i = 0; i < segs.length - 1; i++) {
      if (SECRET_EXTS_WORDS.has(segs[i]) && (STAGE_WORDS.has(segs[i + 1]) || TEXT_LAST_EXTS.has(last))) return "secret";
    }
  }
  if (SYSTEM_FILE_NAMES.has(n)) return "system_file";
  if (n === ".eslintcache") return "cache";
  return null;
}

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/**
 * Why a folder of this name is left out whole, or null. A copy of a secret
 * or history folder (`.verse8.bak`, `.ssh copy`) counts as that folder.
 * Dependency folders are dependencyDir's to judge (it may look inside).
 */
export function excludedDir(name: string): ExcludeReason | null {
  const n = winName(name);
  if (hasOwn(UPLOAD_EXCLUDED_DIRS, n)) return UPLOAD_EXCLUDED_DIRS[n] === "dependencies" ? null : UPLOAD_EXCLUDED_DIRS[n];
  const o = originalName(n);
  const why = hasOwn(UPLOAD_EXCLUDED_DIRS, o) ? UPLOAD_EXCLUDED_DIRS[o] : null;
  return why === "secret" || why === "repository_history" ? why : null;
}

/** The folder holding the Verse8 login token and the upload record. */
function verse8ConfigDir(): string {
  return path.dirname(getConfigTokenPath());
}

function realOr(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

const caseless = process.platform === "win32" || process.platform === "darwin";
const samePath = (a: string, b: string): boolean => (caseless ? a.toLowerCase() === b.toLowerCase() : a === b);

/** Whether `child` is `parent` or inside it. */
function isInside(child: string, parent: string): boolean {
  const c = caseless ? child.toLowerCase() : child;
  const p = caseless ? parent.toLowerCase() : parent;
  const rel = path.relative(p, c);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * INV-18: Uploading a local folder sends only what the preview listed.
 * Why `sourceDir` may not be uploaded at all, or null. It is judged by its
 * real path (links, junctions and Windows short names resolved), every
 * component compared as Windows compares names: `<project>/.git`,
 * `<project>/.git./hooks`, a junction into `.git`, `~/.ssh`, the Verse8
 * config folder, the home folder, any folder above it, and a drive or
 * filesystem root are refused.
 */
export function refusedSource(sourceDir: string, home: string = os.homedir()): string | null {
  const real = realOr(sourceDir);
  for (const candidate of [path.resolve(sourceDir), real]) {
    // Each folder of the path with its parent's name, judged by the walk's
    // own rules; the outermost one found is named.
    let found: string | null = null;
    for (let dir = candidate; path.dirname(dir) !== dir; dir = path.dirname(dir)) {
      const p = path.basename(dir);
      const parent = path.basename(path.dirname(dir));
      const n = NEVER_SOURCE_DIRS.has(winName(p)) ? winName(p) : originalName(winName(p));
      if (NEVER_SOURCE_DIRS.has(n)) {
        found = `it is, or sits inside, a \`${p}\` folder, which holds ${UPLOAD_EXCLUDED_DIRS[n] === "repository_history" ? "repository history (and, in a clone, the token in its origin URL)" : "secret values"}`;
      } else if (CONFIG_PARENT_NAMES.has(originalName(winName(parent))) && CONFIG_SECRET_DIRS.has(n)) {
        // A tool's login folder under a `.config` or `Roaming` folder (copies
        // of either too: `.config.bak/gh`), and Windows' `AppData/Roaming/GitHub CLI`.
        found = `it is, or sits inside, the \`${parent}/${p}\` folder, which holds a tool's login`;
      } else if (neverCommitName(p)) {
        found = `it is, or sits inside, a \`${p}\` folder, which a checkpoint never commits`;
      } else if (dependencyDir(dir, p, parent)) {
        // Inside installed dependencies (`node_modules/some-lib`): not a game's own folder.
        found = `it is, or sits inside, a \`${p}\` folder of installed dependencies`;
      }
    }
    if (found) return found;
  }
  if (isInside(real, realOr(verse8ConfigDir()))) return "it is, or sits inside, the Verse8 config folder (the login token and the upload record)";
  // The config roots themselves: they hold many tools' logins side by side.
  const tail = real.split(/[\\/]+/).filter((x) => x.length > 0).map(winName);
  const last = tail[tail.length - 1] ?? "";
  const above = tail[tail.length - 2] ?? "";
  if (originalName(last) === ".config" || samePath(real, realOr(path.dirname(verse8ConfigDir())))) return "it is a config folder that holds many tools' logins";
  if (last === "appdata" || (above === "appdata" && ["roaming", "local", "locallow"].includes(last))) return "it is the AppData folder (or one of its roots), which holds many tools' logins";
  // A bare repository (`game.git`) is history, at the source or above it.
  // The climb stops at a checkout (a folder with a `.git` entry): a working
  // folder made with `git worktree add` inside a bare repository is a
  // checkout of its own, not the repository.
  for (let dir = real; ; ) {
    if (isBareRepository(dir)) return `it is, or sits inside, a bare git repository (${dir}), which is repository history`;
    try {
      fs.lstatSync(path.join(dir, ".git"));
      break;
    } catch {
      /* no checkout here: look further up */
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  if (path.parse(real).root.length > 0 && samePath(path.parse(real).root.replace(/[\\/]+$/, ""), real.replace(/[\\/]+$/, ""))) return "it is the root of a drive or filesystem";
  if (isInside(realOr(home), real)) return "it is the home folder, or a folder above it";
  return null;
}

// ── scanning the folder ──

interface Candidate {
  rel: string;
  abs: string;
  size: number;
  dev: bigint;
  ino: bigint;
  installSettings: boolean;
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
  /** The file contents, only when the scan was asked to keep them (the one that is sent). */
  lines: UploadLine[] | null;
  /** path, encoding, size, sha256 of each uploaded file, in upload order. */
  manifest: Array<[string, string, number, string]>;
  rawBytes: number;
  /** Bytes of the request body the file lines make (the header excluded). */
  lineBytes: number;
  excluded: Excluded[];
  gitignore: GitignoreSeen;
  /** Install-settings files left out because they hold a login, client key or client certificate line. */
  installSettingsLeftOut: string[];
}

const posixRel = (rel: string): string => rel.split(path.sep).join("/");
const isRegularFile = (p: string): boolean => {
  try {
    return fs.lstatSync(p).isFile();
  } catch {
    return false;
  }
};

// ── .gitignore ──
//
// The uploaded folder becomes a git repository on the server, so what git
// would not commit stays here: every .gitignore inside the folder is read,
// with git's rules (patterns relative to the file's own folder, `!`
// re-includes, `dir/` matches folders only, a deeper file's match wins over
// a shallower one's, nothing inside an ignored folder is looked at). The
// patterns are matched by util/gitignore.ts, not by git: git is never run
// on a folder from elsewhere, whose config could make it run programs
// (core.fsmonitor and the like). Where this differs from what git would
// commit: a file git already tracks stays in git even when a .gitignore
// matches it, but here it is left out (there is no index to ask); and the
// .gitignore files of folders above the uploaded one, the global excludes
// file and `.git/info/exclude` are not read: they are outside the folder,
// or inside the repository history that is not uploaded. A .gitignore that
// is a link is not followed, and is not read.

/** The .gitignore files the walk read, and the ones it did not. */
export interface GitignoreSeen {
  read: string[];
  notRead: Array<{ path: string; why: string }>;
  /** Read, but some lines were over the limits and not applied. */
  partial: Array<{ path: string; why: string }>;
}

interface GitignoreLevel {
  /** The folder the .gitignore is in, relative to the source folder (posix, "" at the top). */
  base: string;
  rules: GitignoreRule[];
}

const MAX_GITIGNORE_BYTES = 1024 * 1024;

/** The rules of `<dir>/.gitignore`, or null when there is none or it may not be read. */
function readGitignore(root: string, relDir: string, seen: GitignoreSeen): GitignoreLevel | null {
  const rel = relDir === "" ? ".gitignore" : `${posixRel(relDir)}/.gitignore`;
  const file = path.join(root, relDir, ".gitignore");
  let st: fs.BigIntStats;
  try {
    st = fs.lstatSync(file, { bigint: true });
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) {
    seen.notRead.push({ path: rel, why: "it is a link, and links are not followed" });
    return null;
  }
  if (!st.isFile() || st.size > BigInt(MAX_GITIGNORE_BYTES)) {
    seen.notRead.push({ path: rel, why: st.isFile() ? "it is over 1 MB" : "it is not a regular file" });
    return null;
  }
  // Read like an uploaded file: only if the file opened is still the one
  // examined, never through a link swapped in since.
  const bytes = readExamined({ rel, abs: file, size: Number(st.size), dev: st.dev, ino: st.ino, installSettings: false });
  if (bytes === null) {
    seen.notRead.push({ path: rel, why: "it could not be read as the file that was examined" });
    return null;
  }
  seen.read.push(rel);
  const rules = parseGitignore(bytes.toString("utf8"), caseless);
  if (rules.skipped > 0) {
    seen.partial.push({ path: rel, why: `${rules.skipped} line(s) over ${MAX_GITIGNORE_LINE} characters or past the first ${MAX_GITIGNORE_RULES} patterns were not applied` });
  }
  return { base: relDir === "" ? "" : posixRel(relDir), rules };
}

/**
 * Whether git would leave `relPosix` out under these .gitignore files
 * (shallowest first): each file that has a matching pattern decides, and a
 * deeper one decides last. `isDir`: match folder-only patterns too. The
 * path's folders are not judged here: the walk only gets here for a path
 * whose folders were all let in (a deeper .gitignore may have re-included
 * one, as `!gen/` under a top-level `gen/`).
 */
export function gitignored(levels: Array<{ base: string; rules: GitignoreRule[] }>, relPosix: string, isDir: boolean, budget?: GitignoreBudget): boolean {
  let out = false;
  for (const l of levels) {
    const sub = l.base === "" ? relPosix : relPosix.slice(l.base.length + 1);
    const t = matchGitignore(l.rules, sub, isDir, budget);
    if (t.ignored) out = true;
    else if (t.unignored) out = false;
  }
  return out;
}

/**
 * Every file under `root` that would be uploaded, and everything left out.
 * Nothing is read yet but .gitignore files. Links are lstat'ed, never
 * followed, and the walk stops at MAX_UPLOAD_FILES files or
 * MAX_UPLOAD_ENTRIES entries. The name rules decide first, so a file a
 * .gitignore re-includes with `!` is still left out when its name is a
 * secret one; then the .gitignore files.
 */
/** Matching steps the .gitignore files may take per walk (see GitignoreBudget). */
export const GITIGNORE_BUDGET = 1_000_000_000;
let gitignoreBudget = GITIGNORE_BUDGET;
/** Test-only: a smaller budget (null puts the default back). */
export function _setGitignoreBudgetForTests(n: number | null): void {
  gitignoreBudget = n ?? GITIGNORE_BUDGET;
}

function walk(root: string): { files: Candidate[]; excluded: Excluded[]; gitignore: GitignoreSeen } | OpFail {
  const files: Candidate[] = [];
  const excluded: Excluded[] = [];
  const gitignoreSeen: GitignoreSeen = { read: [], notRead: [], partial: [] };
  // Matching steps the .gitignore files may take for this whole walk: plenty
  // for any real project, bounded for a crafted one.
  const budget: GitignoreBudget = { left: gitignoreBudget };
  const levelsOf = new Map<string, GitignoreLevel[]>([["", []]]);
  const stack: string[] = [""];
  let config: fs.BigIntStats | null = null;
  try {
    config = fs.statSync(verse8ConfigDir(), { bigint: true });
  } catch {
    /* no config folder */
  }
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
    // The folder's real name at the top too (`~/.config` given as the source
    // is still a `.config` folder), and build output only next to a
    // package.json, at the top as anywhere else (a Unity WebGL export's
    // `Build/` is the game).
    const parentName = winName(path.basename(path.join(root, relDir)));
    const besidePackage = isRegularFile(path.join(root, relDir, "package.json"));
    const own = readGitignore(root, relDir, gitignoreSeen);
    const levels = own ? [...(levelsOf.get(relDir) ?? []), own] : (levelsOf.get(relDir) ?? []);
    levelsOf.delete(relDir);
    for (const name of names) {
      if (++seen > MAX_UPLOAD_ENTRIES) return tooMany(`${MAX_UPLOAD_ENTRIES} entries`);
      const rel = relDir === "" ? name : path.join(relDir, name);
      const abs = path.join(root, rel);
      const n = winName(name);
      let st: fs.BigIntStats;
      try {
        st = fs.lstatSync(abs, { bigint: true });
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
        let why = excludedDir(name);
        // Build output deeper down only next to a package.json; at the top
        // `dist`, `.next` and the like always, and `build` only with a
        // package.json (a Unity WebGL export's `Build/` is the game).
        if (why === "build_output" && !besidePackage && (relDir !== "" || n === "build")) why = null;
        // A `.secret` or `.deployed` folder, as the snapshot skips it: the same name rule as for files.
        if (!why) why = neverCommitName(name);
        if (!why && dependencyDir(abs, name, parentName)) why = "dependencies";
        if (!why && CONFIG_PARENT_NAMES.has(originalName(parentName)) && CONFIG_SECRET_DIRS.has(originalName(n))) why = "secret";
        if (!why && config && st.dev === config.dev && st.ino === config.ino) why = "secret";
        if (!why && isBareRepository(abs)) why = "repository_history";
        if (!why && gitignored(levels, posixRel(rel), true, budget)) why = "gitignore";
        if (why) excluded.push({ path: `${posixRel(rel)}/`, reason: why });
        else {
          stack.push(rel);
          levelsOf.set(rel, levels);
        }
        continue;
      }
      // `.git` as a file (a worktree or submodule pointer) is history too.
      let why: ExcludeReason | null = n === ".git" ? "repository_history" : excludedFile(name);
      // Local state a checkpoint never commits (`.secret`, `.deployed`), by the checkpoint's own list.
      if (!why) why = neverCommitName(name);
      // The original game's verse identity, at the top only, as agent8's fork does.
      if (!why && relDir === "" && ROOT_VERSE_IDENTITY_FILES.has(originalName(n))) why = "verse_identity";
      if (!why && originalName(parentName) === ".yarn" && YARN_GENERATED_FILES.has(originalName(n))) why = "cache";
      if (!why && gitignored(levels, posixRel(rel), false, budget)) why = "gitignore";
      if (why) {
        excluded.push({ path: posixRel(rel), reason: why });
        continue;
      }
      if (!st.isFile()) {
        excluded.push({ path: posixRel(rel), reason: "not_regular_file" });
        continue;
      }
      files.push({ rel: posixRel(rel), abs, size: Number(st.size), dev: st.dev, ino: st.ino, installSettings: INSTALL_SETTING_FILES.has(n) || INSTALL_SETTING_FILES.has(originalName(n)) });
      if (files.length > MAX_UPLOAD_FILES) return tooMany(`${MAX_UPLOAD_FILES} files`);
    }
  }
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { files, excluded, gitignore: gitignoreSeen };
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
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.dev !== c.dev || st.ino !== c.ino) return null;
    // At most the size that was examined: a file that reports a size it
    // does not have (a /proc file says 0 and streams without end) or that
    // grew since is not read on, and counts as unreadable.
    const want = c.size;
    const buf = Buffer.alloc(want + 1);
    let got = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, got, buf.length - got, null);
      if (n === 0) break;
      got += n;
      if (got > want) return null;
    }
    return got === want ? buf.subarray(0, got) : null;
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

/** Test-only: the bounded, same-file read, for a path and the size and identity it was examined with. */
export function _readExaminedForTests(abs: string, size: number): Buffer | null {
  const st = fs.lstatSync(abs, { bigint: true });
  return readExamined({ rel: path.basename(abs), abs, size, dev: st.dev, ino: st.ino, installSettings: false });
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
/** A size people read: B, KB or MB. */
export function size(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
const lineOf = (l: UploadLine): string => `${JSON.stringify(l)}\n`;
const headerOf = (title: string, projectRepo: string): string => `${JSON.stringify({ title, projectRepo })}\n`;

/**
 * The folder's upload: what is sent and what is left out. `keep` holds the
 * file contents for sending; without it only their hashes and sizes are
 * kept (a preview, or the first reading of a run).
 */
function scan(sourceDir: string, keep: boolean): Scanned | OpFail {
  // By name first: a secret or history folder is refused whether or not it
  // exists, and the same on a case-sensitive and a case-insensitive disk.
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
  // The walk and the plan use the real path, so a junction or short name
  // above it cannot make one folder look like two.
  const real = realOr(sourceDir);

  let walked: ReturnType<typeof walk>;
  try {
    walked = walk(real);
  } catch (e) {
    if (!(e instanceof GitignoreBudgetError)) throw e;
    return opFail("invalid_input", `Nothing was uploaded: ${real} holds .gitignore patterns that would take too long to apply to its files (crafted or unusually complex wildcards). Simplify the .gitignore files, or pass the game's own folder.`);
  }
  if ("ok" in walked) return walked;
  const { files, excluded } = walked;

  // Raw sizes first: the request is never smaller than the content it
  // carries, so a folder over the limit here is refused without reading it.
  const raw = files.reduce((n, f) => n + f.size, 0);
  if (raw >= MAX_UPLOAD_REQUEST_BYTES) return tooLarge(real, raw, files, excluded);

  const lines: UploadLine[] | null = keep ? [] : null;
  const manifest: Scanned["manifest"] = [];
  const installSettingsLeftOut: string[] = [];
  let rawBytes = 0;
  let lineBytes = 0;
  for (const f of files) {
    const bytes = readExamined(f);
    if (bytes === null) {
      excluded.push({ path: f.rel, reason: "unreadable" });
      continue;
    }
    if (f.installSettings && INSTALL_AUTH_RE.test(bytes.toString("utf8"))) {
      excluded.push({ path: f.rel, reason: "secret" });
      installSettingsLeftOut.push(f.rel);
      continue;
    }
    const line = toLine(f.rel, bytes);
    lines?.push(line);
    manifest.push([f.rel, line.encoding, bytes.length, sha256(bytes)]);
    rawBytes += bytes.length;
    lineBytes += Buffer.byteLength(lineOf(line), "utf8");
  }
  excluded.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { sourceDir: real, lines, manifest, rawBytes, lineBytes, excluded, gitignore: walked.gitignore, installSettingsLeftOut };
}

function tooLarge(sourceDir: string, bytes: number, files: Array<{ rel: string; size: number }>, excluded: Excluded[], request = false): OpFail {
  const largest = [...files].sort((a, b) => b.size - a.size).slice(0, 10).map((f) => ({ path: f.rel, bytes: f.size }));
  return opFail(
    "upload_too_large",
    `Nothing was uploaded: the ${request ? "request (base64 and JSON escaping included)" : "files"} from ${sourceDir} come to ${size(bytes)}, and an import must stay under ${size(MAX_UPLOAD_REQUEST_BYTES)} (the web import's limit). Show the largest files to the user; they can move large assets out of the folder, or upload them later with verse8_upload_asset.`,
    { bytes, limitBytes: MAX_UPLOAD_REQUEST_BYTES, largest, excludedCount: excluded.length },
  );
}

/**
 * GitLab's reserved project names (a project path that would clash with a
 * route under it). The backend escalates only on a duplicate name
 * (isDuplicateNameError), so one of these would fail the import.
 */
const GITLAB_RESERVED_PROJECT_NAMES = new Set(["-", "badges", "blame", "blob", "builds", "commits", "create", "create_dir", "edit", "environments", "files", "find_file", "new", "preview", "raw", "refs", "tree", "update", "upload", "wikis"]);

const slugOf = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60).replace(/-$/, "");

/**
 * The repository name the web import makes from a title (agent8 Chat.ready
 * projectRepoFor), cut to 60 characters. A title with no ASCII letter or
 * digit (a Korean title) takes the folder's name instead of the web's
 * "project", and a GitLab reserved name gets `-game`. A name the account
 * already uses gets a suffix from the backend.
 */
export function projectRepoFor(title: string, folderName = ""): string {
  const slug = slugOf(title) || slugOf(folderName) || "project";
  return GITLAB_RESERVED_PROJECT_NAMES.has(slug) ? `${slug}-game` : slug;
}

/** The request body: a header line, then one line per file, in one buffer. */
function requestBody(title: string, projectRepo: string, s: Scanned): Buffer {
  const head = headerOf(title, projectRepo);
  const out = Buffer.allocUnsafe(Buffer.byteLength(head, "utf8") + s.lineBytes);
  let at = out.write(head, 0, "utf8");
  for (const l of s.lines ?? []) at += out.write(lineOf(l), at, "utf8");
  return out;
}

const requestBytesOf = (title: string, projectRepo: string, s: Scanned): number => Buffer.byteLength(headerOf(title, projectRepo), "utf8") + s.lineBytes;

// ── is it already a Verse8 project? (no program is run in the folder) ──

/** The gitlab.verse8.io project path of an origin URL, never the URL (it can hold a token). */
function verse8PathOf(url: string): string | null {
  let host = "";
  let p = "";
  const ssh = /^[^@\s]+@([^:\s]+):(.+)$/.exec(url);
  if (ssh) {
    host = ssh[1];
    p = ssh[2];
  } else {
    try {
      const u = new URL(url);
      host = u.hostname;
      p = u.pathname;
    } catch {
      return null;
    }
  }
  if (host.toLowerCase() !== "gitlab.verse8.io") return null;
  const clean = p.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  return /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+$/.test(clean) ? clean : null;
}

/** The origin of `<dir>/.git/config`, read as a file: `.git` and the config must be a real folder and a regular file, never links. */
function originOf(dir: string): string | null {
  try {
    if (!fs.lstatSync(path.join(dir, ".git")).isDirectory()) return null;
    const cfg = path.join(dir, ".git", "config");
    if (!fs.lstatSync(cfg).isFile()) return null;
    let inOrigin = false;
    for (const line of fs.readFileSync(cfg, "utf8").split(/\r?\n/)) {
      const section = /^\s*\[(.+?)\]\s*$/.exec(line);
      if (section) {
        inOrigin = /^remote\s+"origin"$/i.test(section[1].trim());
        continue;
      }
      const kv = inOrigin ? /^\s*url\s*=\s*(.+?)\s*$/i.exec(line) : null;
      if (kv) return verse8PathOf(kv[1].replace(/^"|"$/g, ""));
    }
  } catch {
    /* not a readable clone */
  }
  return null;
}

/**
 * Whether the folder is a Verse8 project or inside one, in words, or null.
 * Looks for `.verse8/` or a gitlab.verse8.io origin in `.git/config` in the
 * folder and every folder above it. git is not run: a folder from
 * elsewhere could carry its own `git` program or config.
 */
export function verse8ProjectOf(sourceDir: string): string | null {
  for (let dir = sourceDir; ; ) {
    const project = originOf(dir);
    let marker = false;
    try {
      marker = fs.lstatSync(path.join(dir, ".verse8")).isDirectory();
    } catch {
      /* none */
    }
    if (project || marker) {
      const what = project ? `${project}` : "it has a .verse8 folder";
      return samePath(dir, sourceDir) ? `is a Verse8 project: ${what}` : `is inside the Verse8 project at ${dir}: ${what}`;
    }
    // A worktree or submodule: `.git` is a file naming the real git folder.
    // That folder is not followed; the folder may still be a Verse8 clone.
    let gitFile = false;
    try {
      gitFile = fs.lstatSync(path.join(dir, ".git")).isFile();
    } catch {
      /* none */
    }
    if (gitFile) {
      const where = samePath(dir, sourceDir) ? "has" : `is inside ${dir}, which has`;
      return `${where} a .git file (a git worktree or submodule), so whether it belongs to a Verse8 project was not checked; it may have nothing to do with Verse8`;
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

// ── the upload record: one plan, at most one project ──
//
// A run sends a request that creates a project on the server, so running
// the same plan twice would make two. ${XDG_CONFIG_HOME:-~/.config}/verse8/
// uploads.json holds:
//
//   folders   for each folder + title + backend, how many runs were ever
//             claimed. It is a preview's attempt number, part of its plan,
//             and it never goes down except when a run is withdrawn because
//             nothing was created — so a planId never comes back, even
//             after old entries are dropped.
//   attempts  each run: its planId, folder, login (a hash of the token,
//             never the token), status and project.
//
// Right before the request goes out, under the lock file and after the host
// was checked for a cancelled call, the record is read again and the run
// claimed as `sending` (with the process that sends it). It is not claimed
// — nothing is sent — when the planId is already there, another run of the
// same folder and title is being sent, or the folder's count moved since the
// preview. The answer turns it into `created` (with the project) or removes
// it (nothing was created). Any other end leaves the outcome unknown: a
// project may exist. For a planId:
//
//   created   it returns that project; nothing is sent.
//   sending   upload_in_flight while the process sending it is alive and
//             within the upload timeout; otherwise it counts as unknown.
//   unknown   refused (upload_outcome_unknown). A fresh preview says so,
//             and its planId is new.
//
// A record that cannot be read, locked or written stops the run with
// nothing sent; a damaged one is never overwritten. `sending` and `unknown`
// entries are kept; `created` ones are dropped after RECORD_KEEP_MS, while
// their folder's count stays.

export const UPLOAD_RECORD_FILE = "uploads.json";
const RECORD_KEEP_MS = 90 * 24 * 60 * 60 * 1000;
/** A lock older than this is a crashed holder's. The work under it takes milliseconds. */
const LOCK_STALE_MS = 10_000;
/** Waiting for the lock outlasts a stale one, so a crashed holder never stops a run. */
const LOCK_WAIT_MS = LOCK_STALE_MS + 2_000;
/** A `sending` entry of another process older than this is not being sent any more. */
const SENDING_STALE_MS = UPLOAD_TIMEOUT_MS + 60_000;

type AttemptStatus = "sending" | "created" | "unknown";
interface Attempt {
  planId: string;
  /** Its attempt number in its folder's count. */
  n: number;
  status: AttemptStatus;
  at: string;
  /** Folder + title + backend (not the login, not the files). */
  folder: string;
  /** Hash of the login token. */
  account: string;
  owner?: { pid: number; id: string };
  project?: { id: number | string; path: string; name?: string };
  commitId?: string;
  detail?: string;
}
interface RecordFile {
  folders: Record<string, number>;
  attempts: Attempt[];
}

const PROCESS_ID = randomBytes(8).toString("hex");

export function uploadRecordPath(): string {
  return path.join(verse8ConfigDir(), UPLOAD_RECORD_FILE);
}

class RecordError extends Error {}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const TRANSIENT = new Set(["EBUSY", "EPERM", "EACCES", "EAGAIN"]);

type RecordReader = (file: string) => string;
const readRecordFile: RecordReader = (file) => fs.readFileSync(file, "utf8");
let recordReader: RecordReader = readRecordFile;
/** Test-only: read the record through `reader` (null puts the file read back). */
export function _setRecordReaderForTests(reader: RecordReader | null): void {
  recordReader = reader ?? readRecordFile;
}

/** The record. Missing is empty; a passing read error is tried again; anything else is an error, never "empty". */
async function readRecords(): Promise<RecordFile> {
  let raw = "";
  for (let i = 0; ; i++) {
    try {
      raw = recordReader(uploadRecordPath());
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (code === "ENOENT") return { folders: {}, attempts: [] };
      if (TRANSIENT.has(code) && i < 4) {
        await sleep(50);
        continue;
      }
      if (code === "EACCES" || code === "EPERM") {
        throw new RecordError(`is not readable by this user (${code}, still after retries): fix its permissions or move it aside`);
      }
      throw new RecordError(`could not be read just now (${code || safeErrorHint(e)}; another program may hold it). Try again in a moment`);
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const r = parsed as Partial<RecordFile> | null;
  if (!r || typeof r !== "object" || Array.isArray(r) || !Array.isArray(r.attempts) || !r.folders || typeof r.folders !== "object") {
    throw new RecordError("is damaged (not a record this version wrote). Move it aside, then check the user's projects on the Verse8 web for uploads it may have recorded");
  }
  return r as RecordFile;
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Take the lock file (it holds the holder's pid); a crashed holder's lock is cleared at once. */
async function takeLock(lock: string): Promise<number> {
  const start = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(lock, "wx", 0o600);
      try {
        fs.writeSync(fd, `${process.pid} ${os.hostname()}\n`);
      } catch {
        /* the pid is a hint; the file is the lock */
      }
      return fd;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new RecordError(`lock ${lock} could not be taken (${safeErrorHint(e)})`);
    }
    let before: fs.Stats | null = null;
    try {
      before = fs.lstatSync(lock);
    } catch {
      continue; // released meanwhile
    }
    let holder = NaN;
    let host = "";
    try {
      const [pid, h] = fs.readFileSync(lock, "utf8").trim().split(/\s+/);
      holder = Number.parseInt(pid, 10);
      host = h ?? "";
    } catch {
      /* unreadable: judged by its age */
    }
    // A pid means something only on the machine (and pid namespace) that
    // wrote it: a lock from another host or container is judged by its age.
    const dead = Number.isInteger(holder) && host === os.hostname() && holder !== process.pid && !pidAlive(holder);
    if (dead || Date.now() - before.mtimeMs > LOCK_STALE_MS) {
      let cleared = false;
      try {
        const now = fs.lstatSync(lock);
        // Only the lock that was judged: another process may have taken a new one.
        if (now.ino === before.ino && now.mtimeMs === before.mtimeMs) {
          fs.unlinkSync(lock);
          cleared = true;
        }
      } catch {
        /* gone, or not ours to remove: wait like for a live one */
      }
      if (cleared) continue;
    }
    if (Date.now() - start > LOCK_WAIT_MS) throw new RecordError(`is locked by another process (${lock}, pid ${Number.isNaN(holder) ? "unknown" : holder})`);
    await sleep(20);
  }
}

/**
 * Read, change and write the record under the lock file. `onWritten` runs
 * right after the write, before anything else of this process can run.
 */
async function updateRecords<T>(change: (all: RecordFile) => T, onWritten?: (out: T) => void): Promise<T> {
  const file = uploadRecordPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  } catch (e) {
    throw new RecordError(`folder could not be made (${safeErrorHint(e)})`);
  }
  const lock = `${file}.lock`;
  const fd = await takeLock(lock);
  try {
    const all = await readRecords();
    const out = change(all);
    const now = Date.now();
    all.attempts = all.attempts.filter((a) => !(a.status === "created" && now - Date.parse(a.at) > RECORD_KEEP_MS));
    atomicWriteFileSync(file, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
    onWritten?.(out);
    return out;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* closed */
    }
    try {
      fs.unlinkSync(lock);
    } catch {
      /* cleared as stale later */
    }
  }
}

/** planIds this process is sending now. */
const inFlight = new Set<string>();

/** Test-only helper to reset process-local state between cases (a restarted server). */
export function _resetUploadProjectStateForTests(): void {
  inFlight.clear();
}

/** A `sending` attempt that nobody is sending any more is unknown. */
function statusOf(a: Attempt): AttemptStatus {
  if (a.status !== "sending") return a.status;
  if (a.owner?.id === PROCESS_ID) return inFlight.has(a.planId) ? "sending" : "unknown";
  if (!a.owner || Date.now() - Date.parse(a.at) > SENDING_STALE_MS) return "unknown";
  return pidAlive(a.owner.pid) ? "sending" : "unknown";
}

// ── the plan ──

function planOf(s: Scanned, title: string, projectRepo: string, account: string, attempt: number, verse8Project: string | null, earlier: string[]): Plan {
  return {
    op: "verse8_upload_project.upload",
    target: { sourceDir: s.sourceDir, backend: getAgent8BackendBaseUrl(), account, attempt },
    body: { title, projectRepo, files: s.manifest },
    // Only what is sent, and what the prompt says. What is left out is
    // shown in the preview but not bound: a new `.env` or cache file does
    // not change the request.
    state: {
      fileCount: s.manifest.length,
      rawBytes: s.rawBytes,
      verse8Project,
      gitignoreApplied: s.gitignore.read.length > 0,
      earlier,
    },
  };
}

/** The same folder, title and backend, whatever the files and the login. */
function folderKey(sourceDir: string, title: string): string {
  return sha256(JSON.stringify([caseless ? sourceDir.toLowerCase() : sourceDir, getAgent8BackendBaseUrl(), title]));
}

/** Earlier runs of the same folder and title, in words, for the preview and the prompt. */
function earlierOf(attempts: Attempt[]): string[] {
  return attempts.map((a) => {
    const st = statusOf(a);
    return st === "created" ? `created ${a.project?.path ?? "a project"} at ${a.at}` : st === "sending" ? `being sent now (started ${a.at})` : `unknown outcome at ${a.at} (a project may exist)`;
  });
}

// ── result shapes ──

export type UploadProjectResult = { ok: true; [k: string]: unknown } | OpFail;

const OPEN_NEXT = "verse8_open_project";

/**
 * Where to clone the new project: next to the uploaded folder, when no
 * folder of the project's name is there. Otherwise no args — verse8_open_project
 * would default to the server's cwd, which may be the uploaded folder — and
 * the hint asks for a parent folder outside it.
 */
function nextStep(sourceDir: string, projectPath: string): Record<string, unknown> {
  const slug = projectPath.split("/").pop() ?? projectPath;
  const parent = path.dirname(sourceDir);
  const free = !fs.existsSync(path.join(parent, slug)) && !isInside(parent, sourceDir);
  return free
    ? {
        tool: OPEN_NEXT,
        args: { project: projectPath, targetDir: parent },
        hint: `To keep working on it here, call ${OPEN_NEXT} with these args: it clones the new project into ${path.join(parent, slug)} and attaches it. The uploaded folder (${sourceDir}) is not changed and is not a Verse8 project folder; tell the user to work in the clone from now on.`,
      }
    : {
        tool: OPEN_NEXT,
        hint: `To keep working on it here, ask the user for a parent folder that is not ${sourceDir} nor inside it and holds no folder named ${slug} (${path.join(parent, slug)} is taken), then call ${OPEN_NEXT} with {project: ${JSON.stringify(projectPath)}, targetDir: <that folder>}. Do not leave targetDir out: it defaults to the server's working folder, which may be the uploaded one. The uploaded folder is not changed and is not a Verse8 project folder.`,
      };
}

function created(sourceDir: string, a: Pick<Attempt, "at" | "project" | "commitId">, already: boolean): UploadProjectResult {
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

function excludedView(excluded: Excluded[]) {
  const byReason: Partial<Record<ExcludeReason, number>> = {};
  for (const e of excluded) byReason[e.reason] = (byReason[e.reason] ?? 0) + 1;
  return {
    count: excluded.length,
    byReason,
    reasons: Object.fromEntries(Object.keys(byReason).map((r) => [r, REASON_TEXT[r as ExcludeReason]])),
    list: excluded.slice(0, MAX_LISTED_EXCLUDED),
    ...(excluded.length > MAX_LISTED_EXCLUDED ? { notListed: excluded.length - MAX_LISTED_EXCLUDED } : {}),
    note: "Left out: what the folder's .gitignore files leave out (git's pattern rules, with two differences: a file git already tracks is left out too when a pattern matches it, and .gitignore files in folders above this one are not read), and always, whatever the arguments and even when a .gitignore re-includes it: files and folders with known secret names, install settings that hold a login, client key or client certificate line, dependencies, build output, repository history, caches and links.",
  };
}

function preview(s: Scanned, title: string, projectRepo: string, requestBytes: number) {
  const largest = s.manifest
    .map(([p, , bytes]) => ({ path: p, bytes }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 10);
  const view = excludedView(s.excluded);
  const summary = `${s.manifest.length} files, ${size(s.rawBytes)} (request ${size(requestBytes)} of the ${size(MAX_UPLOAD_REQUEST_BYTES)} limit)`;
  return {
    action: "upload",
    sourceDir: s.sourceDir,
    title,
    projectRepo,
    changes: [
      `Creates a new Verse8 project "${title}" with ${summary}`,
      `Leaves out ${s.excluded.length} item(s): ${Object.entries(view.byReason).map(([r, n]) => `${n} ${r}`).join(", ") || "none"} (see excluded)`,
    ],
    files: {
      count: s.manifest.length,
      bytes: s.rawBytes,
      requestBytes,
      limitBytes: MAX_UPLOAD_REQUEST_BYTES,
      summary,
      largest,
      list: s.manifest.slice(0, MAX_LISTED).map(([p]) => p),
      ...(s.manifest.length > MAX_LISTED ? { notListed: s.manifest.length - MAX_LISTED } : {}),
    },
    excluded: view,
    gitignore: { read: s.gitignore.read, ...(s.gitignore.notRead.length > 0 ? { notRead: s.gitignore.notRead } : {}), ...(s.gitignore.partial.length > 0 ? { partial: s.gitignore.partial } : {}) },
    creates: "A NEW Verse8 project owned by the logged-in account, with these files as its first commit on develop. The backend checks that the account has credit; the import does not spend any. The local folder is not changed.",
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
    return opFail("insufficient_credits", `Nothing was uploaded: the backend refused for lack of credit (HTTP ${status}: ${message}). Show this to the user; the backend admits an import only while the account has credit (it does not spend any).`, { status });
  }
  if (status === 403) return opFail("forbidden", `Nothing was uploaded: HTTP 403 ${message}. Show this message to the user.`, { status });
  if (status === 413) return opFail("upload_too_large", `Nothing was uploaded: the server refused the request as too large (HTTP 413 ${message}). Make the folder smaller and preview again.`, { status });
  if (status >= 300 && status < 400) return opFail("upload_failed", `Nothing was uploaded: the backend answered with a redirect (HTTP ${status}), which is not followed with the folder's files. Try again later.`, { status });
  if (status === 503) return opFail("upstream_error", `Nothing was uploaded: HTTP 503 ${message}. Try again later.`, { status });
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
  if (status === 503) return err === "gitlab service is not enabled";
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
  const forget = async (f: OpFail): Promise<OpFail> => {
    try {
      await updateRecords((all) => {
        const a = all.attempts.find((x) => x.planId === id);
        all.attempts = all.attempts.filter((x) => x.planId !== id);
        // Withdrawn: nothing was created, so the same planId may run again.
        if (a && all.folders[a.folder] === a.n + 1) all.folders[a.folder] = a.n;
      });
    } catch {
      /* left as `sending`: once this process stops sending it reads as unknown, which only asks the user to check */
    }
    return f;
  };
  /** Whether the change was written; tried a few times, since the project exists either way. */
  const settle = async (change: Partial<Attempt>): Promise<boolean> => {
    for (let i = 0; i < 3; i++) {
      try {
        await updateRecords((all) => {
          const a = all.attempts.find((x) => x.planId === id);
          if (a) Object.assign(a, change);
        });
        return true;
      } catch {
        await sleep(100);
      }
    }
    return false;
  };
  const unknown = async (detail: string): Promise<OpFail> => {
    await settle({ status: "unknown", detail });
    return opFail(
      "upload_outcome_unknown",
      `The upload was sent but its outcome is unknown (${detail}): the project may have been created. Ask the user to check their projects on the Verse8 web before anything else. Do not call again with this planId (it is refused); a new preview says what happened and asks again.`,
    );
  };
  try {
    // Made before the request: a failure here sends nothing.
    let init: RequestInit;
    try {
      init = {
        method: "POST",
        headers: new Headers({ "Content-Type": "application/x-ndjson", Authorization: `Bearer ${token}` }),
        // A Buffer is a Uint8Array, which fetch takes as it is (no copy).
        body: requestBody(title, projectRepo, s) as unknown as Uint8Array<ArrayBuffer>,
        // Never re-send the folder to wherever a 3xx points.
        redirect: "manual",
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      };
    } catch (e) {
      return await forget(opFail("upload_failed", `Nothing was uploaded: the request could not be made (${safeErrorHint(e)}).`));
    }
    let res: Response;
    try {
      res = await fetch(`${getAgent8BackendBaseUrl()}${UPLOAD_ROUTE}`, init);
    } catch (e) {
      const code = causeCode(e);
      if (code && BEFORE_CONNECT.has(code)) {
        return await forget(opFail("upstream_unreachable", `Nothing was uploaded: the backend could not be reached (${code}), so nothing was sent. The same planId can be run again once it is reachable.`));
      }
      return await unknown(safeErrorHint(e));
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
        return await unknown(`HTTP ${res.status} without a project in the answer: ${redactHead(raw ?? "(unreadable)", 200)}`);
      }
      const done = {
        status: "created" as const,
        at: new Date().toISOString(),
        project: { id: p.id, path: p.path, ...(typeof p.name === "string" ? { name: p.name } : {}) },
        ...(data?.commit?.id !== undefined ? { commitId: String(data.commit.id) } : {}),
      };
      const kept = await settle(done);
      return {
        ...created(s.sourceDir, done, false),
        title,
        files: { count: s.manifest.length, bytes: s.rawBytes },
        ...(kept
          ? {}
          : { warnings: [`The project was created, but the upload record ${uploadRecordPath()} could not be updated: calling again with this planId reports an unknown outcome instead of this project. Note ${p.path} for the user.`] }),
      };
    }
    if (nothingCreated(res.status, raw)) return await forget(refusedBeforeCreate(res.status, raw ?? "", where));
    return await unknown(`HTTP ${res.status}: ${redactHead(raw ?? "(the answer could not be read)", 200)}`);
  } finally {
    inFlight.delete(id);
  }
}

/** The folder `sourceDir` names. Only `~` and `~/…` mean the home folder; `~name` is a relative name. */
export function resolveSourceDir(sourceDir: string, cwd: string, home: string = os.homedir()): string {
  if (sourceDir === "~" || sourceDir.startsWith("~/") || sourceDir.startsWith("~\\")) return path.join(home, sourceDir.slice(1));
  return path.resolve(cwd, sourceDir);
}

function scanned(input: UploadProjectInput, cwd: string, keep: boolean): { s: Scanned; projectRepo: string } | OpFail {
  const sourceDir = resolveSourceDir(input.sourceDir, cwd);
  const s = scan(sourceDir, keep);
  if ("ok" in s) return s;
  if (s.manifest.length === 0) {
    return opFail("nothing_to_upload", `Nothing was uploaded: no file of ${sourceDir} would be uploaded (${s.excluded.length} left out — see excluded).`, {
      excluded: excludedView(s.excluded),
    });
  }
  return { s, projectRepo: projectRepoFor(input.title, path.basename(s.sourceDir)) };
}

const recordFail = (e: unknown): OpFail =>
  opFail(
    "upload_failed",
    `Nothing was uploaded: the upload record ${uploadRecordPath()} ${e instanceof RecordError ? e.message : `failed (${safeErrorHint(e)})`}. Without it a repeated call could create a second project.`,
  );

const cancelled = (): OpFail =>
  opFail("confirm_unavailable", "Nothing was sent: the host cancelled this tool call after the confirmation, so the answer was not used. Raise the host's tool timeout for this server and run it again with the same planId.");

export async function runUploadProject(input: UploadProjectInput, cwd: string = process.cwd(), host?: ConfirmHost): Promise<UploadProjectResult> {
  const auth = resolveToken(cwd);
  if (!auth.token) return opFail("not_logged_in", LOGIN_HINT);
  const token = auth.token;
  const account = sha256(`verse8-account\n${token}`).slice(0, 16);
  const title = input.title;
  const resolved = resolveSourceDir(input.sourceDir, cwd);
  const folder = folderKey(realOr(resolved), title);

  let records: RecordFile;
  try {
    records = await readRecords();
  } catch (e) {
    return recordFail(e);
  }

  // INV-18: one plan creates at most one project. A planId already in the
  // record is answered from it, before the folder is read — but only for
  // the folder, title and login it was made for.
  if (input.planId !== undefined) {
    const found = records.attempts.find((a) => a.planId === input.planId);
    if (found) {
      if (found.folder !== folder || found.account !== account) {
        return opFail("plan_mismatch", "Nothing was sent: this planId belongs to another folder, title or login. Preview again (no planId) with these arguments.");
      }
      return recorded(realOr(resolved), found);
    }
  }

  const first = scanned(input, cwd, false);
  if ("ok" in first) return first;
  const { s, projectRepo } = first;
  const attempt = records.folders[folder] ?? 0;
  const earlierAttempts = records.attempts.filter((a) => a.folder === folder);
  const earlier = earlierOf(earlierAttempts);
  const verse8Project = verse8ProjectOf(s.sourceDir);

  const plan = planOf(s, title, projectRepo, account, attempt, verse8Project, earlier);
  const requestBytes = requestBytesOf(title, projectRepo, s);
  if (requestBytes >= MAX_UPLOAD_REQUEST_BYTES) {
    return tooLarge(s.sourceDir, requestBytes, s.manifest.map(([rel, , bytes]) => ({ rel, size: bytes })), s.excluded, true);
  }

  const warnings: string[] = [];
  const done = earlierAttempts.find((a) => a.status === "created" && a.project);
  if (done) warnings.push(`This folder with this title was already uploaded at ${done.at} as ${done.project?.path}. Running this plan creates ANOTHER project; to open the existing one use ${OPEN_NEXT}.`);
  if (earlierAttempts.some((a) => statusOf(a) === "sending")) warnings.push("An upload of this folder with this title is being sent now. Wait for it to finish before running this plan.");
  if (earlierAttempts.some((a) => statusOf(a) === "unknown")) warnings.push("An earlier upload of this folder with this title has an unknown outcome, so a project may already exist. Ask the user to check their projects on the Verse8 web before running this plan.");
  if (verse8Project) {
    warnings.push(
      !verse8Project.includes("was not checked")
        ? `This folder ${verse8Project}. Uploading it makes a separate copy; to save or publish that project use verse8_checkpoint / verse8_deploy instead.`
        : `This folder ${verse8Project}. Only if it is a clone of a Verse8 project does uploading make a separate copy of it; ask the user if unsure.`,
    );
  }
  if (s.gitignore.read.length === 0 && s.gitignore.notRead.length === 0) {
    warnings.push("This folder has no .gitignore, so only the name rules were applied (dependencies, build output, history, caches and files with known secret names). Check the file list for anything else that should not go up.");
  } else if (s.gitignore.read.length === 0) {
    warnings.push("No .gitignore of this folder was applied (see the next warnings), so only the name rules were. Check the file list for anything else that should not go up.");
  }
  for (const g of s.gitignore.notRead) warnings.push(`${g.path} was not read (${g.why}), so its patterns were not applied.`);
  for (const g of s.gitignore.partial) warnings.push(`${g.path} was applied only in part: ${g.why}. Check the file list for files its other lines would leave out.`);
  if (s.installSettingsLeftOut.length > 0) {
    warnings.push(`Install settings left out because ${INSTALL_LEFT_OUT}: ${s.installSettingsLeftOut.join(", ")}. The project's install may behave differently without them; the user can add the settings again without those lines.`);
  }

  const shown = {
    ...preview(s, title, projectRepo, requestBytes),
    ...(done ? { alreadyUploaded: { projectPath: done.project?.path, at: done.at } } : {}),
    ...(earlierAttempts.length > 0 ? { earlierAttempts: earlierAttempts.map((a) => ({ at: a.at, status: statusOf(a), ...(a.project ? { projectPath: a.project.path } : {}), ...(a.detail ? { detail: a.detail } : {}) })) } : {}),
    ...(s.installSettingsLeftOut.length > 0 ? { installSettingsLeftOut: s.installSettingsLeftOut } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };

  // The reading the confirmation was checked against is the one that is
  // sent, and the only one that holds the file contents.
  let confirmed: Scanned | undefined;
  const reread = async (): Promise<Plan | OpFail> => {
    const again = scanned(input, cwd, true);
    if ("ok" in again) return again;
    confirmed = again.s;
    let now: RecordFile;
    try {
      now = await readRecords();
    } catch (e) {
      return { ...recordFail(e), rereadFailed: true };
    }
    return planOf(again.s, title, again.projectRepo, account, attempt, verse8ProjectOf(again.s.sourceDir), earlierOf(now.attempts.filter((a) => a.folder === folder)));
  };
  const gate = await planGate(plan, input.planId, shown, host, reread);
  if (!isApproved(gate)) return gate as UploadProjectResult;
  const id = input.planId as string;

  // A call the host gave up on while the files were read again must not send.
  await new Promise<void>((r) => setImmediate(r));
  if (isCancelledNow(host)) return cancelled();

  let final = confirmed;
  if (!final) {
    const again = scanned(input, cwd, true);
    if ("ok" in again) return again;
    final = again.s;
  }
  const check = checkPlan(planOf(final, title, projectRepo, account, attempt, verse8Project, earlier), id);
  if (!isApproved(check)) return check;
  const sendThis = final;

  // INV-18: one plan creates at most one project. Claimed under the record
  // lock, from a fresh read: a second call with this planId (a parallel
  // call, or a retry sent while this one's prompt was open) finds it and
  // does not send.
  let claim: UploadProjectResult | null;
  try {
    claim = await updateRecords(
      (all) => {
        if (isCancelledNow(host)) return cancelled();
        // The login is read again: one changed while the prompt was open
        // (logged out, or in as someone else) is not the one the user confirmed for.
        if (resolveToken(cwd).token !== token) {
          return opFail("plan_mismatch", "Nothing was sent: the Verse8 login changed while the confirmation was open. Preview again (no planId) so the user confirms the upload for the current login.");
        }
        const found = all.attempts.find((a) => a.planId === id);
        if (found) return recorded(sendThis.sourceDir, found);
        const sending = all.attempts.find((a) => a.folder === folder && statusOf(a) === "sending");
        if (sending) {
          return opFail("upload_in_flight", `Nothing was sent: an upload of this folder with this title is being sent now (started ${sending.at}). Wait for it to finish, then preview again.`);
        }
        if ((all.folders[folder] ?? 0) !== attempt) {
          return opFail("plan_mismatch", "Nothing was sent: another upload of this folder with this title was recorded since the preview. Preview again (no planId) and show its warnings to the user.");
        }
        all.attempts.push({ planId: id, n: attempt, status: "sending", at: new Date().toISOString(), folder, account, owner: { pid: process.pid, id: PROCESS_ID } });
        all.folders[folder] = attempt + 1;
        return null;
      },
      // Right after the write, before anything else of this process runs.
      (out) => {
        if (out === null) inFlight.add(id);
      },
    );
  } catch (e) {
    return recordFail(e);
  }
  if (claim) return claim;
  return send(sendThis, title, projectRepo, id, token, auth);
}

/** What the call log keeps of a call: the stage and the error code, never paths or file names. */
export function uploadLogSummary(result: unknown): { stage: string; error?: string } {
  const r = (result ?? {}) as { ok?: unknown; dryRun?: unknown; alreadyUploaded?: unknown; error?: unknown };
  if (r.ok === true && r.dryRun === true) return { stage: "preview" };
  if (r.ok === true && r.alreadyUploaded === true) return { stage: "already_uploaded" };
  if (r.ok === true) return { stage: "created" };
  return { stage: "refused", ...(typeof r.error === "string" ? { error: r.error } : {}) };
}
