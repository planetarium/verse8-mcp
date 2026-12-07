import * as fs from "node:fs";
import * as path from "node:path";
import { projectWriter } from "../util/projectWrite.js";
import { LOGIN_HINT } from "../util/hints.js";

/**
 * Maintain the `<projectDir>/.env` file that the verse8 runtime loads.
 *
 * Contract (per product direction):
 *   - `VITE_AGENT8_ACCOUNT=<0x-wallet-address>` — identifies the user
 *   - `VITE_AGENT8_VERSE=<account>-<ms-epoch-timestamp>` — stable session id
 *   - Both fields are REQUIRED once a session is attached.
 *   - Once set, neither value is overwritten automatically. A different
 *     logged-in wallet does NOT replace an existing ACCOUNT/VERSE — the
 *     user must opt in via `verse8_attach({overwriteEnv: true})`.
 *   - Other keys in .env (unrelated to verse8) are preserved verbatim.
 *   - Missing parent directory doesn't apply — the .env lives at the
 *     project root which always exists when attach runs.
 */

export const ACCOUNT_KEY = "VITE_AGENT8_ACCOUNT";
export const VERSE_KEY = "VITE_AGENT8_VERSE";

export type EnsureVerse8EnvResult =
  | {
      status: "created" | "added-missing" | "already-present" | "overwrote";
      account: string;
      verse: string;
      path: string;
    }
  | {
      status: "mismatch-preserved";
      existingAccount: string;
      currentAccount: string;
      path: string;
      hint: string;
    }
  | { status: "skipped-not-logged-in"; hint: string };

export interface EnsureVerse8EnvOptions {
  /** When true, force-write both keys using the supplied wallet and a
   * fresh timestamp, regardless of existing values. Use to resolve
   * mismatch cases intentionally. */
  overwrite?: boolean;
  /**
   * The tool writing the file, named in the hints it returns and in a link
   * refusal (verse8_attach, or verse8_checkpoint for its self-heal).
   * Default verse8_attach.
   */
  tool?: string;
}

/**
 * Parse a .env-style string into a key→value map, reading single-line
 * entries the way dotenv 16 does (Vite and `@agent8/deploy` both parse with
 * it — checked against `@agent8/deploy` 1.5.6, which depends on dotenv
 * ^16.4.7 and reads `.env` and `.agent8.lock` with `dotenv.parse`; that is
 * the one version verse8-mcp runs, `util/deployCli.ts`): blank / `#` lines are
 * skipped, an `export ` prefix is dropped, a
 * quoted value ends at its closing quote when only blanks or a `#` comment
 * follow it, and any other value ends at the first `#` — so
 * `"live"-staging` is read whole, quotes included, as dotenv reads it. Only
 * the LAST assignment for a given key is kept (matches how Vite / dotenv
 * handle duplicates).
 */
