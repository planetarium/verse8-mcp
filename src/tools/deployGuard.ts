import * as fs from "node:fs";
import * as path from "node:path";
import dotenv from "dotenv";
import { AGENT8_LOCK_FILE as LOCK_FILE, ENV_FILE, MERGE_CONFLICT, hasMergeConflict } from "../context/envFile.js";
import { DEPLOY_CLI_PACKAGE, DEPLOY_CLI_VERSION, isInsideDir, locateDeployCli } from "../util/deployCli.js";
import { parseOverrideHost } from "../util/hostAllowlist.js";
import { projectWriter } from "../util/projectWrite.js";

/**
 * Checks on the project files `@agent8/deploy` trusts, made before
 * verse8_preview or verse8_deploy hands it the login token.
 *
 * The CLI gets the token as `V8_ACCESS_TOKEN` and sends it as a Bearer
 * header to its upload endpoint, and it rewrites `<cwd>/.deployed` after
 * every upload. Both come from the project folder, which may be a clone of
 * somebody else's repo:
 *
 *   - the endpoint is `.env`'s VITE_AGENT8_REMOTE_URL and nothing else — no
 *     flag, no `process.env`, not `.agent8.lock`, not `.env.local`, no
 *     variable expansion (checked against `@agent8/deploy` 1.5.6:
 *     `bin/resolve-config.js` reads it with `dotenv.parse` of `<cwd>/.env`,
 *     and `bin/agent8.js` falls back to its built-in default when the value
 *     is empty). The CLI is fixed at that version (`util/deployCli.ts`);
 *   - the verse and account come from flags, else `.agent8.lock`, else
 *     `.env`;
 *   - with `--preview` / `--prod` the CLI writes two files in its folder,
 *     both with plain `fs` calls that follow a link: `.deployed` after the
 *     upload, and an empty `.env` when none exists.
 *
 * Each of these files is read twice: here, by the MCP server, and a moment
 * later by the CLI, a process of its own whose working directory is the
 * project. A link can lead the two to different files — on Linux a link
 * through `/proc/self/cwd` follows the working directory of whoever opens
 * it — so a check that reads through one says nothing about what the CLI
 * will read. `.env` and `.agent8.lock` therefore have to be regular files,
 * as `.deployed` has to be, and `.env` is parsed with the `dotenv` package
 * the CLI itself loads rather than with a parser of our own.
 *
 * The CLI itself is verse8-mcp's own copy at one exact version, never a
 * package in the project folder (`deployCliProblem`).
 *
 * These checks run before the CLI starts. The CLI still evaluates the
 * project's server.js in the process that holds the token, so project code
 * can read it from the environment: what is stopped here is a token
 * redirected, or a file overwritten, by the project files alone, and a
 * project package standing in for the CLI.
 */

export const REMOTE_URL_KEY = "VITE_AGENT8_REMOTE_URL";
export { ENV_FILE, LOCK_FILE };
export const DEPLOYED_FILE = ".deployed";

/** A project file the deploy step must not be run with; reported as `invalid_input`. */
export class DeployInputError extends Error {
  readonly code = "invalid_input" as const;
  constructor(message: string) {
    super(message);
    this.name = "DeployInputError";
  }
}

/** A project file as git holds it (an index or tree entry). */
export interface CommittedFile {
  /** git's file mode: `100644` / `100755` a regular file, `120000` a link, `160000` a submodule. */
  mode: string;
  /** The blob. */
  body: Buffer;
}

/**
 * Which files are checked, and how a hint names them. For `buildFrom: "head"`
 * the deploy CLI runs in a temporary clean checkout that is deleted before
 * the result is read, so the hint names the project's files instead.
 */
export interface CheckedFolder {
  /** The project folder, when the folder checked is a clean checkout of it. */
  cleanCheckoutOf?: string;
  /**
   * For `buildFrom: "head"` before the checkout exists: the files, by name,
   * that the deployed commit will hold as git has them now rather than as
   * the folder has them (`filesAsCommitted` in deploy.ts). The clean checkout
   * gets these, so they are judged in place of the folder's files.
   */
  committed?: Readonly<Record<string, CommittedFile | undefined>>;
}

