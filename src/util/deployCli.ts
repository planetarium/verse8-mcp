import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";

/**
 * The `@agent8/deploy` CLI that verse8_preview and verse8_deploy hand the
 * login token to (as `V8_ACCESS_TOKEN`).
 *
 * It is a dependency of verse8-mcp at one exact version and is started as
 * `node <verse8-mcp's copy>/bin/agent8.js` with the project as the working
 * directory. It used to be `npx -y @agent8/deploy@latest` run in the project
 * folder, where `npx` prefers a copy in the project's own `node_modules`
 * (and reads the project's `.npmrc`): a cloned repo could ship a package of
 * that name and be handed the token. Node resolves the script and its
 * `require`s from the script's own location, so nothing in the project
 * folder stands in for the CLI or for its dependencies.
 */
export const DEPLOY_CLI_PACKAGE = "@agent8/deploy";

/**
 * The one version that gets the token — the version the checks in
 * `tools/deployGuard.ts` were read against. Bump it together with
 * `dependencies` in package.json, after re-reading what the new version
 * trusts in the project folder.
 */
export const DEPLOY_CLI_VERSION = "1.5.6";

export type DeployCli = { ok: true; script: string } | { ok: false; why: string };

const requireFromHere = createRequire(import.meta.url);

let scriptForTests: string | undefined;

/** Tests only: run this script as the deploy CLI instead of the installed one. */
export function _setDeployCliForTests(script?: string): void {
  scriptForTests = script;
}

let warnedEnvPin = false;

/** `VERSE8_GAMESERVER_BUILD_PIN` no longer picks the deploy CLI's version; say so once. */
function warnIgnoredEnvPin(): void {
  if (warnedEnvPin) return;
  const asked = (process.env.VERSE8_GAMESERVER_BUILD_PIN ?? "")
    .split(",")
    .map((entry) => entry.split("=").map((part) => part.trim()))
    .find(([name, version]) => name === "deploy" && version && version !== DEPLOY_CLI_VERSION);
  if (!asked) return;
  warnedEnvPin = true;
  console.error(
    `[verse8-deploy] ignoring deploy=${asked[1]} in VERSE8_GAMESERVER_BUILD_PIN — ${DEPLOY_CLI_PACKAGE} is fixed at ${DEPLOY_CLI_VERSION}.`,
  );
}

/**
 * verse8-mcp's own copy of the CLI: the script to hand to `node`. Not ok
 * when the package is missing or is not the pinned version.
 */
export function locateDeployCli(): DeployCli {
  if (scriptForTests !== undefined) return { ok: true, script: scriptForTests };
  warnIgnoredEnvPin();
  const wanted = `${DEPLOY_CLI_PACKAGE}@${DEPLOY_CLI_VERSION}`;
  try {
    const manifestPath = requireFromHere.resolve(`${DEPLOY_CLI_PACKAGE}/package.json`);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      version?: string;
      bin?: string | Record<string, string>;
    };
    if (manifest.version !== DEPLOY_CLI_VERSION) {
      return { ok: false, why: `verse8-mcp needs ${wanted} but found version ${String(manifest.version)} at ${path.dirname(manifestPath)}` };
    }
    const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.agent8;
    const script = bin ? path.resolve(path.dirname(manifestPath), bin) : null;
    if (!script || !fs.statSync(script).isFile()) {
      return { ok: false, why: `${wanted} at ${path.dirname(manifestPath)} has no runnable script` };
    }
    return { ok: true, script };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code ?? "unknown error";
    return { ok: false, why: `verse8-mcp's own copy of ${wanted} could not be found (${code})` };
  }
}

/** True when `file` is `dir` or lies under it, links resolved on both sides. */
export function isInsideDir(file: string, dir: string): boolean {
  const real = (p: string): string => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  const rel = path.relative(real(dir), real(file));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** How a step's `command` names the CLI call (the script path is left out). */
export function deployCliCommand(args: readonly string[]): string {
  return [`${DEPLOY_CLI_PACKAGE}@${DEPLOY_CLI_VERSION}`, ...args].join(" ");
}