export function parseDotenv(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!raw) return out;
  for (const line of raw.split(/\r\n?|\n/)) {
    const trimmed = line.trim().replace(/^export\s+/, "");
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const rest = trimmed.slice(eq + 1).trim();
    const quote = rest[0];
    let value: string;
    let close = quote === '"' || quote === "'" || quote === "`" ? rest.indexOf(quote, 1) : -1;
    if (close > 0 && !/^\s*(#.*)?$/.test(rest.slice(close + 1))) close = -1;
    if (close > 0) {
      value = rest.slice(1, close);
    } else {
      const hash = rest.indexOf("#");
      value = (hash === -1 ? rest : rest.slice(0, hash)).trim();
    }
    out.set(key, value);
  }
  return out;
}

/**
 * Upsert a set of `key=value` pairs into a .env body string. The rule:
 *   - If a key already appears, REPLACE only the last occurrence in place.
 *   - If it doesn't appear, APPEND on its own line at the end of the file.
 *   - Other lines, including comments and blank lines, are preserved.
 */
export function upsertEnvLines(
  raw: string,
  updates: Array<[string, string]>,
): string {
  let body = raw ?? "";
  // Ensure we emit consistent \n; read `body` using a normalized view but
  // keep the original line endings visually the same when possible.
  const endsWithNewline = body.length === 0 || /\n$/.test(body);
  for (const [key, value] of updates) {
    // `export KEY=…` is the same entry to dotenv; replace it in place (keeping
    // the prefix) rather than appending a second line for the key. Only the
    // last line for the key is read, so that is the one replaced. `[ \t]`, not
    // `\s`: in a CRLF file `\s` would match the `\n` after a `\r` (which `^`
    // treats as a line end) and join the line to the one before.
    const lineRe = new RegExp(`^[ \\t]*(export[ \\t]+)?${escapeRegex(key)}[ \\t]*=.*$`, "gm");
    const last = [...body.matchAll(lineRe)].pop();
    if (last && last.index !== undefined) {
      body = body.slice(0, last.index) + `${last[1] ?? ""}${key}=${value}` + body.slice(last.index + last[0].length);
    } else {
      if (body.length > 0 && !/\n$/.test(body)) body += "\n";
      body += `${key}=${value}\n`;
    }
  }
  if (!endsWithNewline && !/\n$/.test(body)) body += "\n";
  return body;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function writeAtomic(projectDir: string, filePath: string, body: string, tool: string): void {
  projectWriter(projectDir, { tool }).writeFileAtomic(filePath, body);
}

function loadRaw(envPath: string): string {
  try {
    return fs.readFileSync(envPath, "utf8");
  } catch {
    return "";
  }
}

/**
 * Materialize the verse8 account + verse keys into `<projectDir>/.env`.
 *
 * See the module doc for the full contract. Returns a discriminated union
 * describing what happened, so callers can relay the outcome to the LLM
 * (e.g. surfacing the override hint on a mismatch).
 */
export function ensureVerse8EnvFile(
  projectDir: string,
  walletAddress: string | null | undefined,
  opts: EnsureVerse8EnvOptions = {},
): EnsureVerse8EnvResult {
  const envPath = path.join(projectDir, ".env");
  const tool = opts.tool ?? "verse8_attach";

  if (!walletAddress) {
    return {
      status: "skipped-not-logged-in",
      hint: `No walletAddress available (token missing or verify failed). To log in: ${LOGIN_HINT}; then re-run ${tool}.`,
    };
  }

  const raw = loadRaw(envPath);
  const existing = parseDotenv(raw);
  // An empty value (`KEY=`, `export KEY=`, `KEY= # note`) is no value: the
  // CLI and the client treat it as unset, so it is filled like a missing key.
  const existingAccount = existing.get(ACCOUNT_KEY) || undefined;
  const existingVerse = existing.get(VERSE_KEY) || undefined;

  // Explicit override — write both keys from the currently logged-in wallet.
  if (opts.overwrite === true) {
    const account = walletAddress;
    const verse = `${walletAddress}-${Date.now()}`;
    const body = upsertEnvLines(raw, [
      [ACCOUNT_KEY, account],
      [VERSE_KEY, verse],
    ]);
    writeAtomic(projectDir, envPath, body, tool);
    return { status: "overwrote", account, verse, path: envPath };
  }

  // Account exists AND disagrees with current login — preserve, hint.
  if (existingAccount && existingAccount !== walletAddress) {
    const hint =
      `.env at ${envPath} binds to account ${existingAccount}, but the currently logged-in wallet is ${walletAddress}. ` +
      `Preserving the file — verse8 considers ACCOUNT/VERSE immutable once set. ` +
      `To replace intentionally (e.g. you swapped accounts and want the old .env gone), run: ` +
      `verse8_attach({projectDir: "${projectDir}", overwriteEnv: true}) — this mints a fresh VITE_AGENT8_VERSE timestamp under the new account.`;
    console.error(`[verse8-env] ${hint}`);
    return {
      status: "mismatch-preserved",
      existingAccount,
      currentAccount: walletAddress,
      path: envPath,
      hint,
    };
  }

  // Resolve effective account — prefer the existing value (spec: once set,
  // immutable), fall back to the current login.
  const account = existingAccount ?? walletAddress;
  // Reuse existing VERSE verbatim if it's set (timestamp stays stable).
  // Otherwise mint a fresh one anchored to the account prefix.
  const verse = existingVerse ?? `${account}-${Date.now()}`;

  const alreadyHas = existingAccount && existingVerse;
  if (alreadyHas) {
    return {
      status: "already-present",
      account,
      verse,
      path: envPath,
    };
  }

  const updates: Array<[string, string]> = [];
  if (!existingAccount) updates.push([ACCOUNT_KEY, account]);
  if (!existingVerse) updates.push([VERSE_KEY, verse]);
  const body = upsertEnvLines(raw, updates);
  writeAtomic(projectDir, envPath, body, tool);

  return {
    status: raw.trim().length === 0 ? "created" : "added-missing",
    account,
    verse,
    path: envPath,
  };
}

/**
 * Cheap read-only lookup for the ACCOUNT value without touching disk
 * beyond the .env file. Used by checkpoint/preview's lazy self-heal to
 * skip a verifyToken() round trip when the local copy already has a
 * valid wallet binding.
 */
export function readEnvAccount(projectDir: string): string | null {
  const envPath = path.join(projectDir, ".env");
  const raw = loadRaw(envPath);
  if (!raw) return null;
  const map = parseDotenv(raw);
  return map.get(ACCOUNT_KEY) || null;
}

/**
 * Symmetric helper to `readEnvAccount`. Returns the raw VITE_AGENT8_VERSE
 * value, or null if `.env` is missing or the key is absent. Used by
 * verse8_upload_asset to tag uploads with the project's verse id.
 */
export function readEnvVerse(projectDir: string): string | null {
  const envPath = path.join(projectDir, ".env");
  const raw = loadRaw(envPath);
  if (!raw) return null;
  const map = parseDotenv(raw);
  return map.get(VERSE_KEY) || null;
}


/** `@agent8/deploy`'s own record of the verse / account, at the project root. */
export const AGENT8_LOCK_FILE = ".agent8.lock";

/**
 * A verse / account value that may be handed to `@agent8/deploy` as a flag
 * value and looked up as a preview verse: the character set `verse8_deploy`
 * has always accepted (inert under a Windows shell), and not starting with
 * `-` (the CLI would read `--verse --prod` as a missing value followed by
 * another flag). The publish deploy, the preview deploy and the preview
 * lookups use this one rule, so a value one of them accepts the others do not
 * refuse. `.` is allowed: the lookups encode the verse into one URL segment
 * that always ends in `-preview`.
 */
export function isSafeCliValue(value: string): boolean {
  return /^[A-Za-z0-9_.-]+$/.test(value) && !value.startsWith("-");
}

/** Shown instead of an `.agent8.lock` or env-file value that fails `isSafeCliValue`. */
export const UNUSABLE_VALUE = "(unusable value)";

/**
 * A verse / account value as it may appear in a result or hint. Other tooling
 * (or a cloned repository) can write `.agent8.lock` and the env files, so a
 * value that is not a plain id is not echoed: it would end up in text the
 * agent reads as advice.
 */
export function shownValue(value: string): string;
export function shownValue(value: string | null): string | null;
export function shownValue(value: string | null): string | null {
  return value === null || isSafeCliValue(value) ? value : UNUSABLE_VALUE;
}

/**
 * The env files Vite loads for the dev server (mode `development`), highest
 * priority first. A key set in an earlier file wins over the later ones, so
 * a `.env.local` verse is the one the game client connects to even when
 * `.env` names another.
 */
export const CLIENT_ENV_FILES = [".env.development.local", ".env.development", ".env.local", ".env"] as const;

export interface EnvValue {
  /** The value; null when no file sets it or the winning file sets it empty. */
  value: string | null;
  /** The file the value came from; null when no file sets the key. */
  file: string | null;
}

/**
 * `key` as resolved from `files` (highest priority first): the first file
 * that sets the key wins, even with an empty value, as in Vite's loader.
 */
export function readEnvValue(projectDir: string, key: string, files: readonly string[] = CLIENT_ENV_FILES): EnvValue {
  for (const file of files) {
    const map = parseDotenv(loadRaw(path.join(projectDir, file)));
    if (map.has(key)) return { value: map.get(key) || null, file };
  }
  return { value: null, file: null };
}

/** The raw `.agent8.lock` body, or null when there is none. */
export function readAgent8Lock(projectDir: string): string | null {
  try {
    return fs.readFileSync(path.join(projectDir, AGENT8_LOCK_FILE), "utf8");
  } catch {
    return null;
  }
}

/**
 * The verse verse8_preview deploys the game server to (`<verse>-preview`):
 * the client's VITE_AGENT8_VERSE (Vite's dev order) when set, since the
 * preview deploy passes it as `--verse`. Without it the deploy passes no
 * flag and `@agent8/deploy` resolves `.agent8.lock` > `.env`, so this does
 * too — also when a higher file sets the key empty, which hides `.env` from
 * the client but not from the CLI. `file` is where the value came from.
 */
export function readPreviewVerse(projectDir: string): EnvValue {
  const client = readEnvValue(projectDir, VERSE_KEY);
  return client.value ? client : readCliFallback(projectDir, VERSE_KEY);
}

/**
 * What `@agent8/deploy` uses for `key` when it gets no flag: `.agent8.lock`,
 * else `.env` (its resolve-config). A value that is not a plain id comes
 * back as `UNUSABLE_VALUE`.
 */
export function readCliFallback(projectDir: string, key: typeof VERSE_KEY | typeof ACCOUNT_KEY): EnvValue {
  const lockValue = parseDotenv(readAgent8Lock(projectDir) ?? "").get(key);
  if (lockValue) return { value: shownValue(lockValue), file: AGENT8_LOCK_FILE };
  const env = readEnvValue(projectDir, key, [".env"]);
  return env.value ? { value: shownValue(env.value), file: env.file } : { value: null, file: null };
}

export interface VerseSourceDifference {
  key: typeof VERSE_KEY | typeof ACCOUNT_KEY;
  /** The env-file value; null when the key is absent or empty there; `UNUSABLE_VALUE` when it is not a plain id. */
  env: string | null;
  /** The env file `env` came from; null when no file sets the key. */
  envFile: string | null;
  /**
   * `.agent8.lock` value (always set — an absent lock value is no
   * difference); `UNUSABLE_VALUE` when it is not a plain id.
   */
  lock: string;
}

/**
 * Where `.agent8.lock` names another verse / account than the env files.
 *
 * The env files are where verse8-mcp keeps the verse: attach writes `.env`,
 * the game client reads it through Vite (`files`, default the dev-server
 * order; the SDK connects to `<verse>-preview` during development) and
 * verse8_deploy publishes the `.env` value (it passes `[".env"]`).
 * `@agent8/deploy` however resolves each value as CLI flag > `.agent8.lock`
 * > `.env`, so a lock left behind by other tooling wins unless the value is
 * passed as a flag. An empty value counts as absent on both sides, as it
 * does in the CLI.
 */
export function verseSourceDifferences(
  projectDir: string,
  files: readonly string[] = CLIENT_ENV_FILES,
): VerseSourceDifference[] {
  const lock = parseDotenv(readAgent8Lock(projectDir) ?? "");
  const out: VerseSourceDifference[] = [];
  for (const key of [VERSE_KEY, ACCOUNT_KEY] as const) {
    const lockValue = lock.get(key);
    if (!lockValue) continue;
    const env = readEnvValue(projectDir, key, files);
    if (env.value !== lockValue) {
      out.push({ key, env: shownValue(env.value), envFile: env.file, lock: shownValue(lockValue) });
    }
  }
  return out;
}
