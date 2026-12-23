// Which game a project is: `.agent8.lock` first, `.env` its mirror. The two
// files are brought into line when only one has an id, the lock reaches the
// repository even when `.gitignore` excludes it, and two different ids stop
// the tools that act on the published game until the user chooses.

import { test } from "node:test";
import assert from "node:assert/strict";
import nodeFs, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

import { ensureVerseIdentity, readVerseIds, resolveVerseIdentity } from "../../dist/context/envFile.js";
import { applyAttachmentArtifacts, attachInputSchema, runAttach } from "../../dist/tools/attach.js";
import { runCheckpoint } from "../../dist/tools/checkpoint.js";
import { runDeploy, deployInputSchema } from "../../dist/tools/deploy.js";
import { deployInputProblem } from "../../dist/tools/deployGuard.js";
import { parseV8CommitMessage } from "../../dist/format/v8CommitMessage.js";
import { resolveVerseContext } from "../../dist/tools/verseContext.js";

const A = "0xaaa-1700000000001";
const B = "0xbbb-1700000000002";
const isWin = process.platform === "win32";

const ids = (verse, account = verse.split("-")[0]) => `VITE_AGENT8_ACCOUNT=${account}\nVITE_AGENT8_VERSE=${verse}\n`;

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

const read = (dir, name) => fs.readFileSync(path.join(dir, name), "utf8");
const write = (dir, name, body) => fs.writeFileSync(path.join(dir, name), body);
const exists = (dir, name) => fs.existsSync(path.join(dir, name));
const committed = (dir) => git(dir, "ls-tree", "-r", "--name-only", "HEAD").split("\n").sort();
const lastCommit = (dir) => git(dir, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean).sort();
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "verse8-identity-")));

/** A project whose `.gitignore` excludes both identity files; pushes go to a local bare repo. */
function makeProject({ env, lock, ignore = ".env*\n/.agent8.lock\n" } = {}) {
  const root = tmp();
  const bare = path.join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  const dir = path.join(root, "proj");
  fs.mkdirSync(path.join(dir, ".verse8"), { recursive: true });
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  git(dir, "config", "core.autocrlf", "false");
  git(dir, "remote", "add", "origin", "https://gitlab.verse8.io/u/demo.git");
  git(dir, "remote", "set-url", "--push", "origin", bare);
  write(dir, ".verse8/project.json", JSON.stringify({ version: 1, projectId: "demo" }));
  write(dir, ".gitignore", ignore);
  write(dir, "game.js", "v1\n");
  if (env !== undefined) write(dir, ".env", env);
  if (lock !== undefined) write(dir, ".agent8.lock", lock);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return { dir, bare, root };
}

function withToken(fn) {
  const saved = process.env.VERSE8_ACCESS_TOKEN;
  process.env.VERSE8_ACCESS_TOKEN = "test-token";
  return Promise.resolve(fn()).finally(() => {
    if (saved === undefined) delete process.env.VERSE8_ACCESS_TOKEN;
    else process.env.VERSE8_ACCESS_TOKEN = saved;
  });
}

const checkpoint = (dir, extra = {}) =>
  withToken(() => runCheckpoint({ projectDir: dir, skipAttachCheck: true, useAutoToolLog: false, message: "[verse8] test", ...extra }, dir));

const attach = (dir, extra = {}) => runAttach(attachInputSchema.parse({ projectDir: dir, ...extra }), dir);

const deploy = (dir, extra = {}) =>
  withToken(() => runDeploy(deployInputSchema.parse({ projectDir: dir, skipAttachCheck: true, ...extra }), dir));

function tryLink(target, link, t) {
  try {
    fs.symlinkSync(target, link);
    return true;
  } catch (e) {
    if (!isWin) throw e;
    t.skip("file symlinks need privilege on this Windows host");
    return false;
  }
}

// ── resolver ────────────────────────────────────────────────────────────────

test("resolveVerseIdentity: the lock first, then .env; .env.local does not count", () => {
  const dir = tmp();
  assert.deepEqual(resolveVerseIdentity(dir), { ok: true, verse: null, account: null, file: null, accounts: null });
  write(dir, ".env.local", ids(B));
  write(dir, ".env", ids(A));
  assert.deepEqual(resolveVerseIdentity(dir), { ok: true, verse: A, account: "0xaaa", file: ".env", accounts: null });
  write(dir, ".agent8.lock", ids(A));
  assert.equal(resolveVerseIdentity(dir).file, ".agent8.lock");
  fs.rmSync(path.join(dir, ".env"));
  assert.equal(resolveVerseIdentity(dir).verse, A);
});

