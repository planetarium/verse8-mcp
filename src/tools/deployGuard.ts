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
 *     flag, no `process.env`, not `.agent8.lock`, not `.env.local` (checked
 *     against `@agent8/deploy` 1.5.6: `bin/resolve-config.js` reads it with
 *     `dotenv.parse` of `<cwd>/.env`, and `bin/agent8.js` falls back to its
 *     built-in default when the value is empty). The deploy pin is `latest`,
 *     so a later release may add a source;
 *   - `.deployed` is written with a plain `fs.writeFileSync`, which follows
 *     a link.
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

/**
 * The upload endpoint `@agent8/deploy` run in `dir` would use, as written:
 * null when `.env` is missing, unreadable or sets no value (the CLI then
 * uses its built-in default).
 */
export function readDeployEndpoint(dir: string): string | null {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(dir, ".env"), "utf8");
  } catch {
    return null;
  }
  return dotenvValue(raw, REMOTE_URL_KEY) || null;
}

/**
 * Host allow-list for the deploy CLI's upload endpoint. The login token is
 * sent there on every request, so the bar is the one for `VERSE8_API_URL`
 * (verse8.io and its subdomains, plus loopback) and stricter on the scheme:
 * https only, except on loopback, and nothing that is not http(s). A value
 * with blanks, control characters or a backslash is refused outright, since
 * URL parsers disagree on those.
 */
// INV-3: URL overrides are host-validated
export function isAllowedDeployEndpoint(url: string): boolean {
  if (/[\s\\\u0000-\u001f\u007f]/.test(url)) return false;
  const p = parseOverrideHost(url);
  if (!p || !p.isHttp) return false;
  if (p.isLoopback) return true;
  return p.protocol === "https:" && (p.host === "verse8.io" || p.host.endsWith(".verse8.io"));
}

/** Why the deploy CLI must not run in `dir` with its `.env` endpoint; null when it may. */
export function deployEndpointProblem(dir: string): string | null {
  const endpoint = readDeployEndpoint(dir);
  if (endpoint === null || isAllowedDeployEndpoint(endpoint)) return null;
  const host = parseOverrideHost(endpoint)?.host;
  const shown = host ? `host "${host}"` : "a value that is not a usable URL";
  return (
    `.env sets ${REMOTE_URL_KEY} to ${shown}, and the deploy step would send the Verse8 login token there. ` +
    "Only https URLs on verse8.io or its subdomains (and http/https on loopback) are accepted. " +
    `Tell the user; remove that line from ${path.join(dir, ".env")} to use the default endpoint, then re-run.`
  );
}

/**
 * Why the deploy CLI must not run in `dir` with its `.deployed`; null when it
 * may. Any link is refused, one that stays inside the project too: the CLI
 * replaces the file's content with its upload hashes, whatever file the
 * link leads to.
 */
// INV-18: A deploy never writes .deployed through a link
export function deployedLinkProblem(dir: string): string | null {
  const file = path.join(dir, DEPLOYED_FILE);
  try {
    if (!fs.lstatSync(file).isSymbolicLink()) return null;
  } catch {
    return null; // absent: the CLI creates a regular file
  }
  return (
    `${file} is a link, and the deploy step rewrites that file, so it would overwrite whatever the link points to. ` +
    "Tell the user; delete the link (the next deploy creates a regular .deployed), then re-run."
  );
}

/** The first reason the deploy CLI must not run in `dir`; null when it may. */
export function deployInputProblem(dir: string): string | null {
  return deployEndpointProblem(dir) ?? deployedLinkProblem(dir);
}

/** Throws `DeployInputError` when `deployInputProblem(dir)` finds one. */
export function assertDeployInputsTrusted(dir: string): void {
  const problem = deployInputProblem(dir);
  if (problem) throw new DeployInputError(problem);
}

/**
 * Write `<dir>/.deployed`. Throws `DeployInputError` when it is a link;
 * the write itself goes through `util/projectWrite.ts`, as attach writes do.
 */
// INV-18: A deploy never writes .deployed through a link
export function writeDeployedFile(dir: string, body: string, tool: string): void {
  const problem = deployedLinkProblem(dir);
  if (problem) throw new DeployInputError(problem);
  projectWriter(dir, { tool }).writeFile(path.join(dir, DEPLOYED_FILE), body);
}
