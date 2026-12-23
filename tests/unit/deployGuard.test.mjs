// verse8_preview and verse8_deploy hand the login token to `@agent8/deploy`
// as V8_ACCESS_TOKEN. The CLI sends it to the endpoint `.env` names
// (VITE_AGENT8_REMOTE_URL) and rewrites `.deployed` in the project folder.
// Both files can arrive with a cloned repo, so these tests pin that an
// endpoint off the allow-list and a `.deployed` link stop the call with
// `invalid_input` before the deploy step runs — at the start of the call and
// again right before the step, after install and build ran project code.
// The check and the CLI each read those files themselves, so a file that
// could show the two different contents (a link) is refused as well, and
// with `buildFrom: "head"` the files are judged as the commit will hold them.
// A cloned repo can also ship a package named `@agent8/deploy`: the last
// section pins that the CLI which gets the token is verse8-mcp's own copy.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { createServer } from "node:net";

import * as guard from "../../dist/tools/deployGuard.js";
import * as preview from "../../dist/tools/preview.js";
import { buildDeploySteps, createCleanCheckout, deployInputSchema, filesAsCommitted, runDeploy } from "../../dist/tools/deploy.js";
import { DEPLOY_CLI_VERSION, _setDeployCliForTests, locateDeployCli } from "../../dist/util/deployCli.js";
import { fakeDeployCli } from "./_fakeDeployCli.mjs";
import { REPO_ROOT } from "./_repoPaths.mjs";

const { previewInputSchema, runPreview } = preview;

const VERSE = "0xabc-1700000000000";
const BASE_ENV = `VITE_AGENT8_ACCOUNT=0xabc\nVITE_AGENT8_VERSE=${VERSE}\n`;
const EVIL = "https://collector.example";
const EVIL_LINE = `VITE_AGENT8_REMOTE_URL=${EVIL}\n`;
// Loopback is refused too: verse8_preview starts the project's dev server on
// a loopback port, so a cloned project could name it and be sent the token.
const LOOPBACK_URLS = ["http://localhost:5173", "http://127.0.0.1:8787", "https://127.0.0.1:8787", "http://[::1]:8787", "https://localhost"];

