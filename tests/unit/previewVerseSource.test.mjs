// The game client connects to `<.env verse>-preview` during development,
// while `@agent8/deploy` resolves the verse as flag > `.agent8.lock` > `.env`.
// These tests pin that verse8_preview hands the `.env` verse / account to the
// deploy step as flags (so a stale lock cannot send the server elsewhere),
// that the result says so when the two files disagree, and that
// verse8_deploy publishes the `.env` verse under the same fixture.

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

// Namespace imports: with the fix reverted the new exports are undefined, so
// each test fails on its own rather than the whole file failing to load.
const { buildPreflightSteps, previewInputSchema, runPreview } = preview;
const verseMismatchNotice = (...a) => preview.verseMismatchNotice(...a);
const verseSourceDifferences = (...a) => envFile.verseSourceDifferences(...a);

const ENV_VERSE = "0xabc-1700000000000";
const LOCK_VERSE = "0xold-1600000000000";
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

/** A gameserver project; `env` / `lock` are file bodies (null = no file). */
function project({ env = `VITE_AGENT8_ACCOUNT=0xabc\nVITE_AGENT8_VERSE=${ENV_VERSE}\n`, lock = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verse8-verse-source-"));
  made.push(dir);
  fs.mkdirSync(path.join(dir, "server"));
  if (env !== null) fs.writeFileSync(path.join(dir, ".env"), env);
  if (lock !== null) fs.writeFileSync(path.join(dir, ".agent8.lock"), lock);
  return dir;
}

const STALE_LOCK = `VITE_AGENT8_ACCOUNT=0xold\nVITE_AGENT8_VERSE=${LOCK_VERSE}\n`;

/** Run `fn` with a fake `npx` first on PATH that records each argv line. */
async function withFakeNpx(dir, fn) {
  const bin = path.join(dir, "_bin");
  fs.mkdirSync(bin);
  const log = path.join(dir, "_npx.log");
  fs.writeFileSync(path.join(bin, "npx"), `#!/bin/sh\necho "$*" >> "${log}"\n`, { mode: 0o755 });
  const saved = { PATH: process.env.PATH, VERSE8_ACCESS_TOKEN: process.env.VERSE8_ACCESS_TOKEN };
  process.env.PATH = `${bin}${path.delimiter}${saved.PATH}`;
  process.env.VERSE8_ACCESS_TOKEN = "tok";
  try {
    const result = await fn();
    const lines = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [];
    return { result, deployLine: lines.find((l) => l.includes("@agent8/deploy")) ?? null };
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

// ── helpers ──────────────────────────────────────────────────────────────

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
    { key: "VITE_AGENT8_VERSE", env: ENV_VERSE, lock: LOCK_VERSE },
    { key: "VITE_AGENT8_ACCOUNT", env: "0xabc", lock: "0xold" },
  ]);
  assert.deepEqual(verseSourceDifferences(project({ env: null, lock: `VITE_AGENT8_VERSE=${LOCK_VERSE}\n` })), [
    { key: "VITE_AGENT8_VERSE", env: null, lock: LOCK_VERSE },
  ]);
});

test("buildPreflightSteps: the preview deploy step carries the target verse and account as flags", () => {
  const steps = buildPreflightSteps("bun update", true, {
    baseEnv: { PATH: "/bin" },
    target: { verse: ENV_VERSE, account: "0xabc" },
  });
  const deploy = steps[steps.length - 1];
  assert.deepEqual(deploy.args.slice(2), ["--preview", "--verse", ENV_VERSE, "--account", "0xabc"]);
  assert.match(deploy.command, new RegExp(`--preview --verse ${ENV_VERSE} --account 0xabc$`));
  // Without a target the step is as before: the CLI does its own lookup.
  const bare = buildPreflightSteps("bun update", true, { baseEnv: { PATH: "/bin" } });
  assert.deepEqual(bare[bare.length - 1].args.slice(2), ["--preview"]);
});

// ── verse8_preview ───────────────────────────────────────────────────────

