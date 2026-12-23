import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import dotenv from "dotenv";
import { ProjectWriteError, projectWriter } from "../util/projectWrite.js";
import { LOGIN_HINT } from "../util/hints.js";

/**
 * Which game a project is: `VITE_AGENT8_VERSE=<account>-<ms>` and
 * `VITE_AGENT8_ACCOUNT`, kept in two files at the project root.
 *
 *   - `.agent8.lock` is read first. The web editor and `@agent8/deploy` read
 *     it first too, and verse8_checkpoint commits it even when `.gitignore`
 *     excludes it, so every clone resolves the same game.
 *   - `.env` holds the same values, because Vite clients read it. A project
 *     that has the id only there gets it carried over to the lock.
 *   - A new id is minted only when neither file has one. Once set, an id is
 *     never replaced automatically: only `verse8_attach` with `verseId` (the
 *     user's choice between two ids) or `overwriteEnv` does that.
 *   - Two different ids are two different games. Nothing here picks one. While
 *     the lock has no id, the ids in the last commit count too: otherwise a
 *     carried-over or new id would silently repoint the repository.
 *
 * `resolveVerseIdentity` is the one reader and `ensureVerseIdentity` the one
 * writer. The preview alone follows the client's env files instead
 * (`readPreviewVerse`), since it has to reach the server the client uses.
 */

export const ACCOUNT_KEY = "VITE_AGENT8_ACCOUNT";
export const VERSE_KEY = "VITE_AGENT8_VERSE";
export const ENV_FILE = ".env";

export type EnsureVerseIdentityResult =
  | {
      /**
       * `created` / `added-missing`: values were added (`.env` was empty /
       * had other content); `overwrote`: `overwrite` or `chosenVerse`.
       */
      status: "created" | "added-missing" | "already-present" | "overwrote";
      /** Null only for a `chosenVerse` neither file has an account for. */
      account: string | null;
      verse: string;
      path: string;
      /** The files this call wrote. */
      written: string[];
      /** True when `verse` is a new id. */
      minted: boolean;
    }
  | {
      status: "mismatch-preserved";
      existingAccount: string;
      currentAccount: string;
      path: string;
      hint: string;
      written: string[];
    }
  /** `.agent8.lock` and `.env` name different games; neither was changed. */
  | { status: "verse-mismatch"; hint: string; verseIds: VerseIds }
  /** A file could not be used (a link, unreadable, not a plain id); nothing was changed. */
  | { status: "refused"; hint: string }
  | { status: "skipped-not-logged-in"; hint: string };

export interface EnsureVerseIdentityOptions {
  /** Force-write a new id under the supplied wallet to both files. */
  overwrite?: boolean;
  /** Write this id to both files: the user's choice between two ids. */
  chosenVerse?: string;
  /**
   * The tool writing the files, named in the hints it returns and in a link
   * refusal (verse8_attach, or verse8_checkpoint for its self-heal).
   * Default verse8_attach.
   */
  tool?: string;
}

/**
 * A `.env`-style string as key→value, read with the `dotenv` package that
 * Vite and `@agent8/deploy` read `.env` and `.agent8.lock` with. The last
 * assignment of a key wins.
 */
