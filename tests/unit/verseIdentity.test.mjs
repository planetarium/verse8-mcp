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

test("runCheckpoint: the hooks verse8_attach installs let the lock through", async () => {
  const { dir, root } = makeProject({ env: ids(A) });
  assert.equal((await attach(dir)).ok, true);
  assert.equal(exists(dir, ".git/hooks/pre-commit"), true);
  // The hooks run `verse8-mcp` from PATH.
  const cli = fileURLToPath(new URL("../../dist/index.js", import.meta.url)).split(path.sep).join("/");
  write(root, "verse8-mcp", `#!/bin/sh\nexec node "${cli}" "$@"\n`);
  fs.chmodSync(path.join(root, "verse8-mcp"), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = root + path.delimiter + savedPath;
  let r;
  try {
    r = await checkpoint(dir, {
      skipAttachCheck: false,
      message: undefined,
      userPrompt: "add a game",
      model: "test-model",
      provider: "test",
      problemStatement: "The game id was not in git.",
      workSummary: "Committed the project.",
    });
  } finally {
    process.env.PATH = savedPath;
  }
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(lastCommit(dir).includes(".agent8.lock"));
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
  assert.match(r.verseIdentityHint, /other keys/);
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
  assert.match(r.verseIdentityHint, /merge conflict/);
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
