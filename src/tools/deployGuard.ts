import * as fs from "node:fs";
import * as path from "node:path";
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
 *     is empty). The deploy pin is `latest`, so a later release may add a
 *     source;
 *   - with `--preview` / `--prod` the CLI writes two files in its folder,
 *     both with plain `fs` calls that follow a link: `.deployed` after the
 *     upload, and an empty `.env` when none exists.
 *
 * These checks run before the CLI starts. The CLI itself evaluates the
 * project's server.js, and `npx` resolves the CLI in the project folder, so
 * project code still runs in the process that holds the token: what is
 * stopped here is a token redirected, or a file overwritten, by the two
 * project files alone.
 */

export const REMOTE_URL_KEY = "VITE_AGENT8_REMOTE_URL";
export const DEPLOYED_FILE = ".deployed";

/** A project file the deploy step must not be run with; reported as `invalid_input`. */
export class DeployInputError extends Error {
  readonly code = "invalid_input" as const;
  constructor(message: string) {
    super(message);
    this.name = "DeployInputError";
  }
}

/**
 * How a hint names the folder that was checked. For `buildFrom: "head"` the
 * deploy CLI runs in a temporary clean checkout that is deleted before the
 * result is read, so the hint names the project's files instead.
 */
export interface CheckedFolder {
  /** The project folder, when the folder checked is a clean checkout of it. */
  cleanCheckoutOf?: string;
}