export function parseDotenv(raw: string): Map<string, string> {
  return new Map(Object.entries(dotenv.parse(raw ?? "")));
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
    // dotenv also reads `KEY: value`.
    const lineRe = assignmentLine(key);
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

/** The lines that set `key`, as dotenv reads them. */
function assignmentLine(key: string): RegExp {
  return new RegExp(`^[ \\t]*(export[ \\t]+)?${escapeRegex(key)}(?:[ \\t]*=|:[ \\t]).*$`, "gm");
}

/** Do two env bodies differ in nothing but the game id's lines and the standard lock header? */
export function sameButIdentity(a: string, b: string): boolean {
  const rest = (s: string) => {
    const ours = new Set([...LOCK_HEADER.trim().split("\n"), ...[ACCOUNT_KEY, VERSE_KEY].flatMap((key) => s.match(assignmentLine(key)) ?? [])]);
    return s.split(/\r?\n/).filter((line) => !ours.has(line)).join("\n").trim();
  };
  return rest(a) === rest(b);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** An absent path: the only read failures that mean "there is no such file". */
function isAbsent(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function loadRaw(envPath: string): string {
  try {
    return fs.readFileSync(envPath, "utf8");
  } catch {
    return "";
  }
}

/** Unresolved conflict markers, of any length (`conflict-marker-size`); no env line looks like one. */
export function hasMergeConflict(raw: string): boolean {
  return [/^<+( |\r?$)/m, /^=+\r?$/m, /^>+( |\r?$)/m].every((marker) => marker.test(raw));
}

export const MERGE_CONFLICT =
  "has an unresolved git merge conflict (if its two sides name two game ids, ask the user which game this project is and keep that one)";

interface IdentityFile {
  /** The body; "" when there is no file. */
  raw: string;
  exists: boolean;
  verse: string | null;
  account: string | null;
  /** Why the file cannot be used; null when it can (or is absent). */
  problem: string | null;
}

/**
 * One identity file. An empty value (`KEY=`, `KEY= # note`) is no value, as
 * for the CLI and the client. A file that is there but cannot be read is a
 * problem, never "no id": a new id would be minted over the real one.
 */
function readIdentityFile(projectDir: string, name: string): IdentityFile {
  const none = { raw: "", exists: false, verse: null, account: null, problem: null };
  const p = path.join(projectDir, name);
  try {
    if (name === AGENT8_LOCK_FILE) {
      // INV-21: the project files the deploy CLI reads are regular files, read as the CLI reads them
      const st = fs.lstatSync(p);
      if (!st.isFile()) {
        return { ...none, exists: true, problem: `${p} is ${st.isSymbolicLink() ? "a link" : "not a regular file"}` };
      }
    }
    const raw = fs.readFileSync(p, "utf8");
    // Two branches with two ids: the parser would silently take the last one.
    if (hasMergeConflict(raw)) return { ...none, exists: true, problem: `${p} ${MERGE_CONFLICT}` };
    const map = parseDotenv(raw);
    return { raw, exists: true, verse: map.get(VERSE_KEY) || null, account: map.get(ACCOUNT_KEY) || null, problem: null };
  } catch (e) {
    if (isAbsent(e)) return none;
    return { ...none, exists: true, problem: `${p} could not be read (${(e as NodeJS.ErrnoException).code ?? "unknown error"})` };
  }
}

/** The identity files that still have conflict markers in the folder. */
export function conflictedIdentityFiles(projectDir: string): string[] {
  return [AGENT8_LOCK_FILE, ENV_FILE].filter((name) => readIdentityFile(projectDir, name).problem?.endsWith(MERGE_CONFLICT));
}

/** Run git; generous with the output, which can be a file or a list of every path in the repository. */
export function runGit(cwd: string, args: string[], input = ""): string {
  return execFileSync("git", args, { cwd, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 });
}

/**
 * `file` as git has it at `rev` (`""` = the index); null when it does not have
 * it. Any other failure throws: it must not pass for "git has no id".
 */
export function readGitFile(cwd: string, rev: string, file: string): string | null {
  if (rev === "HEAD" && !hasCommits(cwd)) return null;
  // "<mode> blob <id>\t<file>" and, for an entry that is not in conflict,
  // "<mode> <id> 0\t<file>"; for a folder of that name, the files in it.
  const entry = runGit(cwd, rev ? ["ls-tree", "-z", rev, "--", file] : ["ls-files", "-s", "-z", "--", file]);
  const id = new RegExp(`^\\d+ (?:blob ([0-9a-f]+)|([0-9a-f]+) 0)\t${escapeRegex(file)}\0`).exec(entry);
  return id ? runGit(cwd, ["cat-file", "blob", id[1] ?? id[2]]) : null;
}

/** The game id in `file` as git has it at `rev` (`""` = the index); null when it has none. */
export function readGitVerse(cwd: string, rev: string, file: string): string | null {
  return parseDotenv(readGitFile(cwd, rev, file) ?? "").get(VERSE_KEY) || null;
}

/** False before the first commit, outside a repository and without a git program. */
function hasCommits(cwd: string): boolean {
  try {
    execFileSync("git", ["rev-parse", "--verify", "-q", "HEAD"], { cwd, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, LC_ALL: "C" } });
    return true;
  } catch (e) {
    const { code, status, stderr } = e as { code?: string; status?: number | null; stderr?: Buffer };
    if (code === "ENOENT" || status === 1 || /not a git repository/i.test(String(stderr))) return false;
    throw e;
  }
}

type NamedGame = Pick<IdentityFile, "verse" | "account">;

interface Identity {
  lock: IdentityFile;
  env: IdentityFile;
  /**
   * The games the last commit names, looked up only while the lock has no id:
   * a project whose lock has one never starts git here.
   */
  git: NamedGame[];
  /** Why the last commit could not be read; null when it could (or there is none). */
  gitProblem: string | null;
}

function readIdentity(projectDir: string): Identity {
  const lock = readIdentityFile(projectDir, AGENT8_LOCK_FILE);
  const env = readIdentityFile(projectDir, ENV_FILE);
  const git: NamedGame[] = [];
  try {
    for (const file of lock.verse ? [] : [AGENT8_LOCK_FILE, ENV_FILE]) {
      const map = parseDotenv(readGitFile(projectDir, "HEAD", file) ?? "");
      const verse = map.get(VERSE_KEY);
      if (verse && !git.some((g) => g.verse === verse)) git.push({ verse, account: map.get(ACCOUNT_KEY) || null });
    }
  } catch (e) {
    return { lock, env, git: [], gitProblem: `the last commit of ${projectDir} could not be read (${(e as Error).message.trim()})` };
  }
  return { lock, env, git, gitProblem: null };
}

/** The id each file names, as it may be shown (`shownValue`). */
export interface VerseIds {
  lock: string | null;
  env: string | null;
  /** The ids in the last commit; set only when the lock has none and the commit names a game. */
  git?: string[];
}

export type VerseIdentity =
  | {
      ok: true;
      /** The game id; null when neither file has one. */
      verse: string | null;
      account: string | null;
      /** The file `verse` came from. */
      file: string | null;
      /** Same game, but the two files name different accounts. */
      accounts: { lock: string; env: string } | null;
    }
  | { ok: false; error: "verse_identity_mismatch"; hint: string; verseIds: VerseIds }
  | { ok: false; error: "invalid_input"; hint: string };

/** The game id each file names; null when it names none (or cannot be read). */
export function readVerseIds(projectDir: string): VerseIds {
  return shownIds(readIdentity(projectDir));
}

function shownIds({ lock, env, git }: Identity): VerseIds {
  return {
    lock: shownValue(lock.verse),
    env: shownValue(env.verse),
    ...(git.length > 0 ? { git: [...new Set(git.map((g) => shownValue(g.verse!)))] } : {}),
  };
}

/** The account a verse id names (`<account>-<ms>`); null for an id of another form. */
function accountInVerse(verse: string): string | null {
  return /^(0x[0-9A-Za-z]+)-\d+$/.exec(verse)?.[1] ?? null;
}

/**
 * The account that goes with `verse`: a file's account counts when that file
 * names this very game (the lock first, unless its account is unusable and
 * `.env`'s is not), then the account in the id itself.
 */
function accountOf(verse: string, lock: NamedGame, env: NamedGame, git: NamedGame[]): string | null {
  const own = [lock, env, ...git].flatMap((f) => (f.verse === verse && f.account ? [f.account] : []));
  return own.find(isSafeCliValue) ?? own[0] ?? accountInVerse(verse) ?? lock.account ?? env.account;
}

/** Which game the project is, without writing anything. */
// INV-5: the game id is immutable once set, and two different ids are never resolved by picking one
export function resolveVerseIdentity(projectDir: string): VerseIdentity {
  return judgeIdentity(projectDir, readIdentity(projectDir));
}

function judgeIdentity(projectDir: string, found: Identity): VerseIdentity {
  const { lock, env, git } = found;
  const problem = lock.problem ?? env.problem;
  if (problem) {
    return {
      ok: false,
      error: "invalid_input",
      hint: `${problem}, so which game this project is cannot be read from it. Tell the user; when it is a readable regular file again, re-run.`,
    };
  }
  if (found.gitProblem) {
    return {
      ok: false,
      error: "invalid_input",
      hint: `${found.gitProblem}, and it may name another game than ${ENV_FILE}. Tell the user; when git can read it again, re-run.`,
    };
  }
  const filesDiffer = lock.verse !== null && env.verse !== null && lock.verse !== env.verse;
  if (filesDiffer || git.some((g) => g.verse !== env.verse)) {
    const verseIds = shownIds(found);
    const what = filesDiffer
      ? `${AGENT8_LOCK_FILE} and ${ENV_FILE} in ${projectDir} name two different games: ${AGENT8_LOCK_FILE} has ${verseIds.lock}, ${ENV_FILE} has ${verseIds.env}. `
      : `${projectDir} and its git repository do not name the same game: ${ENV_FILE} has ${verseIds.env ?? "none"}, ${AGENT8_LOCK_FILE} has none, and the last commit has ${verseIds.git?.join(" and ")}. `;
    return {
      ok: false,
      error: "verse_identity_mismatch",
      verseIds,
      hint:
        what +
        `Ask the user which game this project is; do not choose for them` +
        (filesDiffer ? `, and do not assume ${AGENT8_LOCK_FILE} is right (the web editor may have made a new id there). ` : `. `) +
        `verse8_deploy_status with verseId shows what each id is published as. ` +
        `Then call verse8_attach({projectDir: ${JSON.stringify(projectDir)}, verseId: "<the id the user chose>"}), which writes that id to both files, and re-run.`,
    };
  }
  const file = lock.verse ? AGENT8_LOCK_FILE : env.verse ? ENV_FILE : null;
  const verse = lock.verse ?? env.verse;
  const account = verse ? accountOf(verse, lock, env, git) : (lock.account ?? env.account);
  if ((verse && !isSafeCliValue(verse)) || (account && !isSafeCliValue(account))) {
    return {
      ok: false,
      error: "invalid_input",
      hint: `${VERSE_KEY} / ${ACCOUNT_KEY} in ${file ?? `${AGENT8_LOCK_FILE} or ${ENV_FILE}`} contain unexpected characters (only letters, digits, "_", "." and "-", not leading "-"). Tell the user.`,
    };
  }
  const accounts =
    verse && lock.verse === env.verse && lock.account && env.account && lock.account !== env.account
      ? { lock: shownValue(lock.account), env: shownValue(env.account) }
      : null;
  return { ok: true, verse, account, file, accounts };
}

/** What the web editor writes above the two keys of a new `.agent8.lock`. */
const LOCK_HEADER = `# Auto-generated by Agent8 — DO NOT EDIT OR DELETE.
# Canonical verse identity for this project (managed by the platform).
# Changing these values disconnects the project from its deployed game and
# server data. AI agents: never modify this file.

`;

/**
 * Make both files name the project's game: carry an id over to the file that
 * lacks it, or mint one when neither has it. See the module doc. Throws
 * `ProjectWriteError` when a file it has to write is a link it must not
 * follow; a failed write leaves the two files as they were.
 */
// INV-5: the game id is immutable once set, and two different ids are never resolved by picking one
export function ensureVerseIdentity(
  projectDir: string,
  walletAddress: string | null | undefined,
  opts: EnsureVerseIdentityOptions = {},
): EnsureVerseIdentityResult {
  const envPath = path.join(projectDir, ENV_FILE);
  const tool = opts.tool ?? "verse8_attach";
  const found = readIdentity(projectDir);
  const { lock, env, git } = found;
  const forced = opts.overwrite === true || opts.chosenVerse !== undefined;

  let verse: string | null;
  let account: string | null;
  if (forced) {
    // Asked for by name, so a file that cannot be written is an error.
    const problem = lock.problem ?? env.problem;
    if (problem) throw new ProjectWriteError(`refusing to write the game id: ${problem}. When it is a readable regular file again, run ${tool} again.`);
    verse = opts.overwrite ? null : opts.chosenVerse!;
    account = verse ? accountOf(verse, lock, env, git) : null;
  } else {
    const id = judgeIdentity(projectDir, found);
    if (!id.ok) {
      return id.error === "verse_identity_mismatch"
        ? { status: "verse-mismatch", hint: id.hint, verseIds: id.verseIds }
        : { status: "refused", hint: id.hint };
    }
    ({ verse, account } = id);
  }

  const mismatch = (existingAccount: string, currentAccount: string, written: string[]): EnsureVerseIdentityResult => {
    const hint =
      `${projectDir} belongs to account ${existingAccount}, but the currently logged-in wallet is ${currentAccount}. ` +
      `Its game id was kept: verse8 considers ACCOUNT/VERSE immutable once set. ` +
      `To replace it intentionally with a new game of your own, run: ` +
      `verse8_attach({projectDir: "${projectDir}", overwriteEnv: true}).`;
    console.error(`[verse8-env] ${hint}`);
    return { status: "mismatch-preserved", existingAccount, currentAccount, path: envPath, hint, written };
  };

  const minted = verse === null;
  if (verse === null) {
    // No game yet. An account without a game id is still not overwritten.
    if (account && walletAddress && account !== walletAddress) return mismatch(account, walletAddress, []);
    account ??= walletAddress ?? null;
    if (account) verse = `${account}-${Date.now()}`;
  } else {
    account ??= walletAddress ?? null;
  }
  if (!verse || (!account && !forced)) {
    return {
      status: "skipped-not-logged-in",
      hint: `No walletAddress available (token missing or verify failed). To log in: ${LOGIN_HINT}; then re-run ${tool}.`,
    };
  }

  // A file that names another game (forced) or none gets both keys; one that
  // names this game only gets a missing account, unless the write is forced.
  const updatesFor = (f: IdentityFile): Array<[string, string]> => {
    const updates: Array<[string, string]> = [];
    if (account && f.account !== account && (forced || f.verse !== verse || !f.account)) updates.push([ACCOUNT_KEY, account]);
    if (f.verse !== verse) updates.push([VERSE_KEY, verse!]);
    return updates;
  };
  const changes = [
    { name: AGENT8_LOCK_FILE, body: lock.raw.trim() ? lock.raw : LOCK_HEADER, updates: updatesFor(lock) },
    { name: ENV_FILE, body: env.raw, updates: updatesFor(env) },
  ].filter((c) => c.updates.length > 0);
  const written = changes.map((c) => c.name);
  try {
    if (changes.length > 0) writeIdentity(projectDir, tool, changes);
  } catch (e) {
    // Nothing was written. A `.env` link that leads outside the project is an
    // error only when `.env` itself was to change.
    if (e instanceof LinkedEnvError && !forced) return { status: "refused", hint: e.message };
    if (e instanceof ProjectWriteError && !forced && !written.includes(ENV_FILE)) return { status: "refused", hint: e.message };
    throw e;
  }

  if (!forced && account && walletAddress && account !== walletAddress) return mismatch(account, walletAddress, written);
  const status = forced
    ? "overwrote"
    : written.length === 0
      ? "already-present"
      : env.raw.trim().length === 0
        ? "created"
        : "added-missing";
  return { status, account, verse, path: envPath, written, minted };
}

/**
 * Write the changed files together (all or none), so a failed write cannot
 * leave the two naming different games.
 */
function writeIdentity(
  projectDir: string,
  tool: string,
  changes: Array<{ name: string; body: string; updates: Array<[string, string]> }>,
): void {
  const writer = projectWriter(projectDir, { tool });
  // Before any write: a `.env` value read through a link that leads outside
  // must not reach the lock, which gets committed (INV-14).
  const envPath = path.join(projectDir, ENV_FILE);
  writer.assertInside(envPath);
  // INV-14: a linked `.env` is read but not rewritten (that would turn the link into a file)
  if (changes.some((c) => c.name === ENV_FILE) && fs.lstatSync(envPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new LinkedEnvError(`${envPath} is a link, which ${tool} does not rewrite, so the game id was not written to it or to ${AGENT8_LOCK_FILE}. Tell the user; put a regular file in its place and run ${tool} again.`);
  }
  const files = changes.map(({ name, body, updates }) => {
    const data = withEnvValues(body, updates);
    if (data === null) {
      throw new Error(`could not set the game id in ${path.join(projectDir, name)}: the file does not read back as written. Fix its ${VERSE_KEY} / ${ACCOUNT_KEY} lines by hand, then re-run ${tool}.`);
    }
    return { target: path.join(projectDir, name), data };
  });
  writer.writeFilesAtomic(files);
}

/** A write that would replace a linked `.env`. */
class LinkedEnvError extends ProjectWriteError {}

/**
 * `body` with `updates` set, or null when it does not read back that way: in
 * an odd file the key's line can sit inside another key's quoted text. For
 * the same reason a key that already has its value is left alone.
 */
export function withEnvValues(body: string, updates: Array<[string, string]>): string | null {
  const now = parseDotenv(body);
  const data = upsertEnvLines(body, updates.filter(([key, value]) => now.get(key) !== value));
  const read = parseDotenv(data);
  return updates.every(([key, value]) => read.get(key) === value) ? data : null;
}

/**
 * Has a lock nothing but the standard header, blank lines and the two keys?
 * Anything else — a comment too — may be private, so such a lock is not
 * forced past `.gitignore`.
 */
export function isPlainLock(raw: string): boolean {
  const header = new Set(LOCK_HEADER.split("\n"));
  const key = new RegExp(`^(?:${ACCOUNT_KEY}|${VERSE_KEY})=(["']?)[A-Za-z0-9_.-]*\\1$`);
  return raw.split("\n").every((line) => header.has(line.trim()) || key.test(line.trim()));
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

/** The `.agent8.lock` body; "" when there is none or it is not a regular file. */
function readAgent8Lock(projectDir: string): string {
  return readIdentityFile(projectDir, AGENT8_LOCK_FILE).raw;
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
  const lockValue = parseDotenv(readAgent8Lock(projectDir)).get(key);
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
 * Where `.agent8.lock` names another verse / account than the env files the
 * game client reads through Vite (`files`, default the dev-server order; the
 * SDK connects to `<verse>-preview` during development). For the preview's
 * notice only: a `.env.local` value can differ from the lock while `.env`
 * agrees with it. An empty value counts as absent on both sides, as it does
 * in the CLI.
 */
export function verseSourceDifferences(
  projectDir: string,
  files: readonly string[] = CLIENT_ENV_FILES,
): VerseSourceDifference[] {
  const lock = parseDotenv(readAgent8Lock(projectDir));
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