/**
 * `key` as the deploy CLI reads it from the text of an env file: undefined
 * when no line sets it. This is `dotenv.parse`, the function the CLI calls,
 * from the same installed package (`dependencies` pins dotenv to the version
 * the CLI's range resolves to, and a test checks that the CLI resolves to
 * that copy) — not `context/envFile.ts`'s `parseDotenv`, which reads
 * single-line `KEY=value` entries only: dotenv also takes `KEY: value` and
 * quoted values that span lines, and a check that reads fewer entries than
 * the CLI does could be walked around.
 */
export function dotenvValue(raw: string | Buffer, key: string): string | undefined {
  const parsed = dotenv.parse(raw);
  return Object.prototype.hasOwnProperty.call(parsed, key) ? parsed[key] : undefined;
}

/** An absent path: the only read failures that mean "there is no such file". */
function isAbsent(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function errorCode(e: unknown): string {
  return (e as NodeJS.ErrnoException)?.code ?? "unknown error";
}

interface ProjectEntry {
  /** False when there is no such file. */
  present: boolean;
  /** What it is when it is not a regular file ("is a link", …); null when it is one, or absent. */
  refused: string | null;
  /** A regular file with more than one name. */
  hardLinked: boolean;
}

/**
 * What `<dir>/<name>` is, without following a link — or, for a name in
 * `shown.committed`, what git holds for it.
 */
function entryOf(dir: string, name: string, shown: CheckedFolder = {}): ProjectEntry {
  const committed = shown.committed?.[name];
  if (committed) {
    const refused = committed.mode === "120000" ? "is a link" : committed.mode.startsWith("100") ? null : "is not a regular file";
    return { present: true, refused, hardLinked: false };
  }
  let st: fs.Stats;
  try {
    st = fs.lstatSync(path.join(dir, name));
  } catch (e) {
    return isAbsent(e)
      ? { present: false, refused: null, hardLinked: false }
      : { present: true, refused: `could not be checked (${errorCode(e)})`, hardLinked: false };
  }
  if (st.isSymbolicLink()) return { present: true, refused: "is a link", hardLinked: false };
  if (!st.isFile()) return { present: true, refused: "is not a regular file", hardLinked: false };
  return { present: true, refused: null, hardLinked: st.nlink > 1 };
}

/** How a hint names `name` in the folder that was checked, and where the user fixes it. */
function named(dir: string, name: string, shown: CheckedFolder): { which: string; fixWhere: string } {
  const inProject = path.join(shown.cleanCheckoutOf ?? dir, name);
  // In a clean checkout the file is the committed one when git tracks it,
  // else a copy of the project's, and install / build ran there since.
  if (shown.cleanCheckoutOf) {
    return {
      which: `The ${name} the upload step would read (in the clean checkout of the deployed commit, buildFrom: "head")`,
      fixWhere: `${inProject} — and commit it when git tracks ${name}, since buildFrom: "head" uploads with the committed file; if that file is fine, the install or build step changed the checkout's copy`,
    };
  }
  if (shown.committed?.[name]) {
    return {
      which: `The committed ${name} (buildFrom: "head" uploads with git's copy, not with ${inProject} as it is in the folder)`,
      fixWhere: `${inProject} and have this deploy's checkpoint commit it (when \`files\` is given, ${name} must be among them)`,
    };
  }
  return { which: inProject, fixWhere: inProject };
}

/** Why a link is refused whatever it leads to: said in the hint for `.env` and `.agent8.lock`. */
const NOT_THE_FILE_CHECKED =
  "The deploy step is another process with a working directory of its own, and may be led to another file than the one checked here (where a link leads can depend on who follows it).";

type FileRead = { ok: true; raw: Buffer | null } | { ok: false; why: string; notRegular: boolean };

/**
 * `.env` as the CLI will get it: `raw: null` when there is no file. Only a
 * regular file is read. A link is refused whatever it leads to — the CLI
 * follows it again from its own working directory, and through a missing
 * target it would create the file — and so is a folder or a special file.
 * A regular file that cannot be read is a refusal, not "no file": the CLI
 * reads it a moment later and may well succeed.
 */
// INV-21: the project files the deploy CLI reads are regular files, read as the CLI reads them
function readEnvFile(dir: string, shown: CheckedFolder = {}): FileRead {
  const entry = entryOf(dir, ENV_FILE, shown);
  if (entry.refused) return { ok: false, why: entry.refused, notRegular: true };
  if (!entry.present) return { ok: true, raw: null };
  const committed = shown.committed?.[ENV_FILE];
  if (committed) return { ok: true, raw: committed.body };
  try {
    return { ok: true, raw: fs.readFileSync(path.join(dir, ENV_FILE)) };
  } catch (e) {
    return { ok: false, why: `could not be read (${errorCode(e)})`, notRegular: false };
  }
}

/**
 * The upload endpoint `@agent8/deploy` run in `dir` would use, as written:
 * null when `.env` is missing, unreadable, not a regular file or sets no
 * value (the CLI then uses its built-in default). For the upload record only
 * — the check is `deployEndpointProblem`, which refuses those files.
 */
export function readDeployEndpoint(dir: string): string | null {
  const env = readEnvFile(dir);
  return (env.ok && env.raw !== null && dotenvValue(env.raw, REMOTE_URL_KEY)) || null;
}

function isVerse8Host(host: string): boolean {
  return host === "verse8.io" || host.endsWith(".verse8.io");
}

/** `https://host`, an optional port, an optional final `/` — and nothing else. */
const BARE_HTTPS_ADDRESS = /^https:\/\/[a-z0-9.-]+(?::\d+)?\/?$/i;

/**
 * Allow-list for the deploy CLI's upload endpoint. The login token is sent
 * there on every request, so only https on verse8.io and its subdomains
 * passes. Loopback, which the server's own URL overrides accept, does not:
 * the value comes from the project, and verse8_preview starts the project's
 * dev server on a loopback port, so a cloned project could name that server
 * and be sent the token.
 *
 * The value has to be the bare address. The CLI appends its own
 * `/verses/<verse>/…` path to the text as written, so a path would pick
 * another place on the host for the token to go to, and a query or fragment
 * would cut the CLI's path off; a user name is never needed. The pattern
 * also refuses blanks, control characters and backslashes: the WHATWG parser
 * drops tabs and line breaks, so `https://game.ver\nse8.io` would pass as
 * `game.verse8.io` while another parser may read another host.
 */
// INV-3: URL overrides are host-validated
export function isAllowedDeployEndpoint(url: string): boolean {
  if (!BARE_HTTPS_ADDRESS.test(url)) return false;
  const p = parseOverrideHost(url);
  return p !== null && p.protocol === "https:" && isVerse8Host(p.host);
}

const ACCEPTED =
  "Only an https address on verse8.io or its subdomains is accepted, written as https://host (a port may follow) with no path, query, fragment or user name — not localhost or another loopback address, where a program the project starts could receive the token.";

/** Why the deploy CLI must not run in `dir` with its `.env` endpoint; null when it may. */
export function deployEndpointProblem(dir: string, shown: CheckedFolder = {}): string | null {
  const env = readEnvFile(dir, shown);
  const { which, fixWhere } = named(dir, ENV_FILE, shown);
  if (!env.ok) {
    return (
      `${which} ${env.why}, so the upload endpoint the deploy step would use cannot be checked before it gets the Verse8 login token. ` +
      (env.notRegular
        ? `${NOT_THE_FILE_CHECKED} Tell the user; put a regular file in its place — ${fixWhere} — then re-run.`
        : `Tell the user; fix ${fixWhere}, then re-run.`)
    );
  }
  const endpoint = (env.raw !== null && dotenvValue(env.raw, REMOTE_URL_KEY)) || null;
  if (endpoint === null || isAllowedDeployEndpoint(endpoint)) return null;
  const parsed = parseOverrideHost(endpoint);
  const value = !parsed
    ? "a value that is not a usable URL"
    : parsed.protocol === "https:" && isVerse8Host(parsed.host)
      ? `host "${parsed.host}" with more than the bare address (a path, a query, a fragment, a user name or other characters)`
      : `host "${parsed.host}"`;
  return (
    `${which} sets ${REMOTE_URL_KEY} to ${value}, and the deploy step would send the Verse8 login token there. ${ACCEPTED} ` +
    `Tell the user; to use the default endpoint remove that line from ${fixWhere}, then re-run.`
  );
}

/** The lock's text; "" when it cannot be read (the CLI then takes nothing from it either). */
function readLock(dir: string, shown: CheckedFolder): string {
  try {
    return (shown.committed?.[LOCK_FILE]?.body ?? fs.readFileSync(path.join(dir, LOCK_FILE))).toString("utf8");
  } catch {
    return "";
  }
}

/**
 * Why the deploy CLI must not run in `dir` with its `.agent8.lock`; null when
 * it may. The CLI takes the verse and the account from that file when it
 * gets no flag for one (a preview whose env files lack it), and verse8-mcp
 * reads the same file to say where the upload goes: through a link the two
 * could read different files. A file with an unresolved merge conflict can
 * hold two ids, of which the CLI would take the last.
 */
// INV-21: the project files the deploy CLI reads are regular files, read as the CLI reads them
export function lockFileProblem(dir: string, shown: CheckedFolder = {}): string | null {
  const { refused, present } = entryOf(dir, LOCK_FILE, shown);
  const { which, fixWhere } = named(dir, LOCK_FILE, shown);
  if (refused === null) {
    const conflicted = present && hasMergeConflict(readLock(dir, shown));
    return conflicted ? `${which} ${MERGE_CONFLICT}. Tell the user; resolve it — ${fixWhere} — then re-run.` : null;
  }
  return (
    `${which} ${refused}, and the deploy step reads the verse and account from that file when it is given no flag for them. ` +
    `${NOT_THE_FILE_CHECKED} Tell the user; put a regular file in its place, or delete it — ${fixWhere} — then re-run.`
  );
}

/**
 * What `<dir>/.deployed` is, when it is not a file the deploy step may
 * rewrite: null when it is absent or a regular file with a single name.
 */
export function deployedKind(dir: string, shown: CheckedFolder = {}): string | null {
  const entry = entryOf(dir, DEPLOYED_FILE, shown);
  return entry.refused ?? (entry.hardLinked ? "is a hard link shared with another file" : null);
}

/**
 * Why the deploy CLI must not run in `dir` with its `.deployed`; null when it
 * may. Anything but a regular file with a single name is refused — a link
 * that stays inside the project too: the CLI replaces the content with its
 * upload hashes, whatever file the name leads to.
 */
// INV-19: .deployed is a regular file before a deploy rewrites it
export function deployedFileProblem(dir: string, shown: CheckedFolder = {}): string | null {
  const kind = deployedKind(dir, shown);
  if (kind === null) return null;
  const project = shown.cleanCheckoutOf;
  const file = path.join(project ?? dir, DEPLOYED_FILE);
  const why = "and the deploy step rewrites that file, so it would overwrite whatever it leads to.";
  // The file itself has to go: untracking alone (`git rm --cached`) leaves
  // it in the folder, and the next checkpoint commits it again. `-f`: git
  // refuses to remove a file whose working-tree copy differs from the
  // commit. The checkpoint commits a staged deletion of `.deployed` (it
  // only keeps the file from being added or changed).
  const removeTracked =
    "delete the file itself and commit that with verse8_checkpoint (`git rm -f .deployed`, not `git rm --cached`, which leaves it in the folder and tracked), and list .deployed in .gitignore if it is not there";
  if (project) {
    return (
      `.deployed in the clean checkout of the deployed commit (buildFrom: "head") ${kind}, ${why} ` +
      `Tell the user; when git tracks ${file}, ${removeTracked}; otherwise the install or build step made it. Then re-run.`
    );
  }
  if (shown.committed?.[DEPLOYED_FILE]) {
    // Known before the checkpoint: a checkpoint never commits a changed
    // `.deployed`, so the commit keeps the one git tracks.
    return (
      `.deployed in the commit buildFrom: "head" would deploy ${kind} (git tracks ${file} that way, whatever the folder holds), ${why} ` +
      `Tell the user; ${removeTracked}. Then re-run.`
    );
  }
  return `${file} ${kind}, ${why} Tell the user; delete it (the next deploy creates a regular .deployed), then re-run.`;
}

/**
 * Why verse8-mcp has no deploy CLI it may hand the token to for `dir`; null
 * when it has one. The CLI is verse8-mcp's own copy at the pinned version,
 * and it must lie outside the project folder (and outside the clean
 * checkout, when `dir` is one): a file under the project is the project's
 * to replace.
 */
// INV-20: the deploy CLI that gets the login token is verse8-mcp's own pinned copy
export function deployCliProblem(dir: string, shown: CheckedFolder = {}): string | null {
  const cli = locateDeployCli();
  if (!cli.ok) {
    return (
      `${cli.why}, so there is no deploy tool to hand the Verse8 login token to. ` +
      "Tell the user; reinstall verse8-mcp (for example `npx -y @verse8/mcp`), then re-run."
    );
  }
  const project = shown.cleanCheckoutOf ?? dir;
  const folders = shown.cleanCheckoutOf ? [dir, project] : [dir];
  if (!folders.some((folder) => isInsideDir(cli.script, folder))) return null;
  return (
    `The deploy tool verse8-mcp would run (${DEPLOY_CLI_PACKAGE}@${DEPLOY_CLI_VERSION} at ${cli.script}) is inside the project folder ${project}, ` +
    "so a file of the project could stand in for it and be handed the Verse8 login token. " +
    "Tell the user; run verse8-mcp from an install outside the project (for example `npx -y @verse8/mcp`, with no @verse8/mcp in the project's node_modules), then re-run."
  );
}

/**
 * The deploy CLI script for a step. Throws `DeployInputError` when there is
 * none — `deployCliProblem` reports that before any step is built.
 */
export function deployCliScript(): string {
  const cli = locateDeployCli();
  if (!cli.ok) throw new DeployInputError(cli.why);
  return cli.script;
}

/**
 * Every reason the deploy CLI must not run in `dir`, in one message (so one
 * re-run can fix them all); null when it may.
 */
export function deployInputProblem(dir: string, shown: CheckedFolder = {}): string | null {
  const problems = [
    deployCliProblem(dir, shown),
    deployEndpointProblem(dir, shown),
    lockFileProblem(dir, shown),
    deployedFileProblem(dir, shown),
  ].filter((p): p is string => p !== null);
  return problems.length > 0 ? problems.join(" Also: ") : null;
}

/** Throws `DeployInputError` when `deployInputProblem(dir)` finds one. */
export function assertDeployInputsTrusted(dir: string): void {
  const problem = deployInputProblem(dir);
  if (problem) throw new DeployInputError(problem);
}

/**
 * `<dir>/.deployed` as text, null when there is none. Throws
 * `DeployInputError` rather than read through a link (or another
 * non-regular file).
 */
// INV-19: .deployed is a regular file before a deploy rewrites it
export function readDeployedFile(dir: string, shown: CheckedFolder = {}): string | null {
  const problem = deployedFileProblem(dir, shown);
  if (problem) throw new DeployInputError(problem);
  try {
    return fs.readFileSync(path.join(dir, DEPLOYED_FILE), "utf8");
  } catch {
    return null;
  }
}

/**
 * Write `<dir>/.deployed`. Throws `DeployInputError` when it is not a
 * regular file; the write itself goes through `util/projectWrite.ts`, as
 * attach writes do.
 */
// INV-19: .deployed is a regular file before a deploy rewrites it
export function writeDeployedFile(dir: string, body: string, tool: string): void {
  const problem = deployedFileProblem(dir);
  if (problem) throw new DeployInputError(problem);
  projectWriter(dir, { tool }).writeFile(path.join(dir, DEPLOYED_FILE), body);
}
