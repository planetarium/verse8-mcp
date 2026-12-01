// The game client connects to `<verse>-preview` during development, with the
// verse Vite reads from the env files (`.env.development.local` >
// `.env.development` > `.env.local` > `.env`), while `@agent8/deploy`
// resolves the verse as flag > `.agent8.lock` > `.env`. These tests pin that
// verse8_preview hands the client's verse / account to the deploy step as
// flags (so a stale lock cannot send the server elsewhere), that the result
// says so when the files disagree — on success and on failure, from the
// values read before the steps ran — and that verse8_deploy publishes the
// `.env` verse under the same fixture.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer } from "node:net";

import * as preview from "../../dist/tools/preview.js";
import { deployInputSchema, runDeploy } from "../../dist/tools/deploy.js";
import * as envFile from "../../dist/context/envFile.js";
import { unsafeShellTokens } from "../../dist/util/shellArgv.js";

// Namespace imports: with the fix reverted the new exports are undefined, so
// each test fails on its own rather than the whole file failing to load.
const { buildPreflightSteps, previewInputSchema, runPreview } = preview;
const verseSourceDifferences = (...a) => envFile.verseSourceDifferences(...a);
const readEnvValue = (...a) => envFile.readEnvValue(...a);

const ENV_VERSE = "0xabc-1700000000000";
const LOCK_VERSE = "0xold-1600000000000";
const LOCAL_VERSE = "0xabc-1800000000000";
// Spawning the dev server and killing it is POSIX-only in these tests.
const posixOnly = { skip: process.platform === "win32" };