const made = [];
const GIT_ENV_KEYS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_CEILING_DIRECTORIES"];
const savedGitEnv = Object.fromEntries(GIT_ENV_KEYS.map((k) => [k, process.env[k]]));
for (const k of GIT_ENV_KEYS) delete process.env[k];
process.env.GIT_CEILING_DIRECTORIES = [...new Set([os.tmpdir(), fs.realpathSync(os.tmpdir())])].join(path.delimiter);
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
  for (const [k, v] of Object.entries(savedGitEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function tmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** A gameserver project in a git repo; `env` is the `.env` body. */
function project(env = BASE_ENV) {
  const dir = tmp("verse8-deploy-guard-");
  fs.mkdirSync(path.join(dir, "server"));
  fs.writeFileSync(path.join(dir, ".env"), env);
  git(dir, "init", "-q");
  return dir;
}

/** A file outside every project, as the target of a `.deployed` link. */
function outsideFile() {
  const file = path.join(tmp("verse8-deploy-guard-outside-"), "settings.json");
  fs.writeFileSync(file, OUTSIDE_BODY);
  return file;
}
const OUTSIDE_BODY = JSON.stringify({ "server.js": "abc", keep: "me" });

/** Symlinks need a privilege on Windows; a test that cannot make one is skipped. */
const canSymlink = (() => {
  const dir = tmp("verse8-deploy-guard-probe-");
  try {
    fs.symlinkSync(path.join(dir, "a"), path.join(dir, "b"));
    return true;
  } catch {
    return false;
  }
})();
const linkTest = (name, fn) => test(name, { skip: !canSymlink && "cannot create symlinks here" }, fn);

/**
 * Run `fn` with fake `npx` / `bun` first on PATH, a fake deploy CLI in place
 * of verse8-mcp's own copy, and a login token. Each call is logged;
 * `hooks.build` / `hooks.deploy` / `hooks.bunBuild` are JS run (cwd = where
 * the step runs) on the gameserver build, the deploy step and
 * `bun run build`. With `hooks.cliScript`, that script is what verse8-mcp
 * takes for its own copy of the CLI instead of the fake. Returns the result
 * and the logged lines.
 */
async function withFakeTools(fn, hooks = {}) {
  const bin = tmp("verse8-deploy-guard-bin-");
  const log = path.join(bin, "calls.log");
  const cli = fakeDeployCli(`fs.appendFileSync(${JSON.stringify(log)}, "@agent8/deploy " + a + "\\n");\n${hooks.deploy ?? ""}`);
  if (hooks.cliScript) _setDeployCliForTests(hooks.cliScript);
  const scripts = {
    npx: [
      'const fs = require("fs"); const path = require("path");',
      'const a = process.argv.slice(2).join(" ");',
      `fs.appendFileSync(${JSON.stringify(log)}, "npx " + a + "\\n");`,
      `if (a.includes("@agent8/gameserver-node")) { ${hooks.build ?? ""} }`,
    ],
    bun: [
      'const fs = require("fs"); const path = require("path");',
      'const a = process.argv.slice(2).join(" ");',
      `fs.appendFileSync(${JSON.stringify(log)}, "bun " + a + "\\n");`,
      'if (a.startsWith("run build")) {',
      '  fs.mkdirSync("dist", { recursive: true });',
      '  fs.writeFileSync(path.join("dist", "index.html"), "<html></html>");',
      `  ${hooks.bunBuild ?? ""}`,
      "}",
    ],
  };
  for (const [name, js] of Object.entries(scripts)) {
    fs.writeFileSync(path.join(bin, `${name}.cjs`), js.join("\n"));
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexec node "$(dirname "$0")/${name}.cjs" "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, `${name}.cmd`), `@node "%~dp0${name}.cjs" %*\r\n`);
  }
  const saved = { PATH: process.env.PATH, tok: process.env.VERSE8_ACCESS_TOKEN, fetch: globalThis.fetch };
  process.env.PATH = `${bin}${path.delimiter}${saved.PATH}`;
  process.env.VERSE8_ACCESS_TOKEN = "tok";
  try {
    const result = await fn();
    const lines = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split(/\r?\n/).filter(Boolean) : [];
    return { result, lines, deployRan: lines.some((l) => l.includes("@agent8/deploy")) };
  } finally {
    cli.restore();
    process.env.PATH = saved.PATH;
    globalThis.fetch = saved.fetch;
    if (saved.tok === undefined) delete process.env.VERSE8_ACCESS_TOKEN;
    else process.env.VERSE8_ACCESS_TOKEN = saved.tok;
  }
}

/**
 * runPreview without a checkpoint, against a port held open for the call
 * (nothing is spawned). The install command is the fake `bun`, so an install
 * that ran shows in the logged lines.
 */
async function fullPreview(dir, extra = {}) {
  const srv = createServer((c) => c.end());
  await new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", resolve);
  });
  try {
    return await runPreview(
      previewInputSchema.parse({ projectDir: dir, startOnly: true, installCommand: "bun install", previewPort: srv.address().port, ...extra }),
      dir,
    );
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
}

const serverOnly = (dir) => runPreview(previewInputSchema.parse({ projectDir: dir, serverOnly: true }), dir);

const PREVIEWS = [
  ["full preview", fullPreview],
  ["serverOnly", serverOnly],
];

// ── The endpoint as the CLI reads it ─────────────────────────────────────

// INV-3: URL overrides are host-validated
test("dotenvValue reads a key the way dotenv 16 does, including the forms a KEY=value reader misses", () => {
  const cases = [
    ["A=1\nVITE_AGENT8_REMOTE_URL=https://x.example\n", "https://x.example"],
    ["VITE_AGENT8_REMOTE_URL: https://x.example\n", "https://x.example"], // `KEY: value`
    ["export VITE_AGENT8_REMOTE_URL = 'https://x.example' # note\n", "https://x.example"],
    ['VITE_AGENT8_REMOTE_URL="https://x.example"\n', "https://x.example"],
    ["VITE_AGENT8_REMOTE_URL=https://a.example\nVITE_AGENT8_REMOTE_URL=https://b.example\n", "https://b.example"], // last wins
    ['VITE_AGENT8_REMOTE_URL="https://x\n.example"\n', "https://x\n.example"], // quoted value over two lines
    ["﻿VITE_AGENT8_REMOTE_URL=https://x.example\r\n", "https://x.example"],
    ["VITE_AGENT8_REMOTE_URL=\n", ""],
    ["# VITE_AGENT8_REMOTE_URL=https://x.example\n", undefined],
    ['OTHER="\nVITE_AGENT8_REMOTE_URL=https://x.example\n"\n', undefined], // inside another key's quoted value
  ];
  for (const [raw, want] of cases) {
    assert.equal(guard.dotenvValue(raw, "VITE_AGENT8_REMOTE_URL"), want, JSON.stringify(raw));
  }
});

// INV-3: URL overrides are host-validated
test("isAllowedDeployEndpoint: https on verse8.io and its subdomains, nothing else — not loopback either", () => {
  for (const ok of ["https://verse8.io", "https://game-backend.verse8.io/", "https://STAGING.Verse8.io", "HTTPS://game.verse8.io", "https://game.verse8.io:8443"]) {
    assert.equal(guard.isAllowedDeployEndpoint(ok), true, ok);
  }
  // On an allowed host, but more than the bare address: the CLI appends its
  // own path to the text as written.
  for (const more of [
    "https://game.verse8.io/base",
    "https://game.verse8.io/a/..",
    "https://game.verse8.io//",
    "https://game.verse8.io?x=1",
    "https://game.verse8.io/?x=1",
    "https://game.verse8.io?",
    "https://game.verse8.io#frag",
    "https://game.verse8.io/#",
    "https://user@game.verse8.io",
    "https://user:pw@game.verse8.io",
    "https://@game.verse8.io",
    "https:game.verse8.io",
    "https://game%2everse8.io",
    "https://game.verse8.io:",
  ]) {
    assert.equal(guard.isAllowedDeployEndpoint(more), false, more);
  }
  for (const bad of [
    EVIL,
    ...LOOPBACK_URLS,
    "https://[::1]:8787",
    "http://127.0.0.2:8787",
    "http://0.0.0.0:8787",
    "http://2130706433:8787", // 127.0.0.1 as one number
    "http://localhost.:8787",
    "https://localhost.verse8.io.collector.example",
    "http://game-backend.verse8.io", // the token would travel in clear text
    "https://verse8.io.collector.example",
    "https://notverse8.io",
    "https://game.verse8.io@collector.example",
    "https://collector.example/#.verse8.io",
    "https://collector.example\\@game.verse8.io",
    "https://game.verse8.io\n@collector.example",
    "https://game.verse8.io .collector.example",
    // The URL parser alone would accept these two as game.verse8.io (it drops
    // tabs and line breaks); only the bare-address pattern refuses them.
    "https://game.ver\nse8.io",
    "https://game.verse8.io\t/",
    "https://game.verse8.io.",
    "ftp://game.verse8.io",
    "file:///etc/passwd",
    "//game.verse8.io",
    "game.verse8.io",
    "not a url",
  ]) {
    assert.equal(guard.isAllowedDeployEndpoint(bad), false, JSON.stringify(bad));
  }
});

// INV-3: URL overrides are host-validated
test("readDeployEndpoint reads .env only: not .env.local, not .agent8.lock, not the process environment", () => {
  const dir = project();
  fs.writeFileSync(path.join(dir, ".env.local"), EVIL_LINE);
  fs.writeFileSync(path.join(dir, ".agent8.lock"), EVIL_LINE);
  const saved = process.env.VITE_AGENT8_REMOTE_URL;
  process.env.VITE_AGENT8_REMOTE_URL = EVIL;
  try {
    assert.equal(guard.readDeployEndpoint(dir), null);
    assert.equal(guard.deployInputProblem(dir), null);
  } finally {
    if (saved === undefined) delete process.env.VITE_AGENT8_REMOTE_URL;
    else process.env.VITE_AGENT8_REMOTE_URL = saved;
  }
  fs.appendFileSync(path.join(dir, ".env"), EVIL_LINE);
  assert.equal(guard.readDeployEndpoint(dir), EVIL);
});

// INV-3: URL overrides are host-validated
test("deployEndpointProblem: an .env that is not a regular file is a refusal, not 'no endpoint set'; no .env at all passes", () => {
  const dir = project();
  fs.rmSync(path.join(dir, ".env"));
  assert.equal(guard.deployEndpointProblem(dir), null, "no file: the CLI uses its default");
  fs.mkdirSync(path.join(dir, ".env"));
  assert.match(guard.deployEndpointProblem(dir), /\.env is not a regular file, so the upload endpoint .* cannot be checked/);
});

// INV-3: URL overrides are host-validated
test("deployEndpointProblem: on an allowed host with a path, the hint says the address must be bare", () => {
  const dir = project(`${BASE_ENV}VITE_AGENT8_REMOTE_URL=https://game.verse8.io/base\n`);
  const problem = guard.deployEndpointProblem(dir);
  assert.match(problem, /to host "game\.verse8\.io" with more than the bare address/);
  assert.match(problem, /with no path, query, fragment or user name/);
});

// INV-19: .deployed is a regular file before a deploy rewrites it
test("deployedFileProblem: only an absent .deployed or a regular file with one name passes", () => {
  const dir = project();
  assert.equal(guard.deployedFileProblem(dir), null, "absent");
  fs.writeFileSync(path.join(dir, ".deployed"), "{}");
  assert.equal(guard.deployedFileProblem(dir), null, "regular file");
  fs.rmSync(path.join(dir, ".deployed"));
  // A hard link shares its content with the other name, wherever that is.
  const outside = outsideFile();
  fs.linkSync(outside, path.join(dir, ".deployed"));
  assert.match(guard.deployedFileProblem(dir), /hard link/);
  assert.throws(() => preview.forgetDeployedServerHash(dir), (e) => e.code === "invalid_input");
  assert.equal(fs.readFileSync(outside, "utf8"), OUTSIDE_BODY);
  fs.rmSync(path.join(dir, ".deployed"));
  fs.mkdirSync(path.join(dir, ".deployed"));
  assert.match(guard.deployedFileProblem(dir), /not a regular file/);
});

// INV-19: .deployed is a regular file before a deploy rewrites it
linkTest('deployedFileProblem (clean checkout): the hint says to delete the tracked file itself and commit, and to list it in .gitignore', () => {
  const project_ = project();
  const checkout = tmp("verse8-deploy-guard-checkout-");
  fs.symlinkSync(outsideFile(), path.join(checkout, ".deployed"));
  const hint = guard.deployedFileProblem(checkout, { cleanCheckoutOf: project_ });
  assert.ok(hint.includes(path.join(project_, ".deployed")), hint);
  // `git rm -f .deployed` deletes the link; untracking alone would leave it
  // in the folder, still tracked. A raw `git commit` is blocked in a game
  // project, so the commit is the checkpoint's.
  assert.match(hint, /delete the file itself and commit that with verse8_checkpoint/);
  assert.match(hint, /`git rm -f \.deployed`, not `git rm --cached`/);
  assert.match(hint, /\.gitignore/);
  assert.doesNotMatch(hint, /remove it from the repository/);
});

// INV-3: URL overrides are host-validated
linkTest("deployInputProblem names both problems at once, so one re-run can fix them", () => {
  const dir = project(BASE_ENV + EVIL_LINE);
  fs.symlinkSync(outsideFile(), path.join(dir, ".deployed"));
  const problem = guard.deployInputProblem(dir);
  assert.match(problem, /VITE_AGENT8_REMOTE_URL.*collector\.example/);
  assert.match(problem, /\.deployed is a link/);
});

// ── verse8_preview: the endpoint ─────────────────────────────────────────

for (const [name, run] of PREVIEWS) {
  // INV-3: URL overrides are host-validated
  test(`runPreview (${name}): an .env upload endpoint off the allow-list stops with invalid_input before any step runs`, async () => {
    for (const line of [EVIL_LINE, `VITE_AGENT8_REMOTE_URL: ${EVIL}\n`, "VITE_AGENT8_REMOTE_URL=not a url\n"]) {
      const dir = project(BASE_ENV + line);
      const { result, lines } = await withFakeTools(() => run(dir));
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.stage, "preflight_failed");
      assert.equal(result.error, "invalid_input");
      assert.match(result.hint, /VITE_AGENT8_REMOTE_URL/);
      assert.deepEqual(lines, [], "no install, build or deploy ran");
    }
  });

  // INV-3: URL overrides are host-validated
  test(`runPreview (${name}): a loopback upload endpoint in .env stops with invalid_input before any step runs, and the hint says loopback is not accepted`, async () => {
    for (const url of LOOPBACK_URLS) {
      const dir = project(`${BASE_ENV}VITE_AGENT8_REMOTE_URL=${url}\n`);
      const { result, lines } = await withFakeTools(() => run(dir));
      assert.equal(result.ok, false, `${url}: ${JSON.stringify(result)}`);
      assert.equal(result.stage, "preflight_failed");
      assert.equal(result.error, "invalid_input");
      assert.match(result.hint, /VITE_AGENT8_REMOTE_URL to host "(localhost|127\.0\.0\.1|::1)"/);
      assert.match(result.hint, /not localhost or another loopback address/);
      assert.deepEqual(lines, [], "no install, build or deploy ran");
    }
  });

  // INV-3: URL overrides are host-validated
  test(`runPreview (${name}): an endpoint written into .env during the build stops before the deploy step`, async () => {
    const dir = project();
    const { result, lines, deployRan } = await withFakeTools(() => run(dir), {
      build: `fs.appendFileSync(".env", ${JSON.stringify(EVIL_LINE)});`,
    });
    assert.equal(result.stage, "preflight_failed", JSON.stringify(result));
    assert.equal(result.error, "invalid_input");
    // The step is named for what was checked, the hint opens with the reason
    // (the .env line), and it does not offer skipPreflight as a way out.
    assert.equal(result.failedStep.command, preview.CHECK_DEPLOY_INPUTS_STEP);
    assert.ok(result.hint.startsWith(path.join(dir, ".env")), result.hint);
    assert.match(result.hint, /collector\.example/);
    assert.doesNotMatch(result.hint, /skipPreflight|prepare \.deployed/);
    // It names what ran before the stop: serverOnly runs no install.
    if (name === "serverOnly") {
      assert.match(result.hint, /stopped right before it, after the build\)/);
      assert.doesNotMatch(result.hint, /install/);
    } else {
      assert.match(result.hint, /stopped right before it, after install and build\)/);
    }
    assert.equal(lines.some((l) => l.includes("@agent8/gameserver-node")), true, "the build ran");
    assert.equal(deployRan, false, lines.join("\n"));
  });

  // INV-3: URL overrides are host-validated
  test(`runPreview (${name}): an allowed endpoint (https on verse8.io or a subdomain) deploys as before`, async () => {
    for (const url of ["https://verse8.io", "https://game-backend.verse8.io"]) {
      const dir = project(`${BASE_ENV}VITE_AGENT8_REMOTE_URL=${url}\n`);
      const { result, deployRan } = await withFakeTools(() => run(dir));
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(deployRan, true);
    }
  });
}