// INV-5: the game id is immutable once set, and two different ids are never resolved by picking one
test("resolveVerseIdentity: two ids → verse_identity_mismatch naming both and the way to choose", () => {
  const dir = tmp();
  write(dir, ".agent8.lock", ids(A));
  write(dir, ".env", ids(B));
  const r = resolveVerseIdentity(dir);
  assert.equal(r.error, "verse_identity_mismatch");
  assert.deepEqual(r.verseIds, { lock: A, env: B });
  assert.match(r.hint, /Ask the user which game/);
  assert.match(r.hint, /verse8_attach\(\{projectDir: .*, verseId: /);
});

test("resolveVerseIdentity: a lock with one of the two keys", () => {
  const dir = tmp();
  // Only the id: the account comes from .env when it names the same game.
  write(dir, ".agent8.lock", `VITE_AGENT8_VERSE=${A}\n`);
  write(dir, ".env", ids(A));
  assert.equal(resolveVerseIdentity(dir).account, "0xaaa");
  fs.rmSync(path.join(dir, ".env"));
  assert.equal(resolveVerseIdentity(dir).account, "0xaaa", "read from the id itself");
  // Only an account: it is no game id, so .env's id is used with .env's account.
  write(dir, ".agent8.lock", "VITE_AGENT8_ACCOUNT=0xccc\n");
  write(dir, ".env", ids(B));
  const r = resolveVerseIdentity(dir);
  assert.deepEqual([r.verse, r.account], [B, "0xbbb"]);
});

test("resolveVerseIdentity: an id with unexpected characters is refused and not echoed", () => {
  const dir = tmp();
  write(dir, ".agent8.lock", "VITE_AGENT8_ACCOUNT=0xaaa\nVITE_AGENT8_VERSE=--prod;rm\n");
  const r = resolveVerseIdentity(dir);
  assert.equal(r.error, "invalid_input");
  assert.doesNotMatch(r.hint, /--prod/);
  write(dir, ".env", ids(A));
  const two = resolveVerseIdentity(dir);
  assert.equal(two.error, "verse_identity_mismatch");
  assert.equal(two.verseIds.lock, "(unusable value)");
});

// INV-21: the project files the deploy CLI reads are regular files, read as the CLI reads them
test("a lock that is a link or a folder is refused for reading and writing", (t) => {
  const { dir, root } = makeProject({ env: ids(A) });
  fs.mkdirSync(path.join(dir, ".agent8.lock"));
  assert.equal(resolveVerseIdentity(dir).error, "invalid_input");
  assert.equal(ensureVerseIdentity(dir, "0xaaa").status, "refused");
  fs.rmdirSync(path.join(dir, ".agent8.lock"));

  const outside = path.join(root, "outside");
  fs.writeFileSync(outside, ids(B));
  if (!tryLink(outside, path.join(dir, ".agent8.lock"), t)) return;
  assert.match(resolveVerseIdentity(dir).hint, /is a link/);
  assert.deepEqual(readVerseIds(dir), { lock: null, env: A });
  assert.equal(ensureVerseIdentity(dir, "0xaaa").status, "refused");
  assert.throws(() => ensureVerseIdentity(dir, "0xaaa", { overwrite: true }), /is a link/);
  assert.equal(fs.readFileSync(outside, "utf8"), ids(B));
  assert.equal(read(dir, ".env"), ids(A));
});

test("an identity file that cannot be read is an error, never a reason for a new id", { skip: isWin || process.getuid?.() === 0 }, () => {
  const dir = tmp();
  write(dir, ".agent8.lock", ids(A));
  fs.chmodSync(path.join(dir, ".agent8.lock"), 0);
  const r = ensureVerseIdentity(dir, "0xaaa");
  fs.chmodSync(path.join(dir, ".agent8.lock"), 0o644);
  assert.equal(r.status, "refused");
  assert.equal(exists(dir, ".env"), false);
});

// ── writer ──────────────────────────────────────────────────────────────────

test("ensureVerseIdentity: an id only in .env is carried over to a lock in the editor's format", () => {
  const dir = tmp();
  write(dir, ".env", `# mine\nOTHER=1\n${ids(A)}`);
  const r = ensureVerseIdentity(dir, "0xaaa");
  assert.equal(r.verse, A);
  assert.equal(r.minted, false);
  assert.deepEqual(r.written, [".agent8.lock"]);
  assert.equal(read(dir, ".env"), `# mine\nOTHER=1\n${ids(A)}`, ".env untouched");
  assert.equal(
    read(dir, ".agent8.lock"),
    "# Auto-generated by Agent8 — DO NOT EDIT OR DELETE.\n" +
      "# Canonical verse identity for this project (managed by the platform).\n" +
      "# Changing these values disconnects the project from its deployed game and\n" +
      "# server data. AI agents: never modify this file.\n\n" +
      `VITE_AGENT8_ACCOUNT=0xaaa\nVITE_AGENT8_VERSE=${A}\n`,
  );
  assert.equal(ensureVerseIdentity(dir, "0xaaa").status, "already-present");
});

test("ensureVerseIdentity: an id only in the lock is mirrored to .env, not replaced by a new one", () => {
  const dir = tmp();
  write(dir, ".agent8.lock", ids(A));
  write(dir, ".env", "OTHER=1\n");
  const r = ensureVerseIdentity(dir, "0xccc");
  assert.equal(r.status, "mismatch-preserved", "another account's login does not change the game");
  assert.equal(read(dir, ".env"), `OTHER=1\n${ids(A)}`);
  assert.equal(read(dir, ".agent8.lock"), ids(A));
});

test("ensureVerseIdentity: neither file has an id → one new id in both", () => {
  const dir = tmp();
  const r = ensureVerseIdentity(dir, "0xaaa");
  assert.equal(r.minted, true);
  assert.deepEqual(readVerseIds(dir), { lock: r.verse, env: r.verse });
});

test("ensureVerseIdentity: two ids → nothing written; overwrite makes one new id in both", () => {
  const dir = tmp();
  write(dir, ".agent8.lock", ids(A));
  write(dir, ".env", ids(B));
  assert.equal(ensureVerseIdentity(dir, "0xaaa").status, "verse-mismatch");
  assert.deepEqual([read(dir, ".agent8.lock"), read(dir, ".env")], [ids(A), ids(B)]);
  const r = ensureVerseIdentity(dir, "0xccc", { overwrite: true });
  assert.match(r.verse, /^0xccc-\d+$/);
  assert.deepEqual(readVerseIds(dir), { lock: r.verse, env: r.verse });
  assert.match(read(dir, ".agent8.lock"), /VITE_AGENT8_ACCOUNT=0xccc/);
});

test("ensureVerseIdentity: when the second file cannot be replaced, the first is put back", () => {
  const dir = tmp();
  const real = fs.renameSync;
  for (const lock of [undefined, ids(A)]) {
    if (lock) write(dir, ".agent8.lock", lock);
    write(dir, ".env", "OTHER=1\n");
    nodeFs.renameSync = (from, to) => {
      if (path.basename(to) === ".env") throw Object.assign(new Error("EPERM: test"), { code: "EPERM" });
      return real(from, to);
    };
    syncBuiltinESMExports();
    try {
      assert.throws(() => ensureVerseIdentity(dir, "0xccc", { overwrite: true }), /EPERM/);
    } finally {
      nodeFs.renameSync = real;
      syncBuiltinESMExports();
    }
    assert.equal(exists(dir, ".agent8.lock") ? read(dir, ".agent8.lock") : undefined, lock);
    assert.equal(read(dir, ".env"), "OTHER=1\n");
    assert.deepEqual(fs.readdirSync(dir).sort(), lock ? [".agent8.lock", ".env"] : [".env"], "no temp files left");
  }
});

test("ensureVerseIdentity: when the first file cannot be put back either, its old content is kept and named", () => {
  const dir = tmp();
  write(dir, ".agent8.lock", ids(A));
  write(dir, ".env", ids(A));
  const real = fs.renameSync;
  let locks = 0;
  nodeFs.renameSync = (from, to) => {
    if (path.basename(to) === ".env" || ++locks > 1) throw new Error("EPERM: test");
    return real(from, to);
  };
  syncBuiltinESMExports();
  let error;
  try {
    ensureVerseIdentity(dir, "0xccc", { overwrite: true });
  } catch (e) {
    error = e;
  } finally {
    nodeFs.renameSync = real;
    syncBuiltinESMExports();
  }
  const kept = /its old content is in (.+?)\)/.exec(error?.message)?.[1];
  assert.equal(fs.readFileSync(kept, "utf8"), ids(A));
  assert.equal(resolveVerseIdentity(dir).error, "verse_identity_mismatch", "a publish stops until it is settled");
});

// ── the user's choice (verse8_attach verseId) ───────────────────────────────

test("runAttach verseId: writes the chosen id and its own account to both files, and nothing else", async () => {
  for (const [chosen, account] of [[A, "0xaaa"], [B, "0xbbb"]]) {
    const { dir } = makeProject({ lock: ids(A), env: `OTHER=1\n${ids(B)}` });
    const r = await attach(dir, { verseId: chosen });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.identity.verse, chosen);
    assert.deepEqual(resolveVerseIdentity(dir), { ok: true, verse: chosen, account, file: ".agent8.lock", accounts: null });
    assert.deepEqual(readVerseIds(dir), { lock: chosen, env: chosen });
    assert.match(read(dir, ".env"), /^OTHER=1$/m);
    assert.equal(exists(dir, "AGENTS.md"), false, "no other attach step ran");
  }
});