// dotenv 16's own line pattern (lib/main.js, 16.6.1), copied as is.
const DOTENV_LINE =
  /(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/gm;

/**
 * `key` as dotenv 16's `parse` reads it from `raw`: undefined when no line
 * sets it. This is that function line for line rather than
 * `context/envFile.ts`'s `parseDotenv`, which reads single-line `KEY=value`
 * entries only: dotenv also takes `KEY: value` and quoted values that span
 * lines, and a check that reads fewer entries than the CLI does could be
 * walked around.
 */
export function dotenvValue(raw: string, key: string): string | undefined {
  const lines = raw.replace(/\r\n?/gm, "\n");
  let found: string | undefined;
  for (const match of lines.matchAll(DOTENV_LINE)) {
    if (match[1] !== key) continue;
    let value = (match[2] || "").trim();
    const maybeQuote = value[0];
    value = value.replace(/^(['"`])([\s\S]*)\1$/gm, "$2");
    if (maybeQuote === '"') value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r");
    found = value; // the last assignment wins
  }
  return found;
}

/** An absent path: the only read failures that mean "there is no such file". */
function isAbsent(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function errorCode(e: unknown): string {
  return (e as NodeJS.ErrnoException)?.code ?? "unknown error";
}

type EnvRead = { ok: true; raw: string | null } | { ok: false; why: string };

/**
 * `<dir>/.env` as the CLI would get it: `raw: null` when there is no file.
 * Any other read failure is a refusal, not "no file" — the CLI reads the
 * file a moment later and may well succeed. A link to a missing file is
 * refused too: the CLI creates an empty `.env` there.
 */
function readEnvFile(dir: string): EnvRead {
  const file = path.join(dir, ".env");
  try {
    return { ok: true, raw: fs.readFileSync(file, "utf8") };
  } catch (e) {
    if (!isAbsent(e)) return { ok: false, why: `could not be read (${errorCode(e)})` };
  }
  try {
    if (fs.lstatSync(file).isSymbolicLink()) return { ok: false, why: "is a link to a missing file, which the deploy step would create" };
  } catch (e) {
    if (!isAbsent(e)) return { ok: false, why: `could not be read (${errorCode(e)})` };
  }
  return { ok: true, raw: null };
}

/**
 * The upload endpoint `@agent8/deploy` run in `dir` would use, as written:
 * null when `.env` is missing, unreadable or sets no value (the CLI then
 * uses its built-in default). For the upload record only — the check is
 * `deployEndpointProblem`, which refuses an unreadable file.
 */
export function readDeployEndpoint(dir: string): string | null {
  const env = readEnvFile(dir);
  return (env.ok && env.raw !== null && dotenvValue(env.raw, REMOTE_URL_KEY)) || null;
}

/**
 * Host allow-list for the deploy CLI's upload endpoint. The login token is
 * sent there on every request, so the bar is the one for `VERSE8_API_URL`
 * (verse8.io and its subdomains, plus loopback) and stricter on the scheme:
 * https only, except on loopback, and nothing that is not http(s). A value
 * with blanks, control characters or a backslash is refused outright: the
 * WHATWG parser drops tabs and line breaks, so `https://game.ver\nse8.io`
 * would pass as `game.verse8.io` while another parser may read another host.
 */
// INV-3: URL overrides are host-validated
export function isAllowedDeployEndpoint(url: string): boolean {
  if (/[\s\\\u0000-\u001f\u007f]/.test(url)) return false;
  const p = parseOverrideHost(url);
  if (!p || !p.isHttp) return false;
  if (p.isLoopback) return true;
  return p.protocol === "https:" && (p.host === "verse8.io" || p.host.endsWith(".verse8.io"));
}

const ACCEPTED = "Only https URLs on verse8.io or its subdomains (and http/https on loopback) are accepted.";

/** Why the deploy CLI must not run in `dir` with its `.env` endpoint; null when it may. */
export function deployEndpointProblem(dir: string, shown: CheckedFolder = {}): string | null {
  const env = readEnvFile(dir);
  const project = shown.cleanCheckoutOf;
  const envPath = path.join(project ?? dir, ".env");
  // In a clean checkout `.env` is the committed file when git tracks it,
  // else a copy of the project's, and install / build ran there since.
  const which = project ? `The .env the upload step would read (in the clean checkout of the deployed commit, buildFrom: "head")` : envPath;
  const fixWhere = project
    ? `${envPath} — and commit it when git tracks .env, since buildFrom: "head" uploads with the committed file; if that file is fine, the install or build step changed the checkout's copy`
    : envPath;
  if (!env.ok) {
    return (
      `${which} ${env.why}, so the upload endpoint the deploy step would use cannot be checked before it gets the Verse8 login token. ` +
      `Tell the user; fix ${fixWhere}, then re-run.`
    );
  }
  const endpoint = (env.raw !== null && dotenvValue(env.raw, REMOTE_URL_KEY)) || null;
  if (endpoint === null || isAllowedDeployEndpoint(endpoint)) return null;
  const host = parseOverrideHost(endpoint)?.host;
  const value = host ? `host "${host}"` : "a value that is not a usable URL";
  return (
    `${which} sets ${REMOTE_URL_KEY} to ${value}, and the deploy step would send the Verse8 login token there. ${ACCEPTED} ` +
    `Tell the user; to use the default endpoint remove that line from ${fixWhere}, then re-run.`
  );
}

/**
 * What `<dir>/.deployed` is, when it is not a file the deploy step may
 * rewrite: null when it is absent or a regular file with a single name.
 */
export function deployedKind(dir: string): string | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(path.join(dir, DEPLOYED_FILE));
  } catch (e) {
    return isAbsent(e) ? null : `could not be checked (${errorCode(e)})`;
  }
  if (st.isSymbolicLink()) return "is a link";
  if (!st.isFile()) return "is not a regular file";
  if (st.nlink > 1) return "is a hard link shared with another file";
  return null;
}

/**
 * Why the deploy CLI must not run in `dir` with its `.deployed`; null when it
 * may. Anything but a regular file with a single name is refused — a link
 * that stays inside the project too: the CLI replaces the content with its
 * upload hashes, whatever file the name leads to.
 */
// INV-18: .deployed is a regular file before a deploy rewrites it
export function deployedFileProblem(dir: string, shown: CheckedFolder = {}): string | null {
  const kind = deployedKind(dir);
  if (kind === null) return null;
  const project = shown.cleanCheckoutOf;
  const file = path.join(project ?? dir, DEPLOYED_FILE);
  const why = "and the deploy step rewrites that file, so it would overwrite whatever it leads to.";
  if (project) {
    return (
      `.deployed in the clean checkout of the deployed commit (buildFrom: "head") ${kind}, ${why} ` +
      // The file itself has to go: untracking alone (`git rm --cached`)
      // leaves it in the folder, and the next checkpoint commits it again.
      // `-f`: git refuses to remove a file whose working-tree copy differs
      // from the commit. The checkpoint commits a staged deletion of
      // `.deployed` (it only keeps the file from being added or changed).
      `Tell the user; when git tracks ${file}, delete the file itself and commit that with verse8_checkpoint (\`git rm -f .deployed\`, not \`git rm --cached\`, which leaves it in the folder and tracked), and list .deployed in .gitignore if it is not there; otherwise the install or build step made it. Then re-run.`
    );
  }
  return `${file} ${kind}, ${why} Tell the user; delete it (the next deploy creates a regular .deployed), then re-run.`;
}

/**
 * Every reason the deploy CLI must not run in `dir`, in one message (so one
 * re-run can fix them all); null when it may.
 */
export function deployInputProblem(dir: string, shown: CheckedFolder = {}): string | null {
  const problems = [deployEndpointProblem(dir, shown), deployedFileProblem(dir, shown)].filter((p): p is string => p !== null);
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
// INV-18: .deployed is a regular file before a deploy rewrites it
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
// INV-18: .deployed is a regular file before a deploy rewrites it
export function writeDeployedFile(dir: string, body: string, tool: string): void {
  const problem = deployedFileProblem(dir);
  if (problem) throw new DeployInputError(problem);
  projectWriter(dir, { tool }).writeFile(path.join(dir, DEPLOYED_FILE), body);
}