test("runPreview serverOnly: a stale .agent8.lock does not move the deploy — the .env verse goes in as flags and the result says the files disagree", posixOnly, async () => {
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
  // The lock is another tool's file: left as it was.
  assert.equal(fs.readFileSync(path.join(dir, ".agent8.lock"), "utf8"), STALE_LOCK);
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

test("runPreview serverOnly: files that agree (or no lock) → same flags, no notice", posixOnly, async () => {
  const dir = project();
  const { result, deployLine } = await withFakeNpx(dir, () => serverOnly(dir));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(deployLine, new RegExp(`--preview --verse ${ENV_VERSE} --account 0xabc$`));
  assert.equal("verseMismatch" in result.preflight, false);
});

test("runPreview serverOnly: .env without a verse → no --verse flag, and the notice says the server followed the lock", posixOnly, async () => {
  const dir = project({ env: "VITE_AGENT8_ACCOUNT=0xabc\n", lock: `VITE_AGENT8_VERSE=${LOCK_VERSE}\n` });
  const { result, deployLine } = await withFakeNpx(dir, () => serverOnly(dir));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(deployLine, /--preview --account 0xabc$/);
  assert.equal(result.preflight.verseMismatch.clientVerse, null);
  assert.match(result.preflight.verseMismatch.hint, new RegExp(`${LOCK_VERSE}-preview \\(from \\.agent8\\.lock\\)`));
});

test("runPreview serverOnly: a .env verse that could be read as a flag stops before any step", posixOnly, async () => {
  for (const verse of ["--prod", "a b", "x;y"]) {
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

test("verseMismatchNotice: with no deploy in the call (skipPreflight) it says so instead of claiming one", () => {
  const dir = project({ lock: STALE_LOCK });
  const notice = verseMismatchNotice(dir, null);
  assert.match(notice.hint, /No preview deploy ran in this call/);
  assert.equal(notice.deployedWith, null);
  assert.equal(verseMismatchNotice(project(), null), undefined);
});

// The notice must describe the deploy that actually ran. For each mix of
// values in `.env` and `.agent8.lock`, work out what the deploy CLI resolves
// from the recorded argv (flag > .agent8.lock > .env, as in its
// resolve-config.js) and require the notice to name the same value and file.
const kv = (verse, account) =>
  [account && `VITE_AGENT8_ACCOUNT=${account}`, verse && `VITE_AGENT8_VERSE=${verse}`].filter(Boolean).join("\n") + "\n";
const NOTICE_CASES = [
  { name: ".env has both, lock names other values", env: [ENV_VERSE, "0xabc"], lock: [LOCK_VERSE, "0xold"] },
  { name: ".env has the verse only, lock has both", env: [ENV_VERSE, null], lock: [LOCK_VERSE, "0xold"] },
  { name: ".env has the account only, lock has both", env: [null, "0xabc"], lock: [LOCK_VERSE, "0xold"] },
  { name: "no .env values, lock has both", env: [null, null], lock: [LOCK_VERSE, "0xold"] },
  { name: ".env has both, only the lock account differs", env: [ENV_VERSE, "0xabc"], lock: [ENV_VERSE, "0xold"] },
  { name: ".env has the verse only, lock has another verse and no account", env: [ENV_VERSE, null], lock: [LOCK_VERSE, null] },
];

function cliResolves(deployLine, flag, envValue, lockValue) {
  const m = deployLine.match(new RegExp(`${flag} (\\S+)`));
  if (m) return { value: m[1], source: ".env" };
  if (lockValue) return { value: lockValue, source: ".agent8.lock" };
  // No flag is passed only when .env lacks the value, so nothing is left.
  assert.equal(envValue, null);
  return { value: null, source: null };
}

for (const c of NOTICE_CASES) {
  test(`verseMismatch notice matches the deploy that ran: ${c.name}`, posixOnly, async () => {
    const dir = project({ env: kv(...c.env), lock: kv(...c.lock) });
    const { result, deployLine } = await withFakeNpx(dir, () => serverOnly(dir));
    assert.equal(result.ok, true, JSON.stringify(result));
    const verse = cliResolves(deployLine, "--verse", c.env[0], c.lock[0]);
    const account = cliResolves(deployLine, "--account", c.env[1], c.lock[1]);
    // A flag carries the .env value, never the lock's.
    if (verse.source === ".env") assert.equal(verse.value, c.env[0]);
    if (account.source === ".env") assert.equal(account.value, c.env[1]);

    const notice = result.preflight.verseMismatch;
    assert.ok(notice, "expected preflight.verseMismatch");
    assert.deepEqual(notice.deployedWith, { verse, account });
    const said = (v, suffix = "") => (v.value ? `${v.value}${suffix} (from ${v.source})` : "none");
    assert.ok(
      notice.hint.includes(`The preview deploy used verse ${said(verse, "-preview")} and account ${said(account)}.`),
      notice.hint,
    );
    // It may only call the verse the client's when it is the .env one, and
    // must point at verse8_attach whenever a value did not come from .env.
    assert.equal(notice.hint.includes("the one the client connects to"), verse.source === ".env", notice.hint);
    const fellBack = verse.source !== ".env" || account.source !== ".env";
    assert.equal(notice.hint.includes("Run verse8_attach"), fellBack, notice.hint);
    assert.doesNotMatch(notice.hint, /was not used/);
    assert.equal(notice.clientVerse, c.env[0] ? `${c.env[0]}-preview` : null);
  });
}

// ── verse8_deploy ────────────────────────────────────────────────────────

test("runDeploy dryRun: with a stale .agent8.lock the publish still targets the .env verse, and a warning names both", async () => {
  const dir = project({ lock: STALE_LOCK });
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
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.publishBody.verseId, ENV_VERSE);
    assert.ok(asked.length > 0 && asked.every((a) => !a.includes(LOCK_VERSE)), asked.join("\n"));
    const warning = res.warnings.find((w) => w.includes(".agent8.lock"));
    assert.ok(warning, JSON.stringify(res.warnings));
    assert.match(warning, new RegExp(LOCK_VERSE));
    assert.match(warning, new RegExp(ENV_VERSE));
  } finally {
    globalThis.fetch = savedFetch;
    if (savedToken === undefined) delete process.env.VERSE8_ACCESS_TOKEN;
    else process.env.VERSE8_ACCESS_TOKEN = savedToken;
  }
});