test("runAttach verseId: a private .env stays private", { skip: isWin }, async () => {
  const { dir } = makeProject({ lock: ids(A), env: ids(B) });
  fs.chmodSync(path.join(dir, ".env"), 0o600);
  assert.equal((await attach(dir, { verseId: A })).ok, true);
  assert.equal(fs.statSync(path.join(dir, ".env")).mode & 0o777, 0o600);
});

test("runAttach verseId: a third id, or overwriteEnv with it, changes nothing", async () => {
  const { dir } = makeProject({ lock: ids(A), env: ids(B) });
  for (const extra of [{ verseId: "0xccc-1" }, { verseId: A, overwriteEnv: true }]) {
    const r = await attach(dir, extra);
    assert.equal(r.error, "invalid_input");
  }
  assert.deepEqual(readVerseIds(dir), { lock: A, env: B });
  assert.throws(() => attachInputSchema.parse({ verseId: "--prod" }));
});

test("runAttach verseId: ids neither file has an account for are still brought into line", async () => {
  const { dir } = makeProject({ lock: "VITE_AGENT8_VERSE=game-one\n", env: "VITE_AGENT8_VERSE: game-two\n" });
  const r = await attach(dir, { verseId: "game-one" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(readVerseIds(dir), { lock: "game-one", env: "game-one" });
  assert.equal(read(dir, ".env"), "VITE_AGENT8_VERSE=game-one\n");
});

test("runAttach verseId: works in a linked worktree, where the full attach does not", async () => {
  const { dir, root } = makeProject({ ignore: "node_modules\n", lock: ids(A), env: ids(B) });
  const wt = path.join(root, "wt");
  git(dir, "worktree", "add", "-q", wt);
  assert.equal((await attach(wt)).ok, false);
  assert.equal((await attach(wt, { verseId: B })).ok, true);
  assert.deepEqual(readVerseIds(wt), { lock: B, env: B });
  assert.deepEqual(readVerseIds(dir), { lock: A, env: B });
});

test("attach: carries the id over, and a failure in a later step takes the lock away again", () => {
  const { dir } = makeProject({ env: ids(A) });
  assert.throws(() => applyAttachmentArtifacts(dir, { overwrite: false, walletAddress: "0xaaa", __failAfter: "env" }));
  assert.equal(exists(dir, ".agent8.lock"), false);
  const r = applyAttachmentArtifacts(dir, { overwrite: false, walletAddress: "0xaaa" });
  assert.deepEqual(r.env.written, [".agent8.lock"]);
  assert.equal(readVerseIds(dir).lock, A);
});

// ── verse8_checkpoint keeps the id in the repository ────────────────────────

test("runCheckpoint: an ignored lock is committed in every staging mode, an ignored .env in none", async () => {
  const modes = {
    default: {},
    files: { files: ["game.js"] },
    "files naming the lock": { files: ["game.js", ".agent8.lock"] },
  };
  for (const [name, extra] of Object.entries(modes)) {
    const { dir, bare, root } = makeProject({ env: ids(A) });
    write(dir, "game.js", "v2\n");
    write(dir, "other.js", "another session\n");
    const r = await checkpoint(dir, extra);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    assert.deepEqual(lastCommit(dir), name === "default" ? [".agent8.lock", "game.js", "other.js"] : [".agent8.lock", "game.js"], name);
    assert.equal(committed(dir).includes(".env"), false, name);
    // What the web editor, or any other clone, sees.
    const clone = path.join(root, "clone");
    execFileSync("git", ["clone", "-q", bare, clone]);
    assert.equal(resolveVerseIdentity(clone).verse, A, name);
  }
});

test("runCheckpoint stageAll:false: other changes still need `files` (the lock is not listed); the lock alone is committed", async () => {
  const { dir } = makeProject({ env: ids(A), ignore: ".env\n" });
  write(dir, "game.js", "v2\n");
  const stopped = await checkpoint(dir, { stageAll: false });
  assert.equal(stopped.error, "files_required");
  assert.deepEqual(stopped.changedFiles, ["game.js"]);
  assert.equal(git(dir, "diff", "--cached", "--name-only"), "");
  git(dir, "checkout", "--", "game.js");
  const alone = await checkpoint(dir, { stageAll: false });
  assert.equal(alone.ok, true, JSON.stringify(alone));
  assert.deepEqual(lastCommit(dir), [".agent8.lock"]);
  assert.equal((await checkpoint(dir, { stageAll: false })).error, "nothing_to_commit");
});

test("runCheckpoint stageAll:false: a tracked lock is listed when the user edited something else in it, in the folder or staged", async () => {
  for (const where of ["folder", "both", "staged"]) {
    const { dir } = makeProject({ lock: ids(A), env: ids(A), ignore: ".env\n" });
    write(dir, ".agent8.lock", `NOTE=1\n${ids(A)}`);
    if (where !== "folder") git(dir, "add", ".agent8.lock");
    if (where === "staged") write(dir, ".agent8.lock", ids(A));
    const r = await checkpoint(dir, { stageAll: false });
    assert.equal(r.error, "files_required", `${where}: ${JSON.stringify(r)}`);
    assert.deepEqual(r.changedFiles, [".agent8.lock"], where);
  }
  // Nor is a blank line in the user's quoted text ours.
  const quoted = makeProject({ lock: `NOTE="a\nb"\n${ids(A)}`, env: ids(A), ignore: ".env\n" }).dir;
  write(quoted, ".agent8.lock", `NOTE="a\n\nb"\n${ids(A)}`);
  assert.equal((await checkpoint(quoted, { stageAll: false })).error, "files_required");
  // A new id alone is not the caller's to list.
  const { dir } = makeProject({ lock: ids(A), env: ids(A), ignore: ".env\n" });
  ensureVerseIdentity(dir, "0xccc", { overwrite: true });
  assert.equal((await checkpoint(dir, { stageAll: false })).ok, true);
  assert.deepEqual(lastCommit(dir), [".agent8.lock"]);
});

test("runCheckpoint: a failed commit takes the force-added lock out of the index again", async () => {
  const { dir, root } = makeProject({ env: ids(A) });
  const hooks = path.join(root, "hooks");
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  git(dir, "config", "core.hooksPath", hooks);
  write(dir, "game.js", "v2\n");
  const r = await checkpoint(dir);
  assert.equal(r.error, "commit_failed");
  assert.equal(r.indexRestored, true);
  assert.equal(git(dir, "diff", "--cached", "--name-only"), "");
  assert.equal(readVerseIds(dir).lock, A, "the file itself stays for the next try");
});

/** Run `fn` with `verse8-mcp`, which the hooks verse8_attach installs call, on PATH. */
async function withHookCli(root, fn) {
  const cli = fileURLToPath(new URL("../../dist/index.js", import.meta.url)).split(path.sep).join("/");
  write(root, "verse8-mcp", `#!/bin/sh\nexec node "${cli}" "$@"\n`);
  fs.chmodSync(path.join(root, "verse8-mcp"), 0o755);
  const saved = process.env.PATH;
  process.env.PATH = root + path.delimiter + saved;
  try {
    return await fn();
  } finally {
    process.env.PATH = saved;
  }
}

test("runCheckpoint: the hooks verse8_attach installs let the lock through", async () => {
  const { dir, root } = makeProject({ env: ids(A) });
  assert.equal((await attach(dir)).ok, true);
  const r = await withHookCli(root, () =>
    checkpoint(dir, { skipAttachCheck: false, message: undefined, userPrompt: "add a game", model: "test-model", provider: "test" }),
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(lastCommit(dir).includes(".agent8.lock"));
});

test("runCheckpoint without a message: a commit of the id alone passes the real commit-msg hook; any other change is still refused", async () => {
  const { dir, root } = makeProject({ env: ids(A), ignore: "node_modules\n" });
  assert.equal((await attach(dir)).ok, true);
  // As before the upgrade: attached and committed, but no lock.
  fs.rmSync(path.join(dir, ".agent8.lock"));
  git(dir, "add", "-A");
  git(dir, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "attached");
  await withHookCli(root, async () => {
    const r = await checkpoint(dir, { skipAttachCheck: false, message: undefined });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.v8Format, true);
    assert.deepEqual(lastCommit(dir), [".agent8.lock"]);
    assert.equal(parseV8CommitMessage(git(dir, "show", "-s", "--format=%B")).workSummary, undefined, "it would become the suggested release note");
    // The same when git has an empty lock, which gets the standard header too.
    write(dir, ".agent8.lock", "");
    git(dir, "add", ".agent8.lock");
    git(dir, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "empty lock");
    const filled = await checkpoint(dir, { skipAttachCheck: false, message: undefined });
    assert.equal(filled.ok, true, JSON.stringify(filled));
    assert.match(git(dir, "show", "HEAD:.agent8.lock"), /^# Auto-generated/);
    // A new id in an .env written another way: quotes and an unfinished last line.
    write(dir, ".env", `KEEP=1\nVITE_AGENT8_ACCOUNT="0xaaa"\nVITE_AGENT8_VERSE="${A}"`);
    git(dir, "add", ".env");
    git(dir, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "quoted");
    ensureVerseIdentity(dir, "0xaaa", { overwrite: true });
    const again = await checkpoint(dir, { skipAttachCheck: false, message: undefined });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.deepEqual(lastCommit(dir), [".agent8.lock", ".env"]);
    // An .env edit is the user's change, not the id's.
    fs.appendFileSync(path.join(dir, ".env"), "OTHER=1\n");
    assert.equal((await checkpoint(dir, { skipAttachCheck: false, message: undefined })).error, "commit_failed");
  });
});

test("runCheckpoint files: a tracked .env with another id gets the new id in the commit, not the user's other edits", async () => {
  const { dir } = makeProject({ lock: ids(A), env: `KEEP=1\n${ids(A)}`, ignore: "node_modules\n" });
  const { verse } = ensureVerseIdentity(dir, "0xccc", { overwrite: true });
  fs.appendFileSync(path.join(dir, ".env"), "LOCAL_ONLY=2\n");
  // Also when git was told not to look at the file.
  git(dir, "update-index", "--assume-unchanged", ".env");
  write(dir, "game.js", "v2\n");
  const r = await checkpoint(dir, { files: ["game.js"] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(lastCommit(dir), [".agent8.lock", ".env", "game.js"]);
  assert.equal(git(dir, "show", "HEAD:.env"), `KEEP=1\n${ids(verse)}`.trim());
  assert.match(read(dir, ".env"), /^LOCAL_ONLY=2$/m);
});

test("runCheckpoint: an ignored lock with other keys (a copy of .env) is not forced in, and the result says so", async () => {
  const body = `API_SECRET=s3cret\n${ids(A)}`;
  const { dir } = makeProject({ lock: body, env: body });
  write(dir, "game.js", "v2\n");
  const r = await checkpoint(dir);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(r.verseIdentityHint, /other content/);
  assert.doesNotMatch(JSON.stringify(r), /s3cret/);
  assert.deepEqual(lastCommit(dir), ["game.js"]);
});

test("runCheckpoint: the user's choice reaches a file git was told to leave alone, and its local-only lines stay out", async () => {
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    const { dir } = makeProject({ lock: ids(A), env: ids(A), ignore: "node_modules\n" });
    git(dir, "update-index", flag, ".agent8.lock", ".env");
    write(dir, ".env", `LOCAL_ONLY=1\n${ids(B)}`);
    write(dir, ".agent8.lock", `LOCAL_ONLY=1\n${ids(A)}`);
    assert.equal((await attach(dir, { verseId: B })).ok, true);
    write(dir, "game.js", "v2\n");
    // The default mode: `git add -A` must still skip both files.
    const r = await checkpoint(dir);
    assert.equal(r.ok, true, `${flag}: ${JSON.stringify(r)}`);
    for (const f of [".agent8.lock", ".env"]) assert.equal(git(dir, "show", `HEAD:${f}`), ids(B).trim(), `${flag} ${f}`);
    write(dir, "game.js", "v3\n");
    assert.equal((await checkpoint(dir)).ok, true);
    assert.deepEqual(lastCommit(dir), ["game.js"], `${flag}: the flags are still there`);
  }
});

test("runCheckpoint files: a lock git tracks as a link becomes a regular file again", async (t) => {
  const { dir } = makeProject({ env: ids(A), ignore: "node_modules\n" });
  if (!tryLink("elsewhere", path.join(dir, ".agent8.lock"), t)) return;
  git(dir, "add", ".agent8.lock");
  git(dir, "commit", "-q", "-m", "link");
  fs.rmSync(path.join(dir, ".agent8.lock"));
  write(dir, "game.js", "v2\n");
  const r = await checkpoint(dir, { files: ["game.js"] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(git(dir, "ls-tree", "HEAD", ".agent8.lock"), /^100644 /);
  assert.equal(git(dir, "show", "HEAD:.agent8.lock"), read(dir, ".agent8.lock").trim());
});

for (const size of [5, 7, 32]) test(`a merge conflict (markers of ${size}) between two ids is not resolved by taking one`, async () => {
  const { dir } = makeProject({ lock: ids(A), ignore: "node_modules\n" });
  write(dir, ".gitattributes", `.agent8.lock conflict-marker-size=${size}\n`);
  git(dir, "add", ".gitattributes");
  git(dir, "commit", "-q", "-m", "attributes");
  const main = git(dir, "rev-parse", "--abbrev-ref", "HEAD");
  git(dir, "checkout", "-q", "-b", "other");
  write(dir, ".agent8.lock", ids(B));
  git(dir, "commit", "-q", "-am", "b");
  git(dir, "checkout", "-q", main);
  write(dir, ".agent8.lock", ids("0xccc-3"));
  git(dir, "commit", "-q", "-am", "c");
  assert.throws(() => git(dir, "merge", "other"));
  assert.match(read(dir, ".agent8.lock"), new RegExp(`^<{${size}} `, "m"));
  const id = resolveVerseIdentity(dir);
  assert.equal(id.error, "invalid_input");
  assert.match(id.hint, /merge conflict/);
  // The preview deploy, whose CLI reads the lock itself when it gets no flag.
  assert.match(deployInputProblem(dir), /merge conflict/);
  assert.equal((await deploy(dir, { dryRun: true })).error, "invalid_input");
  const r = await checkpoint(dir, { files: ["game.js"] });
  assert.equal(r.ok, false);
  assert.match(r.hint, /merge conflict/);
  assert.equal(exists(dir, ".env"), false, "no id was taken from it");
});

test("runCheckpoint: two ids → the work is committed, the ignored lock is not forced in, and the result says so", async () => {
  const { dir } = makeProject({ lock: ids(A), env: ids(B) });
  write(dir, "game.js", "v2\n");
  const r = await checkpoint(dir);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(r.verseIdentityHint, /two different games/);
  assert.deepEqual(lastCommit(dir), ["game.js"]);
  assert.deepEqual(readVerseIds(dir), { lock: A, env: B });
});

test("runCheckpoint: a conflicted identity file stops the default mode before anything is staged", async () => {
  for (const name of [".agent8.lock", ".env"]) {
    const { dir } = makeProject({ lock: ids(A), env: ids(A), ignore: "node_modules\n" });
    write(dir, name, `<<<<<<< HEAD\n${ids(A)}=======\n${ids(B)}>>>>>>> other\n`);
    write(dir, "game.js", "v2\n");
    const head = git(dir, "rev-parse", "HEAD");
    const r = await checkpoint(dir);
    assert.equal(r.error, "stage_failed", name);
    assert.match(r.hint, new RegExp(`${name.replace(".", "\\.")} has an unresolved git merge conflict`));
    assert.equal(git(dir, "rev-parse", "HEAD"), head);
    assert.equal(git(dir, "diff", "--cached", "--name-only"), "");
  }
});

test("runCheckpoint: an ignored lock with a comment of the user's is not forced in; the standard header is fine", async () => {
  const { dir } = makeProject({ lock: `# API_SECRET=s3cret\n${ids(A)}`, env: ids(A) });
  write(dir, "game.js", "v2\n");
  const r = await checkpoint(dir);
  assert.match(r.verseIdentityHint, /other content/);
  assert.deepEqual(lastCommit(dir), ["game.js"]);
  fs.rmSync(path.join(dir, ".agent8.lock"));
  assert.equal((await checkpoint(dir)).ok, true);
  assert.match(read(dir, ".agent8.lock"), /^# Auto-generated by Agent8/);
  assert.deepEqual(lastCommit(dir), [".agent8.lock"]);
});

test("runCheckpoint: a lock with other content that `git add -A` does add is not reported as left out", async () => {
  const { dir } = makeProject({ env: ids(A), ignore: "node_modules\n" });
  write(dir, ".agent8.lock", `NOTE=1\n${ids(A)}`);
  const r = await checkpoint(dir);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(lastCommit(dir), [".agent8.lock"]);
  assert.equal(r.verseIdentityHint, undefined);
});

test("runCheckpoint: a committed lock whose id line sits inside quoted text is not rewritten to a wrong id", async () => {
  const odd = `${ids(A)}NOTE="\nVITE_AGENT8_VERSE=example\n"\n`;
  const { dir } = makeProject({ lock: odd, env: ids(A), ignore: ".env\n" });
  write(dir, ".agent8.lock", ids(B));
  write(dir, ".env", ids(B));
  write(dir, "game.js", "v2\n");
  const r = await checkpoint(dir, { files: ["game.js"] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(r.verseIdentityHint, /does not read back/);
  assert.deepEqual(lastCommit(dir), ["game.js"]);
  assert.equal(git(dir, "show", "HEAD:.agent8.lock"), odd.trim());
});

test("runCheckpoint: setting the id in a committed file leaves a key that is already right, and look-alike text, alone", async () => {
  const note = 'NOTE="\nVITE_AGENT8_ACCOUNT=example\n"\n';
  const { dir } = makeProject({ lock: ids(A), env: ids(A) + note, ignore: "node_modules\n" });
  const next = "0xaaa-1700000000009";
  write(dir, ".agent8.lock", ids(next));
  write(dir, ".env", ids(next) + note);
  write(dir, "game.js", "v2\n");
  assert.equal((await checkpoint(dir, { files: ["game.js"] })).ok, true);
  assert.equal(git(dir, "show", "HEAD:.env"), (ids(next) + note).trim());
});

test("runCheckpoint: a lock left out of git is reported also when there is nothing else to commit", async () => {
  const { dir } = makeProject({ lock: `NOTE=1\n${ids(A)}`, env: ids(A) });
  const r = await checkpoint(dir);
  assert.equal(r.error, "nothing_to_commit");
  assert.match(r.verseIdentityHint, /other content/);
});

// ── an id git already has ───────────────────────────────────────────────────

/** Only `.env` is committed, with game A; the folder has no lock. */
const gitNamesA = () => makeProject({ env: ids(A), ignore: "/.agent8.lock\n" });

// INV-5: the game id is immutable once set, and two different ids are never resolved by picking one
test("no lock, and git names another game than .env: nothing is written, the publish stops, and the user can choose either id", async () => {
  for (const chosen of [A, B]) {
    const { dir } = gitNamesA();
    write(dir, ".env", ids(B));
    write(dir, "game.js", "v2\n");
    const r = await checkpoint(dir, { files: ["game.js"] });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.match(r.verseIdentityHint, /do not name the same game/);
    assert.deepEqual(lastCommit(dir), ["game.js"]);
    assert.equal(exists(dir, ".agent8.lock"), false);
    assert.equal(read(dir, ".env"), ids(B));
    for (const dryRun of [true, false]) {
      const d = await deploy(dir, { dryRun });
      assert.deepEqual([d.stage, d.error, d.verseIds], ["preflight", "verse_identity_mismatch", { lock: null, env: B, git: [A] }]);
    }
    assert.equal((await attach(dir, { verseId: "0xccc-3" })).error, "invalid_input");
    assert.equal((await attach(dir, { verseId: chosen })).ok, true);
    assert.deepEqual(resolveVerseIdentity(dir), { ok: true, verse: chosen, account: chosen.split("-")[0], file: ".agent8.lock", accounts: null });
    write(dir, "game.js", "v3\n");
    assert.equal((await checkpoint(dir, { files: ["game.js"] })).verseIdentityHint, undefined);
    for (const f of [".agent8.lock", ".env"]) assert.match(git(dir, "show", `HEAD:${f}`), new RegExp(`VERSE=${chosen}`));
  }
});

const indexOf = (dir) => git(dir, "ls-files", "-s");

// INV-5: the game id is immutable once set, and two different ids are never resolved by picking one
test("no lock, and the last commit names another game: a commit that would change or drop that id is not made, and the index stays as it was", async () => {
  const stage = (dir, body) => (write(dir, ".env", body), git(dir, "add", ".env"));
  const cases = {
    changed: { change: (dir) => write(dir, ".env", ids(B)) },
    "staged, with another edit": { change: (dir) => stage(dir, `KEEP=1\n${ids(B)}`), extra: { files: ["game.js"] } },
    "a third id staged": { change: (dir) => (stage(dir, ids("0xccc-3")), write(dir, ".env", ids(B))), extra: { files: ["game.js"] } },
    deleted: { change: (dir) => fs.rmSync(path.join(dir, ".env")) },
    "a lock only staged": {
      change: (dir) => {
        write(dir, ".env", ids(B));
        write(dir, ".agent8.lock", ids(B));
        git(dir, "add", "-f", ".agent8.lock");
        fs.rmSync(path.join(dir, ".agent8.lock"));
      },
      extra: { files: ["game.js"] },
      file: ".agent8.lock",
    },
  };
  for (const [name, { change, extra = {}, file = ".env" }] of Object.entries(cases)) {
    const { dir } = gitNamesA();
    change(dir);
    write(dir, "game.js", "v2\n");
    const before = [git(dir, "rev-parse", "HEAD"), indexOf(dir), exists(dir, ".env") && read(dir, ".env")];
    const r = await checkpoint(dir, extra);
    assert.equal(r.error, "verse_identity_mismatch", `${name}: ${JSON.stringify(r)}`);
    assert.deepEqual(r.verseIds, { lock: null, env: name === "deleted" ? null : B, git: [A] }, name);
    assert.ok(r.hint.includes(`would change the game id in ${file}.`), name);
    assert.match(r.hint, /Ask the user which game/, name);
    assert.equal(r.indexRestored, true, name);
    assert.deepEqual([git(dir, "rev-parse", "HEAD"), indexOf(dir), exists(dir, ".env") && read(dir, ".env")], before, name);
    assert.equal((await deploy(dir, { dryRun: true })).error, "verse_identity_mismatch", name);
    assert.equal((await attach(dir, { verseId: A })).ok, true, name);
    assert.equal((await checkpoint(dir)).ok, true, name);
    assert.match(git(dir, "show", "HEAD:.env"), new RegExp(`VERSE=${A}`), name);
  }
});

test("the last commit's id is also kept while the lock cannot be used", async (t) => {
  const { dir } = gitNamesA();
  if (!tryLink("nowhere", path.join(dir, ".agent8.lock"), t)) return;
  write(dir, ".env", ids(B));
  const before = indexOf(dir);
  const r = await checkpoint(dir);
  assert.equal(r.error, "verse_identity_mismatch", JSON.stringify(r));
  assert.match(r.hint, /\.agent8\.lock is a link/);
  assert.equal(indexOf(dir), before);
});

test("runCheckpoint: more than 1 MB of staged paths is not taken for nothing staged, and local state still stays out", async () => {
  const { dir } = makeProject({ env: ids(A) });
  write(dir, ".deployed", "{}\n");
  git(dir, "add", ".deployed");
  const blob = git(dir, "rev-parse", ":.deployed");
  const many = Array.from({ length: 6000 }, (_, i) => `100644 ${blob} 0\tassets/${String(i).padStart(200, "x")}\n`).join("");
  execFileSync("git", ["update-index", "--index-info"], { cwd: dir, input: many });
  const r = await checkpoint(dir, { files: ["game.js"] });
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 500));
  const tree = execFileSync("git", ["ls-tree", "--name-only", "HEAD"], { cwd: dir, encoding: "utf8" }).split("\n");
  assert.deepEqual([tree.includes("assets"), tree.includes(".deployed")], [true, false]);
});

test("runCheckpoint: a file in a folder git has under the name .env is not taken for .env", async () => {
  const { dir } = makeProject({ ignore: "/.agent8.lock\n" });
  fs.mkdirSync(path.join(dir, ".env"));
  write(dir, ".env/prod.env", ids(A));
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "folder");
  fs.rmSync(path.join(dir, ".env"), { recursive: true });
  write(dir, ".env", ids(B));
  write(dir, "game.js", "v2\n");
  const r = await checkpoint(dir, { files: ["game.js"] });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(lastCommit(dir), [".agent8.lock", "game.js"]);
});

test("no lock, and the last commit names another game: an .env the checkpoint does not take is no reason to stop it", async () => {
  const { dir } = gitNamesA();
  git(dir, "update-index", "--skip-worktree", ".env");
  write(dir, ".env", ids(B));
  write(dir, "game.js", "v2\n");
  const r = await checkpoint(dir);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(r.verseIdentityHint, /do not name the same game/);
  assert.deepEqual(lastCommit(dir), ["game.js"]);
});

test("no id left in the folder, but git names a game: no new id is made", async () => {
  const { dir } = gitNamesA();
  fs.rmSync(path.join(dir, ".env"));
  const r = ensureVerseIdentity(dir, "0xccc");
  assert.equal(r.status, "verse-mismatch");
  assert.deepEqual(r.verseIds, { lock: null, env: null, git: [A] });
  assert.deepEqual([exists(dir, ".env"), exists(dir, ".agent8.lock")], [false, false]);
});

test("only the last commit is compared: not the index, and nothing outside git or before the first commit", () => {
  const { dir } = makeProject({ lock: ids(B) });
  write(dir, ".agent8.lock", ids(A));
  git(dir, "add", "-f", ".agent8.lock");
  fs.rmSync(path.join(dir, ".agent8.lock"));
  write(dir, ".env", ids(B));
  assert.equal(resolveVerseIdentity(dir).verse, B);

  const plain = tmp();
  write(plain, ".env", ids(A));
  assert.equal(ensureVerseIdentity(plain, null).verse, A);
  const fresh = tmp();
  git(fresh, "init", "-q");
  write(fresh, ".env", ids(B));
  git(fresh, "add", ".env");
  fs.rmSync(path.join(fresh, ".env"));
  assert.equal(ensureVerseIdentity(fresh, "0xccc").minted, true);
});

test("a last commit that cannot be read is an error, never \"no id in git\"; a large file is read", async () => {
  const { dir } = makeProject({ env: `${ids(A)}# ${"x".repeat(2 * 1024 * 1024)}\n`, ignore: "/.agent8.lock\n" });
  write(dir, ".env", ids(B));
  assert.deepEqual(resolveVerseIdentity(dir).verseIds?.git, [A]);

  const blob = git(dir, "rev-parse", "HEAD:.env");
  fs.rmSync(path.join(dir, ".git", "objects", blob.slice(0, 2), blob.slice(2)), { force: true });
  const r = resolveVerseIdentity(dir);
  assert.equal(r.error, "invalid_input");
  assert.match(r.hint, /last commit .* could not be read/s);
  assert.equal(ensureVerseIdentity(dir, "0xccc").status, "refused");
  assert.equal(exists(dir, ".agent8.lock"), false);
  assert.equal((await deploy(dir, { dryRun: true })).error, "invalid_input");
  write(dir, ".a.js", "sorts before .env\n");
  const head = git(dir, "rev-parse", "HEAD");
  assert.equal((await checkpoint(dir)).error, "stage_failed");
  assert.equal(git(dir, "rev-parse", "HEAD"), head);
});

// ── a project in a subfolder of a larger repository ─────────────────────────

/** An existing project at `games/one`, with both identity files ignored. */
function makeNested() {
  const { dir: top } = makeProject();
  const dir = path.join(top, "games", "one");
  fs.mkdirSync(path.join(dir, ".verse8"), { recursive: true });
  write(dir, ".verse8/project.json", JSON.stringify({ version: 1, projectId: "one" }));
  write(dir, ".gitignore", ".env*\n/.agent8.lock\n");
  write(dir, "game.js", "v1\n");
  write(dir, ".env", ids(A));
  git(top, "add", "-A");
  git(top, "commit", "-q", "-m", "nested");
  return { top, dir };
}

test("runCheckpoint in a subfolder: an ignored lock is committed for the first time at the project's path", async () => {
  for (const extra of [{}, { files: ["game.js"] }, { stageAll: false }]) {
    const { top, dir } = makeNested();
    if (extra.stageAll !== false) write(dir, "game.js", "v2\n");
    const r = await checkpoint(dir, extra);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(lastCommit(top).filter((f) => f.endsWith(".lock")), ["games/one/.agent8.lock"]);
    assert.match(git(top, "show", "HEAD:games/one/.agent8.lock"), new RegExp(`VERSE=${A}`));
  }
});

test("runCheckpoint in a subfolder: files staged outside it are not committed for the id's sake, and stay staged", async () => {
  for (const extra of [{}, { files: ["game.js"] }, { stageAll: false }]) {
    const { top, dir } = makeNested();
    write(top, "other.js", "another session\n");
    git(top, "add", "other.js");
    const head = git(top, "rev-parse", "HEAD");
    const r = await checkpoint(dir, extra);
    assert.equal(r.error, "nothing_to_commit", JSON.stringify(r));
    assert.match(r.verseIdentityHint, /1 file\(s\) staged outside/);
    assert.equal(git(top, "rev-parse", "HEAD"), head);
    assert.equal(git(top, "diff", "--cached", "--name-only"), "other.js");
  }
});

test("runCheckpoint in a subfolder: a submodule staged outside it counts, also when git's config hides it", async () => {
  const { top, dir } = makeNested();
  git(top, "config", "diff.ignoreSubmodules", "all");
  git(top, "update-index", "--add", "--cacheinfo", `160000,${git(top, "rev-parse", "HEAD")},vendor/lib`);
  const head = git(top, "rev-parse", "HEAD");
  assert.equal((await checkpoint(dir)).error, "nothing_to_commit");
  assert.equal(git(top, "rev-parse", "HEAD"), head);
});

test("runCheckpoint in a subfolder: files staged outside it count with diff.relative on", async () => {
  const { top, dir } = makeNested();
  git(top, "config", "diff.relative", "true");
  write(top, "other.js", "another session\n");
  git(top, "add", "other.js");
  const r = await checkpoint(dir);
  assert.equal(r.error, "nothing_to_commit", JSON.stringify(r));
  assert.match(r.verseIdentityHint, /1 file\(s\) staged outside/);
  git(top, "rm", "-q", "--cached", "other.js");
  assert.equal((await checkpoint(dir)).ok, true, "the lock itself is not taken for an outside file");
  assert.deepEqual(lastCommit(top), ["games/one/.agent8.lock"]);
});

test("runCheckpoint: a git that refuses the last check before the commit → stage_failed, and the index is restored", { skip: isWin }, async () => {
  const { dir, root } = makeProject({ env: ids(A) });
  write(dir, "game.js", "v2\n");
  const before = indexOf(dir);
  const real = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase "$*" in *--no-renames*) echo "error: invalid option" >&2; exit 129;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = bin + path.delimiter + saved;
  let r;
  try {
    r = await checkpoint(dir);
  } finally {
    process.env.PATH = saved;
  }
  assert.equal(r.error, "stage_failed", JSON.stringify(r));
  assert.match(r.hint, /invalid option/);
  assert.equal(r.indexRestored, true);
  assert.equal(indexOf(dir), before);
});

// ── writing the files ───────────────────────────────────────────────────────

/** Run `fn` with `fs[name]` replaced, for the modules under test too. */
function withFs(name, replacement, fn) {
  const real = nodeFs[name];
  nodeFs[name] = (...args) => replacement(real, ...args);
  syncBuiltinESMExports();
  try {
    return fn();
  } finally {
    nodeFs[name] = real;
    syncBuiltinESMExports();
  }
}

test("a temp file that cannot be deleted does not turn a finished write into a failure, and git never sees it", () => {
  const { dir } = makeProject({ lock: ids(A), env: `API_SECRET=s3cret\n${ids(A)}`, ignore: ".env\n" });
  const keep = (real, p, ...rest) => {
    if (String(p).includes(".verse8-tmp-")) throw new Error("EBUSY: test");
    return real(p, ...rest);
  };
  const r = withFs("rmSync", keep, () => ensureVerseIdentity(dir, "0xccc", { overwrite: true }));
  assert.equal(r.status, "overwrote");
  assert.equal(readVerseIds(dir).env, r.verse);
  const left = fs.readdirSync(dir).filter((f) => f.startsWith(".verse8-tmp-"));
  assert.equal(left.length, 1, "the leftover this test is about");
  git(dir, "add", "-A");
  assert.deepEqual(git(dir, "diff", "--cached", "--name-only").split("\n"), [".agent8.lock"]);

  // And it does not hide why a write failed.
  const failRename = (real, from, to) => {
    if (path.basename(to) === ".env") throw new Error("EPERM: the real reason");
    return real(from, to);
  };
  assert.throws(
    () => withFs("rmSync", keep, () => withFs("renameSync", failRename, () => ensureVerseIdentity(dir, "0xccc", { overwrite: true }))),
    /the real reason/,
  );
});

// INV-14: Attach writes never leave the project folder
test("a linked .env is read but never rewritten", (t) => {
  const { dir } = makeProject({ ignore: ".env*\n" });
  write(dir, ".env.shared", "OTHER=1\n");
  if (!tryLink(".env.shared", path.join(dir, ".env"), t)) return;
  write(dir, ".agent8.lock", ids(A));
  const r = ensureVerseIdentity(dir, "0xaaa");
  assert.equal(r.status, "refused");
  assert.match(r.hint, /\.env is a link/);
  assert.throws(() => ensureVerseIdentity(dir, "0xaaa", { overwrite: true }), /\.env is a link/);
  assert.equal(fs.lstatSync(path.join(dir, ".env")).isSymbolicLink(), true);
  assert.equal(read(dir, ".env.shared"), "OTHER=1\n");
  assert.equal(read(dir, ".agent8.lock"), ids(A));
  // Its id still counts, and can be carried over to the lock.
  fs.rmSync(path.join(dir, ".agent8.lock"));
  write(dir, ".env.shared", ids(B));
  assert.deepEqual(ensureVerseIdentity(dir, "0xbbb").written, [".agent8.lock"]);
  assert.equal(readVerseIds(dir).lock, B);
});

test("runCheckpoint: a linked .env without the id does not keep the lock out of the commit", async (t) => {
  const { dir } = makeProject({ ignore: ".env*\n/.agent8.lock\n" });
  write(dir, ".env.shared", "OTHER=1\n");
  if (!tryLink(".env.shared", path.join(dir, ".env"), t)) return;
  write(dir, ".agent8.lock", ids(A));
  const r = await checkpoint(dir);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(r.verseIdentityHint, /\.env is a link/);
  assert.deepEqual(lastCommit(dir), [".agent8.lock"]);
});

// ── verse8_attach overwriteEnv uses the login ───────────────────────────────

test("runAttach overwriteEnv: the new id is the logged-in wallet's; without a verified wallet nothing is written", async () => {
  const { dir } = makeProject({ lock: ids(A), env: ids(A) });
  const saved = globalThis.fetch;
  const answer = (status, body) => {
    globalThis.fetch = async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  };
  try {
    answer(503, {});
    const failed = await withToken(() => attach(dir, { overwriteEnv: true }));
    assert.equal(failed.error, "not_logged_in", JSON.stringify(failed));
    assert.deepEqual(readVerseIds(dir), { lock: A, env: A });
    assert.equal(exists(dir, "AGENTS.md"), false, "no attach step ran");

    answer(200, { walletAddress: "0xccc" });
    const r = await withToken(() => attach(dir, { overwriteEnv: true }));
    assert.equal(r.ok, true, JSON.stringify(r));
    const id = resolveVerseIdentity(dir);
    assert.match(id.verse, /^0xccc-\d+$/);
    assert.equal(id.account, "0xccc");
    assert.equal(readVerseIds(dir).env, id.verse);
  } finally {
    globalThis.fetch = saved;
  }
});

test("resolveVerseIdentity: an unusable account in the lock gives way to .env's for the same game", () => {
  const dir = tmp();
  write(dir, ".agent8.lock", `VITE_AGENT8_ACCOUNT="not an account"\nVITE_AGENT8_VERSE=${A}\n`);
  write(dir, ".env", ids(A));
  assert.equal(resolveVerseIdentity(dir).account, "0xaaa");
});

test("a committed lock that is a link or has a merge conflict is refused for buildFrom \"head\"", () => {
  const dir = tmp();
  const problem = (mode, body) => deployInputProblem(dir, { committed: { ".agent8.lock": { mode, body: Buffer.from(body) } } });
  assert.match(problem("120000", "/somewhere/else"), /committed \.agent8\.lock .* is a link/);
  assert.match(problem("100644", `<<<<<<< HEAD\n${ids(A)}=======\n${ids(B)}>>>>>>> other\n`), /committed \.agent8\.lock .* merge conflict/);
  assert.equal(problem("100644", ids(A)), null);
});

// ── the tools that act on the published game ────────────────────────────────

test("publish and production lookups stop on two ids; an explicit verseId is not affected", async () => {
  const { dir } = makeProject({ lock: ids(A), env: ids(B) });
  for (const dryRun of [true, false]) {
    const r = await deploy(dir, { dryRun });
    assert.equal(r.ok, false);
    assert.deepEqual([r.stage, r.error, r.verseIds], ["preflight", "verse_identity_mismatch", { lock: A, env: B }]);
  }
  await withToken(() => {
    assert.equal(resolveVerseContext({ projectDir: dir }).error, "verse_identity_mismatch");
    assert.equal(resolveVerseContext({ projectDir: dir, verseId: B }).verseId, B);
  });
});