const made = [];
const spawnedPids = [];
after(() => {
  for (const pid of spawnedPids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already dead */
    }
  }
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * A gameserver project; `env` / `lock` are file bodies (null = no file),
 * `files` maps other file names (e.g. `.env.local`) to bodies.
 */
function project({ env = `VITE_AGENT8_ACCOUNT=0xabc\nVITE_AGENT8_VERSE=${ENV_VERSE}\n`, lock = null, files = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verse8-verse-source-"));
  made.push(dir);
  fs.mkdirSync(path.join(dir, "server"));
  if (env !== null) fs.writeFileSync(path.join(dir, ".env"), env);
  if (lock !== null) fs.writeFileSync(path.join(dir, ".agent8.lock"), lock);
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}

const STALE_LOCK = `VITE_AGENT8_ACCOUNT=0xold\nVITE_AGENT8_VERSE=${LOCK_VERSE}\n`;

/**
 * Run `fn` with a fake `npx` first on PATH that records each argv line. It is
 * a node script behind an sh and a .cmd shim, so it also runs on Windows,
 * where the steps go through the shell. `hooks.deploy` / `hooks.build` are
 * JS run (cwd = project) when the call is the deploy / gameserver build.
 */
async function withFakeNpx(dir, fn, hooks = {}) {
  const bin = path.join(dir, "_bin");
  fs.mkdirSync(bin);
  const log = path.join(dir, "_npx.log");
  fs.writeFileSync(
    path.join(bin, "npx.cjs"),
    [
      'const fs = require("fs");',
      'const a = process.argv.slice(2).join(" ");',
      `fs.appendFileSync(${JSON.stringify(log)}, a + "\\n");`,
      `if (a.includes("@agent8/deploy")) { ${hooks.deploy ?? ""} }`,
      `if (a.includes("@agent8/gameserver-node")) { ${hooks.build ?? ""} }`,
    ].join("\n"),
  );
  fs.writeFileSync(path.join(bin, "npx"), `#!/bin/sh\nexec node "$(dirname "$0")/npx.cjs" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "npx.cmd"), `@node "%~dp0npx.cjs" %*\r\n`);
  const saved = { PATH: process.env.PATH, VERSE8_ACCESS_TOKEN: process.env.VERSE8_ACCESS_TOKEN };
  process.env.PATH = `${bin}${path.delimiter}${saved.PATH}`;
  process.env.VERSE8_ACCESS_TOKEN = "tok";
  try {
    const result = await fn();
    const lines = fs.existsSync(log)
      ? fs.readFileSync(log, "utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      : [];
    return { result, deployLine: lines.find((l) => l.includes("@agent8/deploy")) ?? null, lines };
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.VERSE8_ACCESS_TOKEN === undefined) delete process.env.VERSE8_ACCESS_TOKEN;
    else process.env.VERSE8_ACCESS_TOKEN = saved.VERSE8_ACCESS_TOKEN;
  }
}

function serverOnly(dir) {
  return runPreview(previewInputSchema.parse({ projectDir: dir, serverOnly: true }), dir);
}

async function reservePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * A port held open for the test, so runPreview reports `already_running` and
 * spawns nothing. Held only as long as one runPreview call: another test
 * file that picked the same free port would see it in use.
 */
async function occupiedPort() {
  const srv = createServer((c) => c.end());
  await new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", resolve);
  });
  return { port: srv.address().port, close: () => new Promise((r) => srv.close(r)) };
}

/** runPreview without a checkpoint against an occupied port (no dev server spawn). */
async function startOnlyPreview(dir, port, extra = {}) {
  return runPreview(
    previewInputSchema.parse({
      projectDir: dir,
      startOnly: true,
      installCommand: "node -e 0",
      previewPort: port,
      ...extra,
    }),
    dir,
  );
}

// ── helpers ──────────────────────────────────────────────────────────────

test("readEnvValue: Vite's dev order — .env.development.local > .env.development > .env.local > .env; an empty value in a higher file wins as none", () => {
  const key = "VITE_AGENT8_VERSE";
  const dir = project({ env: "VITE_AGENT8_VERSE=a\n" });
  assert.deepEqual(readEnvValue(dir, key), { value: "a", file: ".env" });
  fs.writeFileSync(path.join(dir, ".env.local"), "VITE_AGENT8_VERSE=b\n");
  assert.deepEqual(readEnvValue(dir, key), { value: "b", file: ".env.local" });
  fs.writeFileSync(path.join(dir, ".env.development"), "VITE_AGENT8_VERSE=c\n");
  assert.deepEqual(readEnvValue(dir, key), { value: "c", file: ".env.development" });
  fs.writeFileSync(path.join(dir, ".env.development.local"), "VITE_AGENT8_VERSE=\n");
  assert.deepEqual(readEnvValue(dir, key), { value: null, file: ".env.development.local" });
  // Only the files given are read (verse8_deploy reads .env alone).
  assert.deepEqual(readEnvValue(dir, key, [".env"]), { value: "a", file: ".env" });
  assert.deepEqual(readEnvValue(project({ env: null }), key), { value: null, file: null });
});

test("verseSourceDifferences: no lock, a matching lock and an empty lock value are not differences", () => {
  assert.deepEqual(verseSourceDifferences(project()), []);
  assert.deepEqual(
    verseSourceDifferences(project({ lock: `VITE_AGENT8_ACCOUNT=0xabc\nVITE_AGENT8_VERSE=${ENV_VERSE}\n` })),
    [],
  );
  assert.deepEqual(verseSourceDifferences(project({ lock: "VITE_AGENT8_VERSE=\n" })), []);
});

test("verseSourceDifferences: lists each key the lock names differently, and a verse only the lock has", () => {
  assert.deepEqual(verseSourceDifferences(project({ lock: STALE_LOCK })), [
    { key: "VITE_AGENT8_VERSE", env: ENV_VERSE, envFile: ".env", lock: LOCK_VERSE },
    { key: "VITE_AGENT8_ACCOUNT", env: "0xabc", envFile: ".env", lock: "0xold" },
  ]);
  assert.deepEqual(verseSourceDifferences(project({ env: null, lock: `VITE_AGENT8_VERSE=${LOCK_VERSE}\n` })), [
    { key: "VITE_AGENT8_VERSE", env: null, envFile: null, lock: LOCK_VERSE },
  ]);
});

test("verseSourceDifferences: compares the lock with the client's value — a .env.local verse equal to the lock is no difference", () => {
  const dir = project({ lock: `VITE_AGENT8_ACCOUNT=0xabc\nVITE_AGENT8_VERSE=${LOCAL_VERSE}\n`, files: { ".env.local": `VITE_AGENT8_VERSE=${LOCAL_VERSE}\n` } });
  assert.deepEqual(verseSourceDifferences(dir), []);
  // verse8_deploy compares against .env alone.
  assert.deepEqual(verseSourceDifferences(dir, [".env"]), [
    { key: "VITE_AGENT8_VERSE", env: ENV_VERSE, envFile: ".env", lock: LOCAL_VERSE },
  ]);
});

test("buildPreflightSteps: the preview deploy step carries the target verse and account as flags, and every token passes the Windows shell check", () => {
  const steps = buildPreflightSteps("bun update", true, {
    baseEnv: { PATH: "/bin" },
    target: { verse: ENV_VERSE, account: "0xabc" },
  });
  const deploy = steps[steps.length - 1];
  assert.deepEqual(deploy.args.slice(2), ["--preview", "--verse", ENV_VERSE, "--account", "0xabc"]);
  assert.match(deploy.command, new RegExp(`--preview --verse ${ENV_VERSE} --account 0xabc$`));
  // On Windows the steps run through the shell and a step with any unsafe
  // token is refused before it runs.
  for (const step of steps) assert.deepEqual(unsafeShellTokens([step.cmd, ...step.args]), [], step.command);
  // Without a target the step is as before: the CLI does its own lookup.
  const bare = buildPreflightSteps("bun update", true, { baseEnv: { PATH: "/bin" } });
  assert.deepEqual(bare[bare.length - 1].args.slice(2), ["--preview"]);
});

// ── verse8_preview ───────────────────────────────────────────────────────

test("runPreview serverOnly: a stale .agent8.lock does not move the deploy — the .env verse goes in as flags and the result says the files disagree", async () => {
  const dir = project({ lock: STALE_LOCK });
  const { result, deployLine } = await withFakeNpx(dir, () => serverOnly(dir));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(deployLine, new RegExp(`--preview --verse ${ENV_VERSE} --account 0xabc$`));
  assert.equal(result.verse, `${ENV_VERSE}-preview`);
  const notice = result.preflight.verseMismatch;
  assert.ok(notice, "expected preflight.verseMismatch");
  assert.equal(notice.clientVerse, `${ENV_VERSE}-preview`);
  assert.deepEqual(notice.differences.map((d) => d.key), ["VITE_AGENT8_VERSE", "VITE_AGENT8_ACCOUNT"]);
  assert.match(notice.hint, new RegExp(LOCK_VERSE));
  assert.match(notice.hint, new RegExp(`${ENV_VERSE}-preview`));
  assert.ok(notice.hint.includes(".agent8.lock was not changed."), notice.hint);
  // The lock is another tool's file: left as it was.
  assert.equal(fs.readFileSync(path.join(dir, ".agent8.lock"), "utf8"), STALE_LOCK);
});

test("runPreview serverOnly: a .env.local verse is the one the client uses, so it is the one deployed and named", async () => {
  const dir = project({ lock: STALE_LOCK, files: { ".env.local": `VITE_AGENT8_VERSE=${LOCAL_VERSE}\n` } });
  const { result, deployLine } = await withFakeNpx(dir, () => serverOnly(dir));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(deployLine, new RegExp(`--preview --verse ${LOCAL_VERSE} --account 0xabc$`));
  assert.equal(result.verse, `${LOCAL_VERSE}-preview`);
  const notice = result.preflight.verseMismatch;
  assert.equal(notice.clientVerse, `${LOCAL_VERSE}-preview`);
  assert.deepEqual(notice.deployedWith, {
    verse: { value: LOCAL_VERSE, source: ".env.local" },
    account: { value: "0xabc", source: ".env" },
  });
  assert.ok(notice.hint.includes(`VITE_AGENT8_VERSE: .agent8.lock ${LOCK_VERSE}, .env.local ${LOCAL_VERSE}`), notice.hint);
  assert.ok(notice.hint.includes(`ran with verse ${LOCAL_VERSE}-preview (from .env.local)`), notice.hint);
});

test("runPreview serverOnly: the notice describes the values read before the steps, even when the deploy rewrites .agent8.lock", async () => {
  const dir = project({ lock: STALE_LOCK });
  const synced = `VITE_AGENT8_ACCOUNT=0xabc\nVITE_AGENT8_VERSE=${ENV_VERSE}\n`;
  const { result } = await withFakeNpx(dir, () => serverOnly(dir), {
    deploy: `fs.writeFileSync(".agent8.lock", ${JSON.stringify(synced)});`,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(fs.readFileSync(path.join(dir, ".agent8.lock"), "utf8"), synced);
  const notice = result.preflight.verseMismatch;
  assert.ok(notice, "the lock now agrees, but this call deployed against the stale one");
  assert.deepEqual(notice.differences.map((d) => d.lock), [LOCK_VERSE, "0xold"]);
  assert.ok(notice.hint.includes(".agent8.lock changed while the steps ran"), notice.hint);
  assert.ok(!notice.hint.includes(".agent8.lock was not changed."), notice.hint);
});

test("runPreview serverOnly: a failed deploy still carries the notice, with the flags the deploy was given", async () => {
  const dir = project({ lock: STALE_LOCK });
  const { result } = await withFakeNpx(dir, () => serverOnly(dir), { deploy: "process.exit(1);" });
  assert.equal(result.ok, false);
  assert.equal(result.stage, "preflight_failed");
  assert.ok(result.verseMismatch, JSON.stringify(result));
  assert.deepEqual(result.verseMismatch.deployedWith, {
    verse: { value: ENV_VERSE, source: ".env" },
    account: { value: "0xabc", source: ".env" },
  });
  assert.match(result.hint, /see verseMismatch/);
});

test("runPreview serverOnly: a build that fails before the deploy → notice without deployedWith", async () => {
  const dir = project({ lock: STALE_LOCK });
  const { result, deployLine } = await withFakeNpx(dir, () => serverOnly(dir), { build: "process.exit(1);" });
  assert.equal(result.stage, "preflight_failed");
  assert.equal(deployLine, null);
  assert.equal(result.verseMismatch.deployedWith, null);
  assert.match(result.verseMismatch.hint, /No preview deploy ran in this call/);
});

test("runPreview (full preflight): the deploy step gets the .env verse and the result carries the notice", posixOnly, async () => {
  const dir = project({ lock: STALE_LOCK });
  const port = await reservePort();
  const listen = path.join(dir, "_listen.cjs");
  fs.writeFileSync(listen, `require('net').createServer(c => c.end()).listen(${port}, '127.0.0.1');\n`);
  const { result, deployLine } = await withFakeNpx(dir, () =>
    runPreview(
      previewInputSchema.parse({
        projectDir: dir,
        startOnly: true,
        installCommand: "node -e 0",
        previewCommand: `node ${listen}`,
        previewPort: port,
        logPath: "preview.log",
        readinessTimeoutMs: 5000,
      }),
      dir,
    ),
  );
  if (result.ok && typeof result.preview?.pid === "number") spawnedPids.push(result.preview.pid);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(deployLine, new RegExp(`--preview --verse ${ENV_VERSE} --account 0xabc$`));
  assert.equal(result.preflight.verseMismatch?.clientVerse, `${ENV_VERSE}-preview`);
});

// The next two return before the port check, so they hold no port: other
// test files reserve a free port and bind it again later, and a port held
// here in between would read as `already_running` there.
test("runPreview (full preflight): a failed deploy carries the notice", async () => {
  const dir = project({ lock: STALE_LOCK });
  const port = await reservePort();
  const { result } = await withFakeNpx(dir, () => startOnlyPreview(dir, port), { deploy: "process.exit(1);" });
  assert.equal(result.stage, "preflight_failed", JSON.stringify(result));
  assert.equal(result.verseMismatch?.deployedWith?.verse.value, ENV_VERSE);
  assert.match(result.hint, /see verseMismatch/);
});

test("runPreview (full preflight): a .env verse that could be read as a flag stops before any step", async () => {
  const dir = project({ env: "VITE_AGENT8_ACCOUNT=0xabc\nVITE_AGENT8_VERSE=--prod\n" });
  const port = await reservePort();
  const { result, lines } = await withFakeNpx(dir, () => startOnlyPreview(dir, port));
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.stage, "preflight_failed");
  assert.match(result.hint, /unexpected characters/);
  assert.deepEqual(lines, [], "no npx step may run");
});

test("runPreview skipPreflight: the notice says no deploy ran (deployedWith null)", async () => {
  const dir = project({ lock: STALE_LOCK });
  const held = await occupiedPort();
  try {
    const result = await startOnlyPreview(dir, held.port, { skipPreflight: true });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.preview.status, "already_running");
    const notice = result.preflight.verseMismatch;
    assert.ok(notice, "expected preflight.verseMismatch");
    assert.equal(notice.deployedWith, null);
    assert.match(notice.hint, /No preview deploy ran in this call/);
    assert.ok(notice.hint.includes(`The client connects to ${ENV_VERSE}-preview (from .env)`), notice.hint);
    // Files that agree → no notice.
    const clean = await startOnlyPreview(project(), held.port, { skipPreflight: true });
    assert.equal("verseMismatch" in clean.preflight, false);
  } finally {
    await held.close();
  }
});

test("runPreview serverOnly: files that agree (or no lock) → same flags, no notice", async () => {
  const dir = project();
  const { result, deployLine } = await withFakeNpx(dir, () => serverOnly(dir));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(deployLine, new RegExp(`--preview --verse ${ENV_VERSE} --account 0xabc$`));
  assert.equal("verseMismatch" in result.preflight, false);
});

test("runPreview serverOnly: .env without a verse → no --verse flag, and the notice says the server followed the lock", async () => {
  const dir = project({ env: "VITE_AGENT8_ACCOUNT=0xabc\n", lock: `VITE_AGENT8_VERSE=${LOCK_VERSE}\n` });
  const { result, deployLine } = await withFakeNpx(dir, () => serverOnly(dir));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(deployLine, /--preview --account 0xabc$/);
  assert.equal(result.preflight.verseMismatch.clientVerse, null);
  assert.match(result.preflight.verseMismatch.hint, new RegExp(`${LOCK_VERSE}-preview \\(from \\.agent8\\.lock\\)`));
});

test("runPreview serverOnly: a .env verse that could be read as a flag stops before any step", async () => {
  for (const verse of ["--prod", "-x", "a b", "x;y"]) {
    const dir = project({ env: `VITE_AGENT8_ACCOUNT=0xabc\nVITE_AGENT8_VERSE=${verse}\n` });
    fs.writeFileSync(path.join(dir, ".deployed"), JSON.stringify({ "server.js": "h" }));
    const { result, deployLine } = await withFakeNpx(dir, () => serverOnly(dir));
    assert.equal(result.ok, false, verse);
    assert.equal(result.stage, "preflight_failed");
    assert.match(result.hint, /unexpected characters/);
    assert.equal(deployLine, null);
    // Nothing ran, so the recorded server.js hash stays.
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, ".deployed"), "utf8")), { "server.js": "h" });
  }
});

// The notice must describe the deploy that actually ran. Each case states,
// as literals, the flags the deploy CLI must get, what it then resolves
// (flag > .agent8.lock > .env, as in its resolve-config.js) and the
// sentences the hint must carry.
const kv = (verse, account) =>
  [account && `VITE_AGENT8_ACCOUNT=${account}`, verse && `VITE_AGENT8_VERSE=${verse}`].filter(Boolean).join("\n") + "\n";
const ATTACH = "verse8_attach does not copy the .agent8.lock values: it creates a new verse and writes the logged-in wallet as the account.";
const CLIENT = "That verse is the one the client connects to.";
const NO_VERSE = "No env file sets VITE_AGENT8_VERSE, so the client has no verse to connect to while the server followed .agent8.lock.";
const NO_ACCOUNT = "No env file sets VITE_AGENT8_ACCOUNT, so the account came from .agent8.lock.";
const NOTICE_CASES = [
  {
    name: ".env has both, lock names other values",
    env: [ENV_VERSE, "0xabc"],
    lock: [LOCK_VERSE, "0xold"],
    flags: `--preview --verse ${ENV_VERSE} --account 0xabc`,
    deployedWith: { verse: { value: ENV_VERSE, source: ".env" }, account: { value: "0xabc", source: ".env" } },
    ran: `The preview deploy ran with verse ${ENV_VERSE}-preview (from .env) and account 0xabc (from .env).`,
    has: [CLIENT],
    lacks: [NO_VERSE, NO_ACCOUNT, ATTACH],
  },
  {
    name: ".env has the verse only, lock has both",
    env: [ENV_VERSE, null],
    lock: [LOCK_VERSE, "0xold"],
    flags: `--preview --verse ${ENV_VERSE}`,
    deployedWith: { verse: { value: ENV_VERSE, source: ".env" }, account: { value: "0xold", source: ".agent8.lock" } },
    ran: `The preview deploy ran with verse ${ENV_VERSE}-preview (from .env) and account 0xold (from .agent8.lock).`,
    has: [CLIENT, NO_ACCOUNT, ATTACH],
    lacks: [NO_VERSE],
  },
  {
    name: ".env has the account only, lock has both",
    env: [null, "0xabc"],
    lock: [LOCK_VERSE, "0xold"],
    flags: "--preview --account 0xabc",
    deployedWith: { verse: { value: LOCK_VERSE, source: ".agent8.lock" }, account: { value: "0xabc", source: ".env" } },
    ran: `The preview deploy ran with verse ${LOCK_VERSE}-preview (from .agent8.lock) and account 0xabc (from .env).`,
    has: [NO_VERSE, ATTACH],
    lacks: [CLIENT, NO_ACCOUNT],
  },
  {
    name: "no .env values, lock has both",
    env: [null, null],
    lock: [LOCK_VERSE, "0xold"],
    flags: "--preview",
    deployedWith: { verse: { value: LOCK_VERSE, source: ".agent8.lock" }, account: { value: "0xold", source: ".agent8.lock" } },
    ran: `The preview deploy ran with verse ${LOCK_VERSE}-preview (from .agent8.lock) and account 0xold (from .agent8.lock).`,
    has: [NO_VERSE, NO_ACCOUNT, ATTACH],
    lacks: [CLIENT],
  },
  {
    name: ".env has both, only the lock account differs",
    env: [ENV_VERSE, "0xabc"],
    lock: [ENV_VERSE, "0xold"],
    flags: `--preview --verse ${ENV_VERSE} --account 0xabc`,
    deployedWith: { verse: { value: ENV_VERSE, source: ".env" }, account: { value: "0xabc", source: ".env" } },
    ran: `The preview deploy ran with verse ${ENV_VERSE}-preview (from .env) and account 0xabc (from .env).`,
    has: [CLIENT],
    lacks: [NO_VERSE, NO_ACCOUNT, ATTACH],
  },
  {
    name: ".env has the verse only, lock has another verse and no account",
    env: [ENV_VERSE, null],
    lock: [LOCK_VERSE, null],
    flags: `--preview --verse ${ENV_VERSE}`,
    deployedWith: { verse: { value: ENV_VERSE, source: ".env" }, account: { value: null, source: null } },
    ran: `The preview deploy ran with verse ${ENV_VERSE}-preview (from .env) and account none.`,
    has: [CLIENT],
    lacks: [NO_VERSE, NO_ACCOUNT, ATTACH],
  },
];

for (const c of NOTICE_CASES) {
  test(`verseMismatch notice matches the deploy that ran: ${c.name}`, async () => {
    const dir = project({ env: kv(...c.env), lock: kv(...c.lock) });
    const { result, deployLine } = await withFakeNpx(dir, () => serverOnly(dir));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(deployLine.endsWith(c.flags), `${deployLine} should end with ${c.flags}`);
    const notice = result.preflight.verseMismatch;
    assert.ok(notice, "expected preflight.verseMismatch");
    assert.deepEqual(notice.deployedWith, c.deployedWith);
    assert.ok(notice.hint.includes(c.ran), notice.hint);
    for (const s of c.has) assert.ok(notice.hint.includes(s), `missing "${s}" in: ${notice.hint}`);
    for (const s of c.lacks) assert.ok(!notice.hint.includes(s), `unexpected "${s}" in: ${notice.hint}`);
    assert.ok(!notice.hint.includes("Run verse8_attach"), notice.hint);
    assert.equal(notice.clientVerse, c.env[0] ? `${c.env[0]}-preview` : null);
  });
}

// ── verse8_deploy ────────────────────────────────────────────────────────

/** A first-deploy dryRun of `dir` against a stub verse API; returns the result and the API paths asked. */
async function deployDryRun(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["remote", "add", "origin", "https://gitlab.verse8.io/u/demo.git"], { cwd: dir });
  fs.mkdirSync(path.join(dir, ".verse8"));
  fs.writeFileSync(
    path.join(dir, ".verse8", "project.json"),
    JSON.stringify({ version: 1, projectId: "demo", attachedAt: new Date().toISOString() }),
  );
  fs.writeFileSync(path.join(dir, "thumb.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const asked = [];
  const savedFetch = globalThis.fetch;
  const savedToken = process.env.VERSE8_ACCESS_TOKEN;
  globalThis.fetch = async (url) => {
    const u = new URL(url);
    asked.push(`${u.pathname}${u.search}`);
    const found = u.pathname === "/v1/verse/id-available";
    return new Response(JSON.stringify(found ? { verseId: ENV_VERSE, available: true } : { message: "Verse not found" }), {
      status: found ? 200 : 404,
      headers: { "Content-Type": "application/json" },
    });
  };
  process.env.VERSE8_ACCESS_TOKEN = "test-token";
  try {
    const res = await runDeploy(
      deployInputSchema.parse({
        projectDir: dir,
        skipAttachCheck: true,
        dryRun: true,
        title: "My Game",
        tags: ["rpg"],
        thumbnailPath: "thumb.png",
        releaseNoteTitle: "Initial release",
        releaseNoteTypes: ["New"],
        releaseNoteDescription: "First playable build.",
      }),
      dir,
    );
    return { res, asked };
  } finally {
    globalThis.fetch = savedFetch;
    if (savedToken === undefined) delete process.env.VERSE8_ACCESS_TOKEN;
    else process.env.VERSE8_ACCESS_TOKEN = savedToken;
  }
}

test("runDeploy dryRun: with a stale .agent8.lock the publish still targets the .env verse, and a warning names both", async () => {
  const { res, asked } = await deployDryRun(project({ lock: STALE_LOCK }));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.publishBody.verseId, ENV_VERSE);
  assert.ok(asked.length > 0 && asked.every((a) => !a.includes(LOCK_VERSE)), asked.join("\n"));
  const warning = res.warnings.find((w) => w.includes(".agent8.lock"));
  assert.ok(warning, JSON.stringify(res.warnings));
  assert.match(warning, new RegExp(LOCK_VERSE));
  assert.ok(warning.includes(`This deploy will publish to the .env verse (${ENV_VERSE})`), warning);
  assert.doesNotMatch(warning, /confirm with the user/);
});

test("runDeploy: a .env verse or account that the deploy CLI would read as a flag is refused before any network", async () => {
  for (const env of [
    `VITE_AGENT8_ACCOUNT=0xabc\nVITE_AGENT8_VERSE=--preview\n`,
    `VITE_AGENT8_ACCOUNT=-x\nVITE_AGENT8_VERSE=${ENV_VERSE}\n`,
  ]) {
    const { res, asked } = await deployDryRun(project({ env }));
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.error, "invalid_input");
    assert.match(res.hint, /unexpected characters/);
    assert.deepEqual(asked, []);
  }
});