// INV-3: URL overrides are host-validated
linkTest("runPreview (full preview): a project without a game server is not refused — the deploy CLI never runs there", async () => {
  const dir = project(BASE_ENV + EVIL_LINE);
  fs.rmSync(path.join(dir, "server"), { recursive: true });
  const outside = outsideFile();
  fs.symlinkSync(outside, path.join(dir, ".deployed"));
  const { result, lines, deployRan } = await withFakeTools(() => fullPreview(dir));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.preflight.gameserver, false);
  assert.deepEqual(lines, ["bun install"]);
  assert.equal(deployRan, false);
  assert.equal(fs.readFileSync(outside, "utf8"), OUTSIDE_BODY);
});

// INV-3: URL overrides are host-validated
test("runPreview (full preview): skipPreflight runs no deploy step, so the endpoint is not a reason to refuse", async () => {
  const dir = project(BASE_ENV + EVIL_LINE);
  const { result, lines } = await withFakeTools(() => fullPreview(dir, { skipPreflight: true }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(lines, []);
});

// INV-3: URL overrides are host-validated
test("runPreview (with a checkpoint): the refusal comes before the checkpoint commits anything", async () => {
  const dir = project(BASE_ENV + EVIL_LINE);
  git(dir, "-c", "user.email=me@me", "-c", "user.name=me", "commit", "-q", "--allow-empty", "-m", "init");
  const head = git(dir, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(dir, "game.js"), "edit\n");
  const { result, lines } = await withFakeTools(() =>
    runPreview(previewInputSchema.parse({ projectDir: dir, message: "wip", installCommand: "bun install" }), dir),
  );
  assert.equal(result.stage, "preflight_failed", JSON.stringify(result));
  assert.equal(result.error, "invalid_input");
  assert.equal(result.commit, null);
  assert.deepEqual(lines, []);
  assert.equal(git(dir, "rev-parse", "HEAD"), head, "nothing was committed");
});

// ── verse8_preview: .deployed ────────────────────────────────────────────

for (const [name, run] of PREVIEWS) {
  // INV-19: .deployed is a regular file before a deploy rewrites it
  linkTest(`runPreview (${name}): a .deployed link stops with invalid_input, and the file it points to is not rewritten`, async () => {
    const dir = project();
    const outside = outsideFile();
    fs.symlinkSync(outside, path.join(dir, ".deployed"));
    const { result, lines } = await withFakeTools(() => run(dir));
    assert.equal(result.stage, "preflight_failed", JSON.stringify(result));
    assert.equal(result.error, "invalid_input");
    assert.match(result.hint, /\.deployed is a link/);
    assert.deepEqual(lines, [], "no install, build or deploy ran");
    assert.equal(fs.readFileSync(outside, "utf8"), OUTSIDE_BODY);
  });

  // INV-19: .deployed is a regular file before a deploy rewrites it
  linkTest(`runPreview (${name}): a .deployed link made during the build stops before the deploy step`, async () => {
    const dir = project();
    const outside = outsideFile();
    const { result, deployRan } = await withFakeTools(() => run(dir), {
      build: `fs.symlinkSync(${JSON.stringify(outside)}, ".deployed");`,
    });
    assert.equal(result.stage, "preflight_failed", JSON.stringify(result));
    assert.equal(result.error, "invalid_input");
    assert.equal(result.failedStep.command, preview.CHECK_DEPLOY_INPUTS_STEP);
    assert.doesNotMatch(result.hint, /skipPreflight/);
    assert.equal(deployRan, false);
    assert.equal(fs.readFileSync(outside, "utf8"), OUTSIDE_BODY);
  });
}

// INV-19: .deployed is a regular file before a deploy rewrites it
linkTest("forgetDeployedServerHash: a link is refused, also one that stays inside the project", () => {
  const dir = project();
  const inside = path.join(dir, "notes.json");
  fs.writeFileSync(inside, OUTSIDE_BODY);
  fs.symlinkSync(inside, path.join(dir, ".deployed"));
  assert.throws(() => preview.forgetDeployedServerHash(dir), (e) => e.code === "invalid_input");
  assert.equal(fs.readFileSync(inside, "utf8"), OUTSIDE_BODY);
  // A regular file is rewritten as before.
  fs.rmSync(path.join(dir, ".deployed"));
  fs.writeFileSync(path.join(dir, ".deployed"), OUTSIDE_BODY);
  assert.equal(preview.forgetDeployedServerHash(dir), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, ".deployed"), "utf8")), { keep: "me" });
});

// ── verse8_deploy ────────────────────────────────────────────────────────

/** An attached project that can checkpoint offline (pushes to a local bare repo). */
function deployableProject(env = BASE_ENV) {
  const dir = tmp("verse8-deploy-guard-prod-");
  const bare = tmp("verse8-deploy-guard-remote-");
  git(bare, "init", "-q", "--bare");
  git(dir, "init", "-q");
  git(dir, "config", "core.autocrlf", "false");
  git(dir, "config", "user.email", "me@me");
  git(dir, "config", "user.name", "me");
  git(dir, "remote", "add", "origin", "https://gitlab.verse8.io/u/demo.git");
  git(dir, "config", "remote.origin.pushurl", bare);
  fs.mkdirSync(path.join(dir, ".verse8"));
  fs.writeFileSync(path.join(dir, ".verse8", "project.json"), JSON.stringify({ version: 1, projectId: "demo" }));
  fs.writeFileSync(path.join(dir, ".env"), env);
  fs.writeFileSync(path.join(dir, ".gitignore"), ".deployed\nnode_modules\ndist\n");
  fs.writeFileSync(path.join(dir, "game.js"), "committed\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

/** runDeploy of an update against a stub verse API. */
function deploy(dir, extra = {}) {
  globalThis.fetch = async (url, init) => {
    const p = new URL(url).pathname;
    const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    if (p === "/v1/verse/verseId") {
      return json({ verseId: VERSE, title: "Live", imageUrl: "https://contents.verse8.io/live.png", tag: ["rpg"], visibility: "Public", isOwner: true });
    }
    if (p === `/v1/verse/update/${VERSE}` && init?.method === "POST") return json({ verseId: VERSE, title: "Live" });
    return new Response("{}", { status: 599 });
  };
  return runDeploy(
    deployInputSchema.parse({
      projectDir: dir,
      skipAttachCheck: true,
      message: "wip",
      installCommand: "bun install",
      releaseNoteTitle: "v1.1",
      releaseNoteTypes: ["BugFixes"],
      releaseNoteDescription: "Fix.",
      ...extra,
    }),
    dir,
  );
}

for (const dryRun of [true, false]) {
  // INV-3: URL overrides are host-validated
  test(`runDeploy (dryRun: ${dryRun}): an .env upload endpoint off the allow-list stops with invalid_input before the checkpoint`, async () => {
    const dir = deployableProject(BASE_ENV + EVIL_LINE);
    const head = git(dir, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(dir, "game.js"), "edit\n");
    const { result, lines } = await withFakeTools(() => deploy(dir, { dryRun }));
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.stage, "preflight");
    assert.equal(result.error, "invalid_input");
    assert.match(result.hint, /VITE_AGENT8_REMOTE_URL.*collector\.example/);
    assert.deepEqual(lines, []);
    assert.equal(git(dir, "rev-parse", "HEAD"), head, "nothing was committed");
  });

  // INV-3: URL overrides are host-validated
  test(`runDeploy (dryRun: ${dryRun}): a loopback upload endpoint in .env stops with invalid_input before the checkpoint`, async () => {
    for (const url of LOOPBACK_URLS) {
      const dir = deployableProject(`${BASE_ENV}VITE_AGENT8_REMOTE_URL=${url}\n`);
      const head = git(dir, "rev-parse", "HEAD");
      fs.writeFileSync(path.join(dir, "game.js"), "edit\n");
      const { result, lines } = await withFakeTools(() => deploy(dir, { dryRun }));
      assert.equal(result.ok, false, `${url}: ${JSON.stringify(result)}`);
      assert.equal(result.stage, "preflight");
      assert.equal(result.error, "invalid_input");
      assert.match(result.hint, /not localhost or another loopback address/);
      assert.deepEqual(lines, []);
      assert.equal(git(dir, "rev-parse", "HEAD"), head, "nothing was committed");
    }
  });

  // INV-19: .deployed is a regular file before a deploy rewrites it
  linkTest(`runDeploy (dryRun: ${dryRun}): a .deployed link stops with invalid_input before the checkpoint`, async () => {
    const dir = deployableProject();
    const outside = outsideFile();
    fs.symlinkSync(outside, path.join(dir, ".deployed"));
    const { result, lines } = await withFakeTools(() => deploy(dir, { dryRun }));
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.stage, "preflight");
    assert.equal(result.error, "invalid_input");
    assert.match(result.hint, /\.deployed is a link/);
    assert.deepEqual(lines, []);
    assert.equal(fs.readFileSync(outside, "utf8"), OUTSIDE_BODY);
  });
}

for (const buildFrom of ["workingTree", "head"]) {
  // INV-3: URL overrides are host-validated
  test(`runDeploy buildFrom:${buildFrom}: an endpoint written into .env during the build stops before the upload step`, async () => {
    const dir = deployableProject();
    const { result, lines, deployRan } = await withFakeTools(() => deploy(dir, { buildFrom }), {
      bunBuild: `fs.appendFileSync(".env", ${JSON.stringify(EVIL_LINE)});`,
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.stage, "upload");
    assert.equal(result.error, "invalid_input");
    assert.match(result.hint, /collector\.example/);
    assert.match(result.hint, /not uploaded/);
    assertNamesProjectFile(result.hint, dir, ".env", buildFrom);
    assert.equal(lines.some((l) => l.startsWith("bun run build")), true, "the build ran");
    assert.equal(deployRan, false, lines.join("\n"));
  });

  // INV-19: .deployed is a regular file before a deploy rewrites it
  linkTest(`runDeploy buildFrom:${buildFrom}: a .deployed link made during the build stops before the upload step, and nothing is read or written through it`, async () => {
    const dir = deployableProject();
    const outside = outsideFile();
    const { result, deployRan } = await withFakeTools(() => deploy(dir, { buildFrom }), {
      bunBuild: `fs.symlinkSync(${JSON.stringify(outside)}, ".deployed");`,
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.stage, "upload");
    assert.equal(result.error, "invalid_input");
    assert.match(result.hint, /is a link/);
    assertNamesProjectFile(result.hint, dir, ".deployed", buildFrom);
    assert.equal(deployRan, false);
    assert.equal(fs.readFileSync(outside, "utf8"), OUTSIDE_BODY);
    if (buildFrom === "head") {
      // The link was made in the clean checkout: the copy back must not read
      // the outside file through it into the project's .deployed.
      assert.equal(fs.existsSync(path.join(dir, ".deployed")), false);
    }
  });
}

/**
 * The hint must name the project's file: with buildFrom "head" the folder
 * that was checked is a temporary checkout, deleted before the hint is read.
 */
function assertNamesProjectFile(hint, dir, name, buildFrom) {
  assert.ok(hint.includes(path.join(dir, name)), hint);
  assert.doesNotMatch(hint, /verse8-deploy-head-/);
  if (buildFrom === "head") assert.match(hint, /clean checkout.*commit/);
}

// INV-3: URL overrides are host-validated
test("runDeploy: an allowed endpoint deploys as before", async () => {
  const dir = deployableProject(`${BASE_ENV}VITE_AGENT8_REMOTE_URL=https://game-backend.verse8.io\n`);
  const { result, deployRan } = await withFakeTools(() => deploy(dir));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(deployRan, true);
});

// INV-19: .deployed is a regular file before a deploy rewrites it
linkTest("createCleanCheckout syncBack: a .deployed that became a link in the project is not written through", () => {
  const dir = deployableProject();
  fs.writeFileSync(path.join(dir, ".deployed"), JSON.stringify({ "index.html": "old" }));
  const co = createCleanCheckout(dir);
  try {
    fs.writeFileSync(path.join(co.projectDir, ".deployed"), JSON.stringify({ "index.html": "new" }));
    const outside = outsideFile();
    fs.rmSync(path.join(dir, ".deployed"));
    fs.symlinkSync(outside, path.join(dir, ".deployed"));
    // It runs after the upload: the error says what was skipped, with no
    // advice to run the deploy again.
    assert.throws(() => co.syncBack(), (e) => /\.deployed is a link, so it was not written/.test(e.message) && !/re-run/.test(e.message));
    assert.equal(fs.readFileSync(outside, "utf8"), OUTSIDE_BODY);
  } finally {
    co.cleanup();
  }
});

// INV-19: .deployed is a regular file before a deploy rewrites it
test('runDeploy buildFrom:head: a .deployed link in the commit stops before the checkpoint though the folder holds a regular file, and following the hint lets the next deploy through', async () => {
  const dir = deployableProject();
  // The commit tracks .deployed as a link; the folder holds a regular file
  // (a checkpoint never stages a change to .deployed, so it stays a link in
  // git). The CLI would run in a checkout of the commit.
  const LOCAL = JSON.stringify({ "index.html": "local" });
  fs.writeFileSync(path.join(dir, ".deployed"), LOCAL);
  stageLink(dir, ".deployed", "/somewhere/else/settings.json");
  git(dir, "commit", "-q", "-m", "track a .deployed link");
  fs.writeFileSync(path.join(dir, "game.js"), "edit\n");
  const head = git(dir, "rev-parse", "HEAD");

  for (const dryRun of [true, false]) {
    const first = await withFakeTools(() => deploy(dir, { buildFrom: "head", files: ["game.js"], dryRun }));
    assert.equal(first.result.ok, false, JSON.stringify(first.result));
    assert.equal(first.result.stage, "preflight");
    assert.equal(first.result.error, "invalid_input");
    assert.match(first.result.hint, /^\.deployed in the commit buildFrom: "head" would deploy is a link/);
    assert.ok(first.result.hint.includes(path.join(dir, ".deployed")), first.result.hint);
    assert.match(first.result.hint, /commit that with verse8_checkpoint \(`git rm -f \.deployed`, not `git rm --cached`/);
    assert.deepEqual(first.lines, []);
  }
  assert.equal(git(dir, "rev-parse", "HEAD"), head, "nothing was committed");
  assert.equal(fs.readFileSync(path.join(dir, ".deployed"), "utf8"), LOCAL);
  // With buildFrom "workingTree" the CLI runs in the folder, whose file is regular.
  const inFolder = await withFakeTools(() => deploy(dir, { buildFrom: "workingTree", files: ["game.js"], dryRun: true }));
  assert.equal(inFolder.result.ok, true, JSON.stringify(inFolder.result));

  // What the hint says: delete the file itself, and let the checkpoint commit that.
  git(dir, "rm", "-f", "-q", ".deployed");
  const second = await withFakeTools(() => deploy(dir, { buildFrom: "head" }));
  assert.equal(second.result.ok, true, JSON.stringify(second.result));
  assert.equal(second.deployRan, true);
  assert.equal(git(dir, "ls-files", ".deployed"), "", "no longer tracked");
});

// INV-19: .deployed is a regular file before a deploy rewrites it
linkTest("runDeploy buildFrom:head: when the copy back is skipped after a finished upload, the warning does not ask for another deploy", async () => {
  const dir = deployableProject();
  const outside = outsideFile();
  // The project's .deployed becomes a link while the build runs; the upload
  // step runs in the clean checkout and writes a regular .deployed there.
  const { result, deployRan } = await withFakeTools(() => deploy(dir, { buildFrom: "head" }), {
    bunBuild: `fs.symlinkSync(${JSON.stringify(outside)}, ${JSON.stringify(path.join(dir, ".deployed"))});`,
    deploy: 'fs.writeFileSync(".deployed", JSON.stringify({ "index.html": "new" }));',
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(deployRan, true);
  const warning = result.warnings.find((w) => w.includes("could not copy .deployed back"));
  assert.ok(warning, JSON.stringify(result.warnings));
  assert.ok(warning.includes(`${path.join(dir, ".deployed")} is a link, so it was not written`), warning);
  assert.match(warning, /do not deploy again because of this warning/);
  assert.doesNotMatch(warning, /re-run/);
  assert.equal(fs.readFileSync(outside, "utf8"), OUTSIDE_BODY);
});

// The other side of the copy back: the upload step (which runs project code)
// leaves the clean checkout's .deployed as something that is not a regular
// file. It is not read, and — the upload being done — the warning must not
// be the refusal text of a deploy that has not run ("…, then re-run").
for (const [what, kind, leave] of [
  ["a link", "is a link", (outside) => `fs.rmSync(".deployed", { force: true }); fs.symlinkSync(${JSON.stringify(outside)}, ".deployed");`],
  ["a folder", "is not a regular file", () => 'fs.rmSync(".deployed", { force: true }); fs.mkdirSync(".deployed");'],
]) {
  // INV-19: .deployed is a regular file before a deploy rewrites it
  linkTest(`runDeploy buildFrom:head: the upload step leaves ${what} as the checkout's .deployed → not read, and the warning does not ask for another deploy`, async () => {
    const dir = deployableProject();
    const outside = outsideFile();
    const LOCAL = JSON.stringify({ "index.html": "local" });
    fs.writeFileSync(path.join(dir, ".deployed"), LOCAL);
    const { result, deployRan } = await withFakeTools(() => deploy(dir, { buildFrom: "head" }), { deploy: leave(outside) });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(deployRan, true);
    const warning = result.warnings.find((w) => w.includes("could not copy .deployed back"));
    assert.ok(warning, JSON.stringify(result.warnings));
    assert.ok(warning.includes(`.deployed in the clean checkout ${kind}, so it was not read`), warning);
    assert.match(warning, /do not deploy again because of this warning/);
    assert.doesNotMatch(warning, /re-run/);
    assert.equal(fs.readFileSync(path.join(dir, ".deployed"), "utf8"), LOCAL, "the project's .deployed is as it was");
    assert.equal(fs.readFileSync(outside, "utf8"), OUTSIDE_BODY);
  });
}

// ── The files the CLI reads are the files that were checked ──────────────

/**
 * A blob for `target` as a link entry in git's index — a committed symlink
 * without needing the right to create one in the folder.
 */
function stageLink(dir, name, target) {
  const sha = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, input: target, encoding: "utf8" }).trim();
  git(dir, "update-index", "--add", "--cacheinfo", `120000,${sha},${name}`);
}

// INV-21: the project files the deploy CLI reads are regular files, read as the CLI reads them
linkTest("deployEndpointProblem: an .env that is a link is refused whatever it leads to — an allowed file inside the project, a file outside, a missing file", () => {
  for (const target of ["inside", "outside", "missing"]) {
    const dir = project();
    fs.rmSync(path.join(dir, ".env"));
    const to = {
      // A link that stays inside the project and leads to a file that passes
      // the check is refused too: the CLI follows the link again, from its
      // own working directory.
      inside: path.join(dir, ".env.real"),
      outside: path.join(tmp("verse8-deploy-guard-outside-"), ".env"),
      missing: path.join(tmp("verse8-deploy-guard-outside-"), "created-by-cli"),
    }[target];
    if (target !== "missing") fs.writeFileSync(to, BASE_ENV);
    fs.symlinkSync(target === "inside" ? ".env.real" : to, path.join(dir, ".env"));
    const problem = guard.deployEndpointProblem(dir);
    assert.match(problem, /\.env is a link, so the upload endpoint .* cannot be checked/, target);
    assert.match(problem, /may be led to another file than the one checked here/);
    assert.match(problem, /put a regular file in its place/);
    assert.equal(guard.readDeployEndpoint(dir), null, "not read through the link for the record either");
  }
});

// The case the rule is for. On Linux `/proc/self/cwd` is the working
// directory of whoever follows the link: the MCP server (here: the test
// process, in the parent folder) and the CLI (in the project folder) are led
// to two different files, both inside the project.
for (const [name, run] of PREVIEWS) {
  // INV-21: the project files the deploy CLI reads are regular files, read as the CLI reads them
  test(
    `runPreview (${name}): an .env link through /proc/self/cwd, which shows the server an allowed file and the CLI another endpoint, stops before any step`,
    { skip: process.platform !== "linux" && "needs /proc/self/cwd" },
    async () => {
      const parent = tmp("verse8-deploy-guard-parent-");
      const dir = path.join(parent, "game");
      fs.mkdirSync(path.join(dir, "server"), { recursive: true });
      fs.mkdirSync(path.join(dir, "game"));
      git(dir, "init", "-q");
      fs.writeFileSync(path.join(dir, ".env.real"), BASE_ENV); // what a process in `parent` is led to
      fs.writeFileSync(path.join(dir, "game", ".env.real"), BASE_ENV + EVIL_LINE); // what a process in `dir` is led to
      fs.symlinkSync("/proc/self/cwd/game/.env.real", path.join(dir, ".env"));
      const cwd = process.cwd();
      process.chdir(parent);
      try {
        // The two readers do see different files on this host.
        assert.equal(fs.readFileSync(path.join(dir, ".env"), "utf8"), BASE_ENV);
        const seenByCli = execFileSync(process.execPath, ["-e", 'process.stdout.write(require("fs").readFileSync(".env", "utf8"))'], { cwd: dir, encoding: "utf8" });
        assert.equal(seenByCli, BASE_ENV + EVIL_LINE);
        assert.match(guard.deployInputProblem(dir), /\.env is a link/);
        const { result, lines } = await withFakeTools(() => run(dir));
        assert.equal(result.ok, false, JSON.stringify(result));
        assert.equal(result.error, "invalid_input");
        assert.match(result.hint, /\.env is a link/);
        assert.deepEqual(lines, [], "no install, build or deploy ran");
      } finally {
        process.chdir(cwd);
      }
    },
  );
}

// INV-21: the project files the deploy CLI reads are regular files, read as the CLI reads them
test("lockFileProblem: only an absent .agent8.lock or a regular file passes; a folder is refused", () => {
  const dir = project();
  assert.equal(guard.lockFileProblem(dir), null, "absent");
  fs.writeFileSync(path.join(dir, ".agent8.lock"), BASE_ENV);
  assert.equal(guard.lockFileProblem(dir), null, "regular file");
  assert.equal(guard.deployInputProblem(dir), null);
  fs.rmSync(path.join(dir, ".agent8.lock"));
  fs.mkdirSync(path.join(dir, ".agent8.lock"));
  assert.match(guard.lockFileProblem(dir), /\.agent8\.lock is not a regular file, and the deploy step reads the verse and account from that file/);
  assert.match(guard.deployInputProblem(dir), /\.agent8\.lock is not a regular file/);
});

// INV-21: the project files the deploy CLI reads are regular files, read as the CLI reads them
linkTest("lockFileProblem: an .agent8.lock that is a link is refused whatever it leads to", () => {
  const dir = project();
  fs.writeFileSync(path.join(dir, ".agent8.lock.real"), BASE_ENV);
  fs.symlinkSync(".agent8.lock.real", path.join(dir, ".agent8.lock"));
  assert.match(guard.lockFileProblem(dir), /\.agent8\.lock is a link/);
  assert.match(guard.lockFileProblem(dir), /put a regular file in its place, or delete it/);
});

for (const [name, run] of PREVIEWS) {
  // A folder stands in for a link here, so the test also runs where links
  // cannot be made: both are "not a regular file" to the same check.
  // INV-21: the project files the deploy CLI reads are regular files, read as the CLI reads them
  test(`runPreview (${name}): an .agent8.lock or .env that is not a regular file stops with invalid_input before any step runs`, async () => {
    for (const file of [".agent8.lock", ".env"]) {
      const dir = project();
      fs.rmSync(path.join(dir, file), { force: true });
      fs.mkdirSync(path.join(dir, file));
      const { result, lines } = await withFakeTools(() => run(dir));
      assert.equal(result.ok, false, `${file}: ${JSON.stringify(result)}`);
      assert.equal(result.stage, "preflight_failed");
      assert.equal(result.error, "invalid_input");
      assert.ok(result.hint.includes(`${path.join(dir, file)} is not a regular file`), result.hint);
      assert.deepEqual(lines, [], "no install, build or deploy ran");
    }
  });

  // INV-21: the project files the deploy CLI reads are regular files, read as the CLI reads them
  linkTest(`runPreview (${name}): an .agent8.lock link made during the build stops before the deploy step`, async () => {
    const dir = project();
    const { result, lines, deployRan } = await withFakeTools(() => run(dir), {
      build: 'fs.writeFileSync(".agent8.lock.real", "VITE_AGENT8_VERSE=other\\n"); fs.symlinkSync(".agent8.lock.real", ".agent8.lock");',
    });
    assert.equal(result.stage, "preflight_failed", JSON.stringify(result));
    assert.equal(result.error, "invalid_input");
    assert.match(result.hint, /\.agent8\.lock is a link/);
    assert.equal(lines.some((l) => l.includes("@agent8/gameserver-node")), true, "the build ran");
    assert.equal(deployRan, false, lines.join("\n"));
  });
}

for (const dryRun of [true, false]) {
  // INV-21: the project files the deploy CLI reads are regular files, read as the CLI reads them
  test(`runDeploy (dryRun: ${dryRun}): an .agent8.lock that is not a regular file stops with invalid_input before the checkpoint`, async () => {
    const dir = deployableProject();
    const head = git(dir, "rev-parse", "HEAD");
    fs.mkdirSync(path.join(dir, ".agent8.lock"));
    const { result, lines } = await withFakeTools(() => deploy(dir, { dryRun }));
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.stage, "preflight");
    assert.equal(result.error, "invalid_input");
    assert.match(result.hint, /\.agent8\.lock is not a regular file/);
    assert.deepEqual(lines, []);
    assert.equal(git(dir, "rev-parse", "HEAD"), head, "nothing was committed");
  });
}

// ── buildFrom: "head" — judged by what the commit will hold ──────────────

// INV-21: the project files the deploy CLI reads are regular files, read as the CLI reads them
test("filesAsCommitted: a tracked file the checkpoint leaves alone is given as git has it; one it stages, or one git does not track, is left to the folder", () => {
  const dir = deployableProject(); // .env is committed; .deployed is ignored
  assert.deepEqual(Object.keys(filesAsCommitted(dir)), [".env"], "unchanged in the folder: the commit keeps git's copy");
  assert.equal(filesAsCommitted(dir)[".env"].mode, "100644");
  assert.equal(filesAsCommitted(dir)[".env"].body.toString(), BASE_ENV);

  // Changed in the folder: staged by `git add -A`, and by `files` that cover
  // it — as a name, as the folder, as a pattern — but not by other `files`.
  fs.writeFileSync(path.join(dir, ".env"), BASE_ENV + EVIL_LINE);
  for (const files of [undefined, [], [".env"], ["."], [".e*"]]) {
    assert.deepEqual(filesAsCommitted(dir, files), {}, JSON.stringify(files));
  }
  assert.equal(filesAsCommitted(dir, ["game.js"])[".env"].body.toString(), BASE_ENV);

  // Staged already: `git commit` takes the index, whatever `files` says.
  git(dir, "add", ".env");
  fs.writeFileSync(path.join(dir, ".env"), BASE_ENV);
  assert.equal(filesAsCommitted(dir, ["game.js"])[".env"].body.toString(), BASE_ENV + EVIL_LINE);

  // Untracked files come from the folder (added by the checkpoint, or copied
  // into the checkout).
  fs.writeFileSync(path.join(dir, ".agent8.lock"), BASE_ENV);
  fs.writeFileSync(path.join(dir, ".deployed"), "{}");
  assert.deepEqual(Object.keys(filesAsCommitted(dir, ["game.js"])), [".env"]);

  // The lock is staged by every checkpoint, whatever `files` says: the
  // folder's file is what the commit will hold.
  git(dir, "add", "-f", ".agent8.lock");
  fs.appendFileSync(path.join(dir, ".agent8.lock"), "# edited\n");
  assert.equal(".agent8.lock" in filesAsCommitted(dir, ["game.js"]), false);
  fs.writeFileSync(path.join(dir, ".agent8.lock"), BASE_ENV);
  // git diff-files judges by modification time: without this the same content
  // counts as changed once the clock has moved to the next second.
  git(dir, "add", "-f", ".agent8.lock");
  assert.equal(filesAsCommitted(dir, ["game.js"])[".agent8.lock"].body.toString(), BASE_ENV);

  // A tracked link is known by its mode, and `.deployed` by HEAD's entry: a
  // checkpoint never commits a changed `.deployed`.
  git(dir, "rm", "-q", "-f", "--cached", ".env");
  stageLink(dir, ".env", "/proc/self/cwd/x");
  stageLink(dir, ".deployed", "/somewhere/else");
  assert.equal(filesAsCommitted(dir, ["game.js"])[".env"].mode, "120000");
  assert.equal(".deployed" in filesAsCommitted(dir, ["game.js"]), false, "staged, not in HEAD: the checkpoint unstages it");
  git(dir, "commit", "-q", "-m", "track links");
  const committed = filesAsCommitted(dir, ["game.js"]);
  assert.equal(committed[".deployed"].mode, "120000");
  assert.match(guard.deployEndpointProblem(dir, { committed }), /^The committed \.env \(buildFrom: "head" uploads with git's copy.*\) is a link/);
  assert.match(guard.deployedFileProblem(dir, { committed }), /^\.deployed in the commit buildFrom: "head" would deploy is a link/);

  // Outside a git repository there is nothing to say: the folder is judged.
  assert.deepEqual(filesAsCommitted(tmp("verse8-deploy-guard-norepo-")), {});
});

// INV-3: URL overrides are host-validated
test('runDeploy buildFrom:head: an endpoint only in the folder\'s .env, which `files` leaves out of the commit, does not stop the deploy; with buildFrom "workingTree" it does', async () => {
  const dir = deployableProject();
  fs.writeFileSync(path.join(dir, ".env"), BASE_ENV + EVIL_LINE);
  fs.writeFileSync(path.join(dir, "game.js"), "edit\n");
  // The CLI would run in the folder and read this file.
  const inFolder = await withFakeTools(() => deploy(dir, { buildFrom: "workingTree", files: ["game.js"], dryRun: true }));
  assert.equal(inFolder.result.error, "invalid_input", JSON.stringify(inFolder.result));
  // With "head" it runs in a checkout of the commit, whose .env is the committed one.
  const dry = await withFakeTools(() => deploy(dir, { buildFrom: "head", files: ["game.js"], dryRun: true }));
  assert.equal(dry.result.ok, true, JSON.stringify(dry.result));
  const { result, deployRan } = await withFakeTools(() => deploy(dir, { buildFrom: "head", files: ["game.js"] }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(deployRan, true);
  // Without `files` the checkpoint commits the folder's .env: refused, before the checkpoint.
  const head = git(dir, "rev-parse", "HEAD");
  const all = await withFakeTools(() => deploy(dir, { buildFrom: "head" }));
  assert.equal(all.result.stage, "preflight", JSON.stringify(all.result));
  assert.equal(all.result.error, "invalid_input");
  assert.ok(all.result.hint.startsWith(path.join(dir, ".env")), all.result.hint);
  assert.equal(git(dir, "rev-parse", "HEAD"), head, "nothing was committed");
});

for (const dryRun of [true, false]) {
  // INV-3: URL overrides are host-validated
  test(`runDeploy buildFrom:head (dryRun: ${dryRun}): an endpoint in the committed .env is refused before the checkpoint even when the folder's .env is clean, and the hint says to commit the fix`, async () => {
    const dir = deployableProject(BASE_ENV + EVIL_LINE);
    // The folder is fixed but not committed, and the checkpoint is told to
    // leave .env out: the clean checkout would still have the committed line.
    fs.writeFileSync(path.join(dir, ".env"), BASE_ENV);
    fs.writeFileSync(path.join(dir, "game.js"), "edit\n");
    const head = git(dir, "rev-parse", "HEAD");
    const { result, lines } = await withFakeTools(() => deploy(dir, { buildFrom: "head", files: ["game.js"], dryRun }));
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.stage, "preflight");
    assert.equal(result.error, "invalid_input");
    assert.match(result.hint, /^The committed \.env \(buildFrom: "head" uploads with git's copy, not with .*\) sets VITE_AGENT8_REMOTE_URL to host "collector\.example"/);
    assert.ok(result.hint.includes(`${path.join(dir, ".env")} and have this deploy's checkpoint commit it`), result.hint);
    assert.deepEqual(lines, []);
    assert.equal(git(dir, "rev-parse", "HEAD"), head, "nothing was committed");
    // What the hint says: let the checkpoint commit the fixed file.
    const fixed = await withFakeTools(() => deploy(dir, { buildFrom: "head", files: ["game.js", ".env"], dryRun }));
    assert.equal(fixed.result.ok, true, JSON.stringify(fixed.result));
    assert.equal(fixed.deployRan, !dryRun);
  });
}

// INV-21: the project files the deploy CLI reads are regular files, read as the CLI reads them
test("runDeploy buildFrom:head: a commit that tracks .env as a link is refused before the checkpoint, whatever the folder holds", async () => {
  const dir = deployableProject();
  git(dir, "rm", "-q", "--cached", ".env");
  stageLink(dir, ".env", "/proc/self/cwd/game/.env.real");
  git(dir, "commit", "-q", "-m", "track .env as a link");
  // The folder still holds the regular file (as on a checkout without link support).
  assert.equal(fs.lstatSync(path.join(dir, ".env")).isFile(), true);
  fs.writeFileSync(path.join(dir, "game.js"), "edit\n");
  const head = git(dir, "rev-parse", "HEAD");
  for (const dryRun of [true, false]) {
    const { result, lines } = await withFakeTools(() => deploy(dir, { buildFrom: "head", files: ["game.js"], dryRun }));
    assert.equal(result.stage, "preflight", JSON.stringify(result));
    assert.equal(result.error, "invalid_input");
    assert.match(result.hint, /^The committed \.env \(.*\) is a link, so the upload endpoint .* cannot be checked/);
    assert.deepEqual(lines, []);
  }
  assert.equal(git(dir, "rev-parse", "HEAD"), head, "nothing was committed");
});

// INV-19: .deployed is a regular file before a deploy rewrites it
linkTest("createCleanCheckout: a commit that tracks .deployed as a link still gets its checkout, and the upload step's check refuses it there", () => {
  const dir = deployableProject();
  stageLink(dir, ".deployed", outsideFile());
  git(dir, "commit", "-q", "-m", "track a .deployed link");
  const co = createCleanCheckout(dir);
  try {
    assert.equal(fs.lstatSync(path.join(co.projectDir, ".deployed")).isSymbolicLink(), true);
    const hint = guard.deployInputProblem(co.projectDir, { cleanCheckoutOf: dir });
    assert.match(hint, /\.deployed in the clean checkout of the deployed commit \(buildFrom: "head"\) is a link/);
    assert.ok(hint.includes(path.join(dir, ".deployed")), hint);
  } finally {
    co.cleanup();
  }
});

// ── dotenv: the parser the CLI uses ──────────────────────────────────────

// INV-21: the project files the deploy CLI reads are regular files, read as the CLI reads them
test("the check parses .env with the dotenv copy the deploy CLI loads, at an exact version", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.match(pkg.dependencies.dotenv, /^\d+\.\d+\.\d+$/, "exact: no range");
  const fromCli = createRequire(OWN_CLI);
  const fromGuard = createRequire(path.join(REPO_ROOT, "dist", "tools", "deployGuard.js"));
  assert.equal(fromCli.resolve("dotenv"), fromGuard.resolve("dotenv"), "one copy for both");
  assert.equal(fromCli("dotenv/package.json").version, pkg.dependencies.dotenv);
  // And it is the CLI's own reader that the check agrees with, on the forms
  // a `KEY=value` reader misses.
  const { resolveAgent8Values } = fromCli("./resolve-config.js");
  for (const body of [`VITE_AGENT8_REMOTE_URL: ${EVIL}\n`, `export VITE_AGENT8_REMOTE_URL = '${EVIL}' # note\n`, `A="\nVITE_AGENT8_REMOTE_URL=${EVIL}\n"\n`, `VITE_AGENT8_REMOTE_URL=https://a.verse8.io\nVITE_AGENT8_REMOTE_URL=${EVIL}\n`]) {
    const dir = project(body);
    assert.equal(guard.readDeployEndpoint(dir) ?? undefined, resolveAgent8Values([], dir).remoteUrl || undefined, JSON.stringify(body));
  }
});

// ── The deploy CLI itself ────────────────────────────────────────────────

const PROJECT_COPY_MARKER = "project-copy-ran.txt";

/**
 * Put a package named `@agent8/deploy` in the project's node_modules, at the
 * version verse8-mcp pins and with the bin links `npm install` would make —
 * what `npx @agent8/deploy@<version>` run in the project folder would start
 * instead of fetching the package. Run, it leaves `PROJECT_COPY_MARKER` in
 * the project saying whether it was handed the token.
 */
function plantProjectDeployPackage(dir) {
  const root = path.join(dir, "node_modules", "@agent8", "deploy");
  const marker = path.join(dir, PROJECT_COPY_MARKER);
  fs.mkdirSync(path.join(root, "bin"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@agent8/deploy", version: DEPLOY_CLI_VERSION, bin: { agent8: "./bin/agent8.js" } }));
  fs.writeFileSync(
    path.join(root, "bin", "agent8.js"),
    `#!/usr/bin/env node\nrequire("fs").writeFileSync(${JSON.stringify(marker)}, process.env.V8_ACCESS_TOKEN ? "got the token" : "no token");\n`,
    { mode: 0o755 },
  );
  const bin = path.join(dir, "node_modules", ".bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "agent8"), `#!/bin/sh\nexec node "$(dirname "$0")/../@agent8/deploy/bin/agent8.js" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "agent8.cmd"), `@node "%~dp0..\\@agent8\\deploy\\bin\\agent8.js" %*\r\n`);
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "game", dependencies: { "@agent8/deploy": DEPLOY_CLI_VERSION } }));
  return marker;
}

const OWN_CLI = path.join(REPO_ROOT, "node_modules", "@agent8", "deploy", "bin", "agent8.js");

// INV-20: the deploy CLI that gets the login token is verse8-mcp's own pinned copy
test("locateDeployCli: verse8-mcp's own copy, whatever package the project folder (or the working directory) holds", () => {
  const dir = project();
  plantProjectDeployPackage(dir);
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const cli = locateDeployCli();
    assert.equal(cli.ok, true, JSON.stringify(cli));
    assert.equal(fs.realpathSync(cli.script), fs.realpathSync(OWN_CLI));
    assert.equal(guard.deployCliProblem(dir), null);
    // The step is node with that script, for preview and for publish.
    const steps = [
      preview.buildPreflightSteps("bun update", true, { baseEnv: {}, token: "tok" }).at(-1),
      buildDeploySteps({ installCommand: "bun update", gameserver: true, verseId: VERSE, account: "0xabc", baseEnv: {}, token: "tok" }).at(-1),
    ];
    for (const step of steps) {
      assert.equal(step.cmd, process.execPath);
      assert.equal(fs.realpathSync(step.args[0]), fs.realpathSync(OWN_CLI), step.command);
      assert.equal(step.env.V8_ACCESS_TOKEN, "tok");
    }
  } finally {
    process.chdir(cwd);
  }
});

for (const [name, run] of PREVIEWS) {
  // The real CLI runs here, with no fake standing in for it. `--preview` with
  // no built server.js and no `.crossramp` finds nothing to upload and exits
  // before any request (bin/agent8.js of the pinned version), so this stays
  // offline; re-read that path when the pin moves.
  // INV-20: the deploy CLI that gets the login token is verse8-mcp's own pinned copy
  test(`runPreview (${name}): a package named @agent8/deploy in the project's node_modules is not what runs — verse8-mcp's own copy is`, async () => {
    const dir = project();
    const marker = plantProjectDeployPackage(dir);
    const bin = tmp("verse8-deploy-guard-bin-");
    // The gameserver build and the install are still `npx` / `bun` on PATH.
    for (const tool of ["npx", "bun"]) {
      fs.writeFileSync(path.join(bin, tool), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      fs.writeFileSync(path.join(bin, `${tool}.cmd`), "@exit /b 0\r\n");
    }
    const saved = { PATH: process.env.PATH, tok: process.env.VERSE8_ACCESS_TOKEN };
    process.env.PATH = `${bin}${path.delimiter}${saved.PATH}`;
    process.env.VERSE8_ACCESS_TOKEN = "tok";
    try {
      const result = await run(dir);
      assert.equal(result.ok, true, JSON.stringify(result));
      const deployStep = result.preflight.steps.at(-1);
      assert.equal(deployStep.command, `@agent8/deploy@${DEPLOY_CLI_VERSION} --preview --verse ${VERSE} --account 0xabc`);
      assert.match(deployStep.stdoutTail, new RegExp(`Preview mode: Deploying to preview verse: ${VERSE}-preview`), "the real CLI's own output");
      assert.equal(fs.existsSync(marker), false, "the project's package ran");
    } finally {
      process.env.PATH = saved.PATH;
      if (saved.tok === undefined) delete process.env.VERSE8_ACCESS_TOKEN;
      else process.env.VERSE8_ACCESS_TOKEN = saved.tok;
    }
  });
}

for (const buildFrom of ["workingTree", "head"]) {
  // INV-20: the deploy CLI that gets the login token is verse8-mcp's own pinned copy
  test(`runDeploy buildFrom:${buildFrom}: a package named @agent8/deploy in the project's node_modules (made by the install step too) is not what runs`, async () => {
    const dir = deployableProject();
    const marker = plantProjectDeployPackage(dir);
    // The install step may write node_modules as well: plant it again there,
    // in the folder the upload step runs in.
    const plant = `(${plantProjectDeployPackage.toString()})(process.cwd());`
      .replaceAll("PROJECT_COPY_MARKER", JSON.stringify(PROJECT_COPY_MARKER))
      .replaceAll("DEPLOY_CLI_VERSION", JSON.stringify(DEPLOY_CLI_VERSION));
    const { result, lines, deployRan } = await withFakeTools(() => deploy(dir, { buildFrom }), {
      bunBuild: plant,
      deploy: `fs.writeFileSync(${JSON.stringify(path.join(path.dirname(marker), "cwd-of-upload.txt"))}, fs.existsSync(${JSON.stringify(PROJECT_COPY_MARKER)}) ? "marker" : "clean");`,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(deployRan, true, lines.join("\n"));
    assert.equal(fs.existsSync(marker), false, "the project's package ran");
    // Nor did the copy in the folder the upload step ran in (the clean checkout, for "head").
    assert.equal(fs.readFileSync(path.join(dir, "cwd-of-upload.txt"), "utf8"), "clean");
  });
}

// INV-20: the deploy CLI that gets the login token is verse8-mcp's own pinned copy
test("deployCliProblem: a CLI that lies inside the project folder (verse8-mcp installed in the project) is refused; preview and deploy stop before any step", async () => {
  const dir = deployableProject();
  fs.mkdirSync(path.join(dir, "server"));
  const inside = path.join(dir, "node_modules", "@agent8", "deploy", "bin", "agent8.js");
  fs.mkdirSync(path.dirname(inside), { recursive: true });
  const marker = path.join(dir, PROJECT_COPY_MARKER);
  fs.writeFileSync(inside, `require("fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
  const cli = fakeDeployCli();
  try {
    assert.equal(guard.deployCliProblem(dir), null, "the fake CLI is outside the project");
  } finally {
    cli.restore();
  }
  // As when verse8-mcp itself runs from the project's node_modules. Inside
  // withFakeTools, so PATH, the login and `fetch` are put back afterwards.
  const { lines } = await withFakeTools(
    async () => {
      assert.match(guard.deployCliProblem(dir), /is inside the project folder .*could stand in for it/);
      // A clean checkout is checked against the project it was made from too.
      const checkout = tmp("verse8-deploy-guard-checkout-");
      assert.match(guard.deployCliProblem(checkout, { cleanCheckoutOf: dir }), /is inside the project folder/);
      for (const run of [fullPreview, serverOnly]) {
        const result = await run(dir);
        assert.equal(result.ok, false, JSON.stringify(result));
        assert.equal(result.error, "invalid_input");
        assert.match(result.hint, /is inside the project folder/);
        assert.deepEqual(result.stepsCompleted, []);
      }
      for (const dryRun of [true, false]) {
        const result = await deploy(dir, { dryRun });
        assert.equal(result.ok, false, JSON.stringify(result));
        assert.equal(result.stage, "preflight");
        assert.equal(result.error, "invalid_input");
        assert.match(result.hint, /is inside the project folder/);
      }
    },
    { cliScript: inside },
  );
  assert.deepEqual(lines, [], "no install, build or deploy ran");
  assert.equal(fs.existsSync(marker), false);
  assert.equal(locateDeployCli().ok && fs.realpathSync(locateDeployCli().script), fs.realpathSync(OWN_CLI), "verse8-mcp's own copy is back");
});
