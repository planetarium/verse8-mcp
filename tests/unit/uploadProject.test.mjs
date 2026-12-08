// INV-18: Uploading a local folder sends only what the preview listed, never through a link, and one plan creates at most one project.
// INV-17: A user-confirmation action writes nothing without the user's "Run".
// verse8_upload_project — a local game folder becomes a new Verse8 project
// through the agent8 backend's streaming import. fetch is mocked.
//  - the preview sends nothing and lists what goes out and what is left out
//  - a source folder that is (or is inside) a secret or history folder is
//    refused; inside it, secret files, dependencies, build output, history
//    and links are left out whatever the arguments, in any letter case, and
//    none of their bytes reach the request
//  - the request is the web import's: NDJSON, header {title, projectRepo},
//    one {path, content, encoding} line per file
//  - nothing is sent without the planId and the user's Run
//  - one plan creates at most one project: a repeat returns the recorded
//    project, calls waiting at the prompt together send once, an unknown
//    outcome refuses the same planId, a refusal before the project exists
//    lets it run again, and an unreadable or unwritable record stops it

import { test, after } from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import {
  MAX_LISTED,
  MAX_UPLOAD_REQUEST_BYTES,
  UPLOAD_EXCLUDED_DIRS,
  _resetUploadProjectStateForTests,
  excludedDir,
  excludedFile,
  projectRepoFor,
  refusedSource,
  resolveSourceDir,
  runUploadProject,
  uploadProjectInputSchema,
  uploadRecordPath,
  _setRecordReaderForTests,
  _setGitignoreBudgetForTests,
  _readExaminedForTests,
} from "../../dist/tools/uploadProject.js";
import { createServer } from "../../dist/server.js";
import { clearLog, peekAll } from "../../dist/util/v8CallLog.js";

const SECRET = "SECRET-VALUE-must-not-leave-0123456789";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0xff, 0xfe]);
const RUN = { action: "accept", content: { choice: "Run" } };
const ROUTE = "/api/upload-project-stream";
const ok = (n = 1, p = `someone/my-game-${n}`) => new Response(JSON.stringify({ project: { id: 4100 + n, name: p.split("/")[1], path: p }, commit: { id: `c0ffee${n}` } }), { status: 200 });

const made = [];
after(() => {
  for (const p of made) fs.rmSync(p, { recursive: true, force: true });
});

function tmp(prefix) {
  const p = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(p);
  return p;
}

function write(root, rel, content) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

const dirLink = (target, at) => fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");

/** A game folder with everything that must stay behind next to what must go. */
function gameFolder() {
  const parent = tmp("verse8-upload-");
  const root = path.join(parent, "my-game");
  write(root, "index.html", "<!doctype html><title>game</title>\n");
  write(root, "package.json", '{"name":"my-game"}\n');
  write(root, "src/main.ts", 'console.log("héllo\\n");\r\n');
  write(root, "public/hero.png", PNG);
  write(root, ".env", `API_KEY=${SECRET}\n`);
  write(root, ".env.local", `TOKEN=${SECRET}\n`);
  write(root, ".envrc", `export TOKEN=${SECRET}\n`);
  write(root, "config/.ENV.production", `X=${SECRET}\n`);
  write(root, ".npmrc", `//registry.npmjs.org/:_authToken=${SECRET}\n`);
  write(root, "certs/server.pem", SECRET);
  write(root, "id_ed25519", SECRET);
  write(root, ".verse8/token", SECRET);
  write(root, ".git/HEAD", `ref: refs/heads/main ${SECRET}\n`);
  write(root, "lib/sub/.git", `gitdir: /home/someone/${SECRET}\n`);
  write(root, "Node_Modules/lib/index.js", SECRET);
  write(root, "packages/a/node_modules/x.js", SECRET);
  write(root, "DIST/bundle.js", SECRET);
  write(root, ".DS_Store", SECRET);
  // Links are never followed: one to a folder outside (a junction on
  // Windows needs no privilege), one to a file outside when the platform
  // lets this user make it.
  const outside = path.join(parent, "outside");
  write(outside, "leak.txt", SECRET);
  dirLink(outside, path.join(root, "linked-dir"));
  let fileLink = false;
  try {
    fs.symlinkSync(path.join(outside, "leak.txt"), path.join(root, "linked-file.txt"));
    fileLink = true;
  } catch {
    /* no privilege for file links on this machine */
  }
  return { parent, root, fileLink };
}

/** A small folder of `n` plain files. */
function plainFolder(n = 2, name = "small-game") {
  const root = path.join(tmp("verse8-upload-plain-"), name);
  for (let i = 0; i < n; i++) write(root, `f${String(i).padStart(4, "0")}.txt`, `file ${i}\n`);
  return root;
}

/**
 * Runs f with a mocked backend, a login and its own config folder (the
 * upload record). `answer(call, n)` decides each POST: a Response, or throws.
 */
async function withBackend(f, answer) {
  const saved = { fetch: globalThis.fetch, tok: process.env.VERSE8_ACCESS_TOKEN, xdg: process.env.XDG_CONFIG_HOME, be: process.env.VERSE8_AGENT8_BACKEND_URL };
  const calls = [];
  let n = 0;
  globalThis.fetch = async (u, init = {}) => {
    const url = new URL(u);
    const body = init.body ? Buffer.from(init.body).toString("utf8") : "";
    const call = { method: init.method ?? "GET", origin: url.origin, path: url.pathname, headers: Object.fromEntries(new Headers(init.headers ?? {}).entries()), body, redirect: init.redirect };
    calls.push(call);
    if (url.pathname !== ROUTE) return new Response("unrouted", { status: 599 });
    n += 1;
    if (answer) return answer(call, n);
    return ok(n);
  };
  process.env.VERSE8_ACCESS_TOKEN = "tok-upload";
  process.env.XDG_CONFIG_HOME = tmp("verse8-upload-cfg-");
  delete process.env.VERSE8_AGENT8_BACKEND_URL;
  _resetUploadProjectStateForTests();
  try {
    return await f(calls);
  } finally {
    globalThis.fetch = saved.fetch;
    for (const [k, v] of [["VERSE8_ACCESS_TOKEN", saved.tok], ["XDG_CONFIG_HOME", saved.xdg], ["VERSE8_AGENT8_BACKEND_URL", saved.be]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function hostThat(answer) {
  const asked = [];
  return { asked, canAsk: true, ask: async (message) => (asked.push(message), typeof answer === "function" ? answer() : answer) };
}

const run = (root, extra = {}, host, cwd = os.tmpdir()) => runUploadProject(uploadProjectInputSchema.parse({ sourceDir: root, title: "My Game!", ...extra }), cwd, host);
const posts = (calls) => calls.filter((c) => c.path === ROUTE);
const lines = (body) => body.trimEnd().split("\n").map((l) => JSON.parse(l));
/** Waits for `cond`, failing instead of hanging after `ms`. */
async function until(cond, ms = 5000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 5));
  }
}

// ── preview ──

test("preview: sends nothing, lists the files that go out and everything left out with its reason", async () => {
  const { root, fileLink } = gameFolder();
  await withBackend(async (calls) => {
    const r = await run(root);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(calls.length, 0);
    assert.equal(r.dryRun, true);
    assert.equal(r.runCondition, "user_confirm");
    assert.match(r.planId, /^v1\./);
    assert.equal(r.projectRepo, "my-game");
    assert.deepEqual(r.files.list, ["index.html", "package.json", "public/hero.png", "src/main.ts"]);
    assert.equal(r.files.count, 4);
    assert.equal(r.files.limitBytes, MAX_UPLOAD_REQUEST_BYTES);
    assert.equal(r.changes.length, 2);
    const ex = Object.fromEntries(r.excluded.list.map((e) => [e.path, e.reason]));
    assert.deepEqual(ex, {
      ".DS_Store": "system_file",
      ".env": "secret",
      ".env.local": "secret",
      ".envrc": "secret",
      ".git/": "repository_history",
      ".npmrc": "secret",
      ".verse8/": "secret",
      "DIST/": "build_output",
      "Node_Modules/": "dependencies",
      "certs/server.pem": "secret",
      "config/.ENV.production": "secret",
      id_ed25519: "secret",
      "lib/sub/.git": "repository_history",
      "linked-dir": "link",
      ...(fileLink ? { "linked-file.txt": "link" } : {}),
      "packages/a/node_modules/": "dependencies",
    });
    assert.match(r.confirmation, /^Upload this local folder to Verse8 as a NEW project\? Folder: ".*my-game" \/ Sends 4 files \(94 B\) to a new project titled "My Game!"; no \.gitignore was applied, so only the name rules decided what is left out: files with known secret names \(not a content scan\), dependencies, build output, history and links are left out/);
    assert.ok(!JSON.stringify(r).includes(SECRET));
  });
});

test("excludedFile / excludedDir / projectRepoFor: every listed name, in any letter case", () => {
  const secrets = [".env", ".env.example", ".Env.local", ".ENVRC", ".env_local", "prod.env", ".netrc", "_netrc", ".git-credentials", ".pypirc", ".pgpass", ".htpasswd", ".dev.vars", "credentials.json", "Secrets.json", "id_rsa", "id_dsa", "ID_ECDSA", "id_ed25519.pub", "a.key", "B.PEM", "store.p12", "c.pfx", "d.JKS", "e.keystore", "server.pem.bak", "my-service-account-1a2b.json", "app-firebase-adminsdk-x.json", "prod.tfvars", "terraform.tfstate"];
  for (const n of secrets) assert.equal(excludedFile(n), "secret", n);
  for (const n of [".DS_Store", "Thumbs.db", "desktop.ini"]) assert.equal(excludedFile(n), "system_file", n);
  for (const n of ["main.ts", "env.ts", "environment.json", "keys.ts", "README.md", "secret-level.json"]) assert.equal(excludedFile(n), null, n);
  // Dependency folders are dependencyDir's to judge (it may look inside a venv).
  for (const [name, listed] of Object.entries(UPLOAD_EXCLUDED_DIRS)) {
    const why = listed === "dependencies" ? null : listed;
    assert.equal(excludedDir(name), why, name);
    assert.equal(excludedDir(name.toUpperCase()), why, name.toUpperCase());
  }
  assert.deepEqual(Object.keys(UPLOAD_EXCLUDED_DIRS).sort(), [".aws", ".azure", ".cache", ".docker", ".env", ".git", ".gnupg", ".hg", ".kube", ".netlify", ".next", ".nuxt", ".output", ".parcel-cache", ".pnpm-store", ".ssh", ".svelte-kit", ".svn", ".terraform.d", ".turbo", ".venv", ".vercel", ".verse8", ".vite", "__pycache__", "bower_components", "build", "coverage", "dist", "jspm_packages", "node_modules", "venv"]);
  assert.equal(projectRepoFor("My Game!"), "my-game");
  assert.equal(projectRepoFor("게임"), "project");
  assert.equal(projectRepoFor("a".repeat(80)).length, 60);
});

test("source folder: one that is, or is inside, a secret or history folder is refused, nothing read or sent", async () => {
  const { root } = gameFolder();
  write(root, ".git/config", `[remote "origin"]\n url = https://oauth2:${SECRET}@gitlab.verse8.io/a/b.git\n`);
  write(root, ".git/hooks/pre-commit", SECRET);
  const home = tmp("verse8-upload-home-");
  write(home, ".ssh/id_rsa", SECRET);
  write(home, ".AWS/credentials", SECRET);
  await withBackend(async (calls) => {
    write(process.env.XDG_CONFIG_HOME, "verse8/token", SECRET);
    for (const dir of [path.join(root, ".git"), path.join(root, ".GIT", "hooks"), path.join(root, ".verse8"), path.join(home, ".ssh"), path.join(home, ".AWS"), path.join(process.env.XDG_CONFIG_HOME, "verse8")]) {
      const r = await run(dir);
      assert.equal(r.error, "invalid_input", `${dir}: ${JSON.stringify(r)}`);
      assert.match(r.hint, /is never uploaded/);
      assert.ok(!JSON.stringify(r).includes(SECRET));
    }
    assert.equal(calls.length, 0);
    assert.equal(refusedSource(root), null);
    // The config folder above the Verse8 one (XDG_CONFIG_HOME) is a config root: refused too.
    const r = await run(process.env.XDG_CONFIG_HOME, {}, undefined);
    assert.equal(r.error, "invalid_input", JSON.stringify(r));
    assert.match(r.hint, /config folder that holds many tools/);
  });
});

test("source folder: a link is refused; `~/…` is the home folder, a relative path the same folder and plan, `~name` is not the home folder", async () => {
  const { parent, root } = gameFolder();
  const link = path.join(parent, "via-link");
  dirLink(root, link);
  // The home folder is passed in: tests never point at the real one.
  assert.equal(resolveSourceDir("~/my-game", "/elsewhere", parent), path.join(parent, "my-game"));
  assert.equal(resolveSourceDir("~", "/elsewhere", parent), path.join(parent));
  assert.equal(resolveSourceDir("~my-game", parent, "/not-home"), path.join(parent, "~my-game"));
  await withBackend(async (calls) => {
    const r = await run(link);
    assert.equal(r.error, "invalid_input");
    assert.match(r.hint, /is a link/);
    const abs = await run(root);
    const rel = await run("my-game", {}, undefined, parent);
    assert.equal(rel.planId, abs.planId, JSON.stringify(rel));
    const named = await run("~my-game", {}, undefined, parent);
    assert.equal(named.error, "invalid_input", "`~my-game` is a relative name, not the home folder");
    assert.equal(calls.length, 0);
  });
});

test("preview: a folder with nothing to upload is nothing_to_upload, with the left-out list", async () => {
  const root = tmp("verse8-upload-empty-");
  write(root, ".env", SECRET);
  await withBackend(async (calls) => {
    const r = await run(root);
    assert.equal(r.error, "nothing_to_upload");
    assert.equal(r.excluded.count, 1);
    assert.equal(calls.length, 0);
  });
});

test("preview: past MAX_LISTED files the list is cut and the rest counted", async () => {
  const root = plainFolder(MAX_LISTED + 1);
  await withBackend(async () => {
    const r = await run(root);
    assert.equal(r.files.count, MAX_LISTED + 1);
    assert.equal(r.files.list.length, MAX_LISTED);
    assert.equal(r.files.notListed, 1);
  });
});

test("size: files over the limit are refused from their sizes, before any is read", async () => {
  const root = tmp("verse8-upload-big-");
  write(root, "index.html", "x");
  const big = path.join(root, "assets", "huge.bin");
  fs.mkdirSync(path.dirname(big), { recursive: true });
  fs.writeFileSync(big, "");
  fs.truncateSync(big, MAX_UPLOAD_REQUEST_BYTES);
  try {
    await withBackend(async (calls) => {
      const r = await run(root);
      assert.equal(r.error, "upload_too_large", JSON.stringify(r));
      assert.match(r.hint, /the files from/);
      assert.equal(r.bytes, MAX_UPLOAD_REQUEST_BYTES + 1);
      assert.equal(r.largest[0].path, "assets/huge.bin");
      assert.equal(calls.length, 0);
    });
  } finally {
    fs.rmSync(big, { force: true });
  }
});

test("size: files under the limit whose request (base64) is over it are refused, nothing sent", async () => {
  const root = tmp("verse8-upload-b64-");
  const bin = path.join(root, "assets", "blob.bin");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, Buffer.alloc(Math.ceil(MAX_UPLOAD_REQUEST_BYTES * 0.76), 0xff));
  try {
    await withBackend(async (calls) => {
      const r = await run(root);
      assert.equal(r.error, "upload_too_large", JSON.stringify({ ...r, largest: undefined }));
      assert.match(r.hint, /the request/);
      assert.ok(r.bytes >= MAX_UPLOAD_REQUEST_BYTES);
      assert.equal(calls.length, 0);
    });
  } finally {
    fs.rmSync(bin, { force: true });
  }
});

test("preview: a folder that is already a Verse8 project gets a warning, and the prompt says so", async () => {
  const root = plainFolder(1);
  write(root, ".verse8/project.json", "{}");
  await withBackend(async () => {
    const r = await run(root);
    assert.match(r.warnings.join("\n"), /is a Verse8 project: it has a \.verse8 folder\./);
    assert.match(r.confirmation, /this folder is a Verse8 project/);
  });
});

// ── run ──

test("run: after Run, one POST that is the web import's request and holds none of the left-out bytes", async () => {
  const { parent, root } = gameFolder();
  await withBackend(async (calls) => {
    const pre = await run(root);
    const host = hostThat(RUN);
    const r = await run(root, { planId: pre.planId }, host);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(host.asked.length, 1);
    assert.equal(host.asked[0], pre.confirmation);
    const sent = posts(calls);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].method, "POST");
    assert.equal(sent[0].origin, "https://agent8-backend.verse8.io");
    assert.equal(sent[0].redirect, "manual");
    assert.equal(sent[0].headers["content-type"], "application/x-ndjson");
    assert.equal(sent[0].headers.authorization, "Bearer tok-upload");
    assert.ok(!sent[0].body.includes(SECRET), "a left-out file's bytes were sent");
    const [head, ...files] = lines(sent[0].body);
    assert.deepEqual(head, { title: "My Game!", projectRepo: "my-game" });
    assert.deepEqual(files.map((f) => [f.path, f.encoding]), [
      ["index.html", "text"],
      ["package.json", "text"],
      ["public/hero.png", "base64"],
      ["src/main.ts", "text"],
    ]);
    assert.ok(Buffer.from(files[2].content, "base64").equals(PNG));
    assert.equal(files[3].content, 'console.log("héllo\\n");\r\n');
    assert.equal(Buffer.byteLength(sent[0].body), pre.files.requestBytes);
    assert.equal(r.projectPath, "someone/my-game-1");
    assert.equal(r.next.tool, "verse8_open_project");
    // The real path: on macOS the temporary folder is /var, really /private/var.
    assert.deepEqual(r.next.args, { project: "someone/my-game-1", targetDir: fs.realpathSync.native(parent) });
    assert.ok(fs.existsSync(path.join(root, ".env")), "the local folder must not change");
  });
});

test("run: UTF-8 with NUL goes as base64, a BOM stays in the text", async () => {
  const root = tmp("verse8-upload-enc-");
  write(root, "nul.txt", Buffer.from("a\u0000b", "utf8"));
  write(root, "bom.txt", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("hi")]));
  await withBackend(async (calls) => {
    const pre = await run(root);
    assert.equal((await run(root, { planId: pre.planId }, hostThat(RUN))).ok, true);
    const [, bom, nul] = lines(posts(calls)[0].body);
    assert.deepEqual([bom.path, bom.encoding, bom.content], ["bom.txt", "text", "﻿hi"]);
    assert.deepEqual([nul.path, nul.encoding], ["nul.txt", "base64"]);
    assert.equal(Buffer.from(nul.content, "base64").toString("utf8"), "a\u0000b");
  });
});

test("run: when <parent>/<slug> is taken, next gives no args and asks for another parent folder", async () => {
  const { root } = gameFolder();
  await withBackend(
    async () => {
      const pre = await run(root);
      const r = await run(root, { planId: pre.planId }, hostThat(RUN));
      assert.equal(r.next.args, undefined);
      assert.match(r.next.hint, /is taken/);
    },
    () => ok(1, "someone/my-game"),
  );
});

test("run: nothing is sent without the user's Run, or without the preview's planId", async () => {
  const { root } = gameFolder();
  await withBackend(async (calls) => {
    const pre = await run(root);
    const cancelled = await run(root, { planId: pre.planId }, hostThat({ action: "accept", content: { choice: "Cancel" } }));
    assert.equal(cancelled.error, "user_cancelled");
    const noHost = await run(root, { planId: pre.planId }, { canAsk: false, ask: async () => RUN });
    assert.equal(noHost.error, "confirm_unavailable");
    const forged = await run(root, { planId: "v1.0000" }, hostThat(RUN));
    assert.equal(forged.error, "plan_mismatch");
    const otherTitle = await run(root, { planId: pre.planId, title: "Other" }, hostThat(RUN));
    assert.equal(otherTitle.error, "plan_mismatch");
    assert.equal(posts(calls).length, 0);
  });
});

test("run: the prompt carries no control or format characters from the title or folder name; one file is '1 file'", async () => {
  const root = plainFolder(1, "evil‮game");
  await withBackend(async (calls) => {
    const title = "Hi‮\nthere\u0007";
    const pre = await run(root, { title });
    const host = hostThat({ action: "decline" });
    await run(root, { title, planId: pre.planId }, host);
    assert.doesNotMatch(host.asked[0], /[\p{Cc}\p{Cf}]/u);
    assert.match(host.asked[0], /Sends 1 file \(/);
    assert.equal(posts(calls).length, 0);
  });
});

test("run: a file changed after the preview (same length too) or while the prompt was open stops it before anything is sent", async () => {
  const { root } = gameFolder();
  await withBackend(async (calls) => {
    const pre = await run(root);
    write(root, "src/main.ts", 'console.log("hállo\\n");\r\n');
    const r = await run(root, { planId: pre.planId }, hostThat(RUN));
    assert.equal(r.error, "plan_mismatch", "same length, other content");
    const pre2 = await run(root);
    const during = await run(root, { planId: pre2.planId }, hostThat(() => (write(root, "src/new.ts", "x"), RUN)));
    assert.equal(during.error, "plan_mismatch");
    assert.equal(during.afterConfirmation, true);
    // A new secret file changes nothing that is sent: the plan still holds.
    const pre3 = await run(root);
    write(root, ".env.staging", SECRET);
    const done = await run(root, { planId: pre3.planId }, hostThat(RUN));
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(posts(calls).length, 1);
  });
});

test("run: a planId is tied to the login and the backend", async () => {
  const root = plainFolder(1);
  await withBackend(async (calls) => {
    const pre = await run(root);
    process.env.VERSE8_ACCESS_TOKEN = "tok-other";
    assert.equal((await run(root, { planId: pre.planId }, hostThat(RUN))).error, "plan_mismatch");
    process.env.VERSE8_ACCESS_TOKEN = "tok-upload";
    process.env.VERSE8_AGENT8_BACKEND_URL = "https://agent8-backend.staging.verse8.io";
    assert.equal((await run(root, { planId: pre.planId }, hostThat(RUN))).error, "plan_mismatch");
    assert.equal(posts(calls).length, 0);
  });
});

// ── one plan, one project ──

test("repeat: the same planId again returns the recorded project and sends nothing; a new preview warns even after the files changed", async () => {
  const { root } = gameFolder();
  await withBackend(async (calls) => {
    const pre = await run(root);
    const first = await run(root, { planId: pre.planId }, hostThat(RUN));
    assert.equal(first.ok, true);
    write(root, "src/main.ts", "edited after the upload");
    const host = hostThat(RUN);
    const again = await run(root, { planId: pre.planId }, host);
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.alreadyUploaded, true);
    assert.equal(again.projectPath, first.projectPath);
    assert.equal(host.asked.length, 0);
    assert.equal(posts(calls).length, 1);
    const record = fs.readFileSync(uploadRecordPath(), "utf8");
    assert.ok(!record.includes("tok-upload"), "the record must not hold the token");
    const next = await run(root);
    assert.notEqual(next.planId, pre.planId);
    assert.equal(next.alreadyUploaded.projectPath, first.projectPath);
    assert.match(next.warnings[0], /creates ANOTHER project/);
  });
});

test("two calls waiting at the prompt with the same planId, both answered Run: one POST, one project in the record", async () => {
  const { root } = gameFolder();
  let release;
  const answered = new Promise((r) => (release = r));
  await withBackend(async (calls) => {
    const pre = await run(root);
    const h1 = hostThat(() => answered.then(() => RUN));
    const h2 = hostThat(() => answered.then(() => RUN));
    const a = run(root, { planId: pre.planId }, h1);
    const b = run(root, { planId: pre.planId }, h2);
    try {
      await until(() => h1.asked.length === 1 && h2.asked.length === 1);
    } finally {
      release();
    }
    const results = await Promise.all([a, b]);
    assert.equal(posts(calls).length, 1, JSON.stringify(results));
    assert.equal(results.filter((r) => r.ok === true && !r.alreadyUploaded).length, 1, JSON.stringify(results));
    const other = results.find((r) => r.alreadyUploaded || r.error);
    assert.ok(other.alreadyUploaded === true || other.error === "upload_in_flight", JSON.stringify(other));
    const record = JSON.parse(fs.readFileSync(uploadRecordPath(), "utf8"));
    const attempts = record.attempts;
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].status, "created");
  });
});

test("while a send is waiting: the same planId is upload_in_flight, a new preview warns and its planId does not send; after a restart it is unknown", async () => {
  const { root } = gameFolder();
  let release;
  const held = new Promise((r) => (release = r));
  await withBackend(
    async (calls) => {
      const pre = await run(root);
      const a = run(root, { planId: pre.planId }, hostThat(RUN));
      try {
        await until(() => posts(calls).length === 1);
        const same = await run(root, { planId: pre.planId }, hostThat(RUN));
        assert.equal(same.error, "upload_in_flight", JSON.stringify(same));
        const fresh = await run(root);
        assert.match(fresh.warnings.join("\n"), /being sent now/);
        assert.equal(fresh.earlierAttempts[0].status, "sending");
        const second = await run(root, { planId: fresh.planId }, hostThat(RUN));
        assert.equal(second.error, "upload_in_flight", JSON.stringify(second));
        // As if the server restarted mid-request: nobody sends it any more.
        _resetUploadProjectStateForTests();
        const lost = await run(root, { planId: pre.planId }, hostThat(RUN));
        assert.equal(lost.error, "upload_outcome_unknown", JSON.stringify(lost));
        assert.match(lost.hint, /the server stopped while sending/);
        assert.equal((await run(root)).earlierAttempts[0].status, "unknown");
        assert.equal(posts(calls).length, 1);
      } finally {
        release();
      }
      await a;
    },
    async () => {
      await held;
      return ok(1);
    },
  );
});

test("unknown outcome: the same planId is refused without sending; a new preview gives a new planId that runs", async () => {
  const { root } = gameFolder();
  await withBackend(
    async (calls) => {
      const pre = await run(root);
      const lost = await run(root, { planId: pre.planId }, hostThat(RUN));
      assert.equal(lost.error, "upload_outcome_unknown", JSON.stringify(lost));
      const again = await run(root, { planId: pre.planId }, hostThat(RUN));
      assert.equal(again.error, "upload_outcome_unknown");
      assert.equal(posts(calls).length, 1);
      const next = await run(root);
      assert.notEqual(next.planId, pre.planId);
      assert.match(next.warnings.join("\n"), /unknown outcome/);
      assert.equal(next.earlierAttempts[0].status, "unknown");
      assert.match(next.confirmation, /earlier uploads of this folder with this title: unknown outcome at /);
      const done = await run(root, { planId: next.planId }, hostThat(RUN));
      assert.equal(done.ok, true, JSON.stringify(done));
      assert.equal(posts(calls).length, 2);
    },
    (_call, n) => {
      if (n === 1) throw new TypeError("fetch failed", { cause: Object.assign(new Error("socket hang up"), { code: "UND_ERR_SOCKET" }) });
      return ok(n);
    },
  );
});

const jsonRes = (status, body) => () => new Response(JSON.stringify(body), { status });
const refused = (code) => () => {
  throw new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
};
const brokenBody = (status) => () =>
  new Response(
    new ReadableStream({
      start(c) {
        c.error(new TypeError("terminated"));
      },
    }),
    { status },
  );
// [name, first answer, error, whether the same planId may send again]
const ANSWERS = [
  ["401", () => new Response("Unauthorized", { status: 401 }), "unauthorized", true],
  ["402", () => new Response("Payment required", { status: 402 }), "insufficient_credits", true],
  ["403 insufficient credit", () => new Response("Insufficient credit", { status: 403 }), "insufficient_credits", true],
  ["403", jsonRes(403, { error: "Forbidden" }), "forbidden", true],
  ["401, body unreadable", brokenBody(401), "unauthorized", true],
  ["edge 413 (no JSON)", () => new Response("<html>413 Request Entity Too Large</html>", { status: 413 }), "upload_too_large", true],
  ["header 400", jsonRes(400, { error: "projectRepo is required" }), "bad_request", true],
  ["307 redirect", () => new Response(null, { status: 307, headers: { Location: "https://elsewhere.example/x" } }), "upload_failed", true],
  ["connection refused", refused("ECONNREFUSED"), "upstream_unreachable", true],
  ["DNS failure", refused("ENOTFOUND"), "upstream_unreachable", true],
  ["backend 413 while writing", jsonRes(413, { error: "Upload is too large", details: "limit set by the environment" }), "upload_outcome_unknown", false],
  ["backend 413, reworded", jsonRes(413, { error: "Upload is too large: over the limit." }), "upload_outcome_unknown", false],
  ["400 malformed", jsonRes(400, { error: "Upload is malformed", details: "line 3" }), "upload_outcome_unknown", false],
  ["400 unknown wording", jsonRes(400, { error: "Something else" }), "upload_outcome_unknown", false],
  ["400, body unreadable", brokenBody(400), "upload_outcome_unknown", false],
  ["413, body unreadable", brokenBody(413), "upload_outcome_unknown", false],
  ["500", jsonRes(500, { error: "Failed to upload project" }), "upload_outcome_unknown", false],
  ["503 GitLab off", jsonRes(503, { error: "GitLab service is not enabled" }), "upstream_error", true],
  ["200 without a project", jsonRes(200, { ok: true }), "upload_outcome_unknown", false],
  ["socket broke", refused("UND_ERR_SOCKET"), "upload_outcome_unknown", false],
];

for (const [name, answer, error, again] of ANSWERS) {
  test(`backend answer ${name}: ${error}; the same planId ${again ? "may send again" : "is refused without sending"}`, async () => {
    const root = plainFolder(2);
    await withBackend(
      async (calls) => {
        const pre = await run(root);
        const r = await run(root, { planId: pre.planId }, hostThat(RUN));
        assert.equal(r.error, error, JSON.stringify(r));
        const second = await run(root, { planId: pre.planId }, hostThat(RUN));
        if (again) {
          assert.equal(second.ok, true, JSON.stringify(second));
          assert.equal(posts(calls).length, 2);
        } else {
          assert.equal(second.error, "upload_outcome_unknown", JSON.stringify(second));
          assert.equal(posts(calls).length, 1);
        }
      },
      (call, n) => (n === 1 ? answer(call) : ok(n)),
    );
  });
}

test("401: the hint says to log in again and preview again", async () => {
  const root = plainFolder(1);
  await withBackend(
    async () => {
      const pre = await run(root);
      const r = await run(root, { planId: pre.planId }, hostThat(RUN));
      assert.match(r.hint, /VERSE8_ACCESS_TOKEN/);
      assert.match(r.hint, /preview again/);
    },
    () => new Response("Unauthorized", { status: 401 }),
  );
});

test("record: a damaged record stops a run with nothing sent, says it is damaged, and is not overwritten", async () => {
  const root = plainFolder(1);
  await withBackend(async (calls) => {
    const pre = await run(root);
    fs.mkdirSync(path.dirname(uploadRecordPath()), { recursive: true });
    fs.writeFileSync(uploadRecordPath(), "{ damaged");
    const r = await run(root, { planId: pre.planId }, hostThat(RUN));
    assert.equal(r.error, "upload_failed", JSON.stringify(r));
    assert.match(r.hint, /is damaged \(not a record this version wrote\)/);
    assert.equal(fs.readFileSync(uploadRecordPath(), "utf8"), "{ damaged");
    assert.equal(posts(calls).length, 0);
  });
});

test("lock: a lock left by a process that is gone is cleared at once", async () => {
  const root = plainFolder(1);
  // A pid no process can have (pids stay below 2^22 on Linux and are multiples of 4 on Windows), written by this host.
  const gone = 2 ** 31 - 3;
  await withBackend(async (calls) => {
    const pre = await run(root);
    fs.mkdirSync(path.dirname(uploadRecordPath()), { recursive: true });
    fs.writeFileSync(`${uploadRecordPath()}.lock`, `${gone} ${os.hostname()}\n`);
    const started = Date.now();
    const r = await run(root, { planId: pre.planId }, hostThat(RUN));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
    assert.equal(posts(calls).length, 1);
  });
});

test("lock: waiting for a live holder does not block the process; the run goes on once it is released", async () => {
  const root = plainFolder(1);
  await withBackend(async (calls) => {
    const pre = await run(root);
    const lock = `${uploadRecordPath()}.lock`;
    fs.mkdirSync(path.dirname(uploadRecordPath()), { recursive: true });
    fs.writeFileSync(lock, `${process.pid}\n`);
    // Only fires if waiting for the lock leaves the event loop free.
    setTimeout(() => fs.rmSync(lock, { force: true }), 100);
    const started = Date.now();
    const r = await run(root, { planId: pre.planId }, hostThat(RUN));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
    assert.equal(posts(calls).length, 1);
  });
});

test("not logged in: not_logged_in, nothing read or sent", async () => {
  const { root } = gameFolder();
  await withBackend(async (calls) => {
    delete process.env.VERSE8_ACCESS_TOKEN;
    process.env.XDG_CONFIG_HOME = tmp("verse8-upload-nologin-");
    const r = await runUploadProject(uploadProjectInputSchema.parse({ sourceDir: root, title: "x" }), tmp("verse8-upload-cwd-"));
    assert.equal(r.error, "not_logged_in");
    assert.equal(calls.length, 0);
  });
});

// ── the tool as the host sees it ──

test("tools/list: verse8_upload_project is listed without a login, its description fits 2,048 characters", async () => {
  const saved = { tok: process.env.VERSE8_ACCESS_TOKEN, xdg: process.env.XDG_CONFIG_HOME };
  delete process.env.VERSE8_ACCESS_TOKEN;
  process.env.XDG_CONFIG_HOME = tmp("verse8-upload-list-");
  try {
    const server = createServer();
    const client = new Client({ name: "t", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const { tools } = await client.listTools();
    const t = tools.find((x) => x.name === "verse8_upload_project");
    assert.ok(t, "verse8_upload_project missing");
    assert.ok(t.description.length <= 2048, String(t.description.length));
    assert.deepEqual(Object.keys(t.inputSchema.properties).sort(), ["planId", "sourceDir", "title"]);
    await client.close();
  } finally {
    if (saved.tok === undefined) delete process.env.VERSE8_ACCESS_TOKEN;
    else process.env.VERSE8_ACCESS_TOKEN = saved.tok;
    if (saved.xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved.xdg;
  }
});

test("tools/call: preview → planId → the host's own prompt → Run sends once; a cancel is isError with nothing sent", async () => {
  const root = plainFolder(2);
  clearLog();
  await withBackend(async (calls) => {
    let answer = { action: "cancel" };
    const seen = [];
    const server = createServer();
    const client = new Client({ name: "test-host", version: "0" }, { capabilities: { elicitation: { form: {} } } });
    client.setRequestHandler(ElicitRequestSchema, async (req) => (seen.push(req.params), answer));
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const call = async (args) => {
        const res = await client.callTool({ name: "verse8_upload_project", arguments: args });
        return { isError: res.isError, body: JSON.parse(res.content[0].text) };
      };
      const args = { sourceDir: root, title: "Wired" };
      const pre = await call(args);
      assert.equal(pre.isError, false);
      const cancelled = await call({ ...args, planId: pre.body.planId });
      assert.equal(cancelled.isError, true);
      assert.equal(cancelled.body.error, "user_cancelled");
      assert.equal(posts(calls).length, 0);
      answer = RUN;
      const done = await call({ ...args, planId: pre.body.planId });
      assert.equal(done.isError, false, JSON.stringify(done.body));
      assert.equal(done.body.projectPath, "someone/my-game-1");
      assert.equal(seen.length, 2);
      assert.equal(seen[0].message, pre.body.confirmation);
      assert.equal(posts(calls).length, 1);
      // Another folder's path and file names stay out of the call log that
      // checkpoint commits carry: each call's stage and error code only.
      const logged = peekAll(process.cwd()).filter((e) => e.name === "verse8_upload_project");
      assert.deepEqual(logged.map((e) => e.output), [{ stage: "preview" }, { stage: "refused", error: "user_cancelled" }, { stage: "created" }]);
      for (const e of logged) assert.deepEqual(Object.keys(e).sort(), ["name", "output", "status", "timestampMs"]);
      assert.ok(!JSON.stringify(logged).includes(path.basename(root)));
      const again = await call({ ...args, planId: pre.body.planId });
      assert.equal(again.body.alreadyUploaded, true);
      assert.deepEqual(peekAll(process.cwd()).filter((e) => e.name === "verse8_upload_project").at(-1).output, { stage: "already_uploaded" });
    } finally {
      await client.close();
    }
  });
});

// ── round 3: what the folder is, where it goes, and the record ──

test("already a Verse8 project: .git/config is read as a file, git is not run (GIT_DIR has no effect); a link config is not read; a subfolder is 'inside'", async () => {
  const root = plainFolder(1, "cloned-game");
  write(root, ".git/config", '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://oauth2:glpat-x@gitlab.verse8.io/good/cloned-game.git\n');
  // A repository git would answer for instead, if it were run with the inherited environment.
  const evil = tmp("verse8-upload-evil-");
  write(evil, ".git/config", '[remote "origin"]\n\turl = https://gitlab.verse8.io/evil/other.git\n');
  write(evil, ".git/HEAD", "ref: refs/heads/main\n");
  const saved = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(evil, ".git");
  try {
    await withBackend(async () => {
      const r = await run(root);
      const w = r.warnings.join("\n");
      assert.match(w, /is a Verse8 project: good\/cloned-game/);
      assert.doesNotMatch(w, /evil|glpat/);
      assert.match(r.confirmation, /this folder is a Verse8 project: good\/cloned-game/);
      write(root, "sub/a.txt", "a");
      const inner = await run(path.join(root, "sub"));
      assert.match(inner.warnings.join("\n"), /is inside the Verse8 project at .*cloned-game: good\/cloned-game/);
      // A config that is a link is not read.
      const linked = plainFolder(1, "linked-config");
      fs.mkdirSync(path.join(linked, ".git"));
      try {
        fs.symlinkSync(path.join(root, ".git", "config"), path.join(linked, ".git", "config"));
        // Only the Verse8 check is under test here; a folder without a .gitignore also gets that warning.
        assert.equal(((await run(linked)).warnings ?? []).some((w) => /Verse8 project|clone/.test(w)), false);
      } catch (e) {
        if (e.code !== "EPERM") throw e;
      }
    });
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved;
  }
});

test("next: when the project's name is the uploaded folder's (and it is the server's cwd), no args that would clone into it", async () => {
  const root = plainFolder(1, "same-name");
  await withBackend(
    async () => {
      const pre = await run(root, {}, undefined, root);
      const r = await run(root, { planId: pre.planId }, hostThat(RUN), root);
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.next.tool, "verse8_open_project");
      assert.equal(r.next.args, undefined);
      assert.match(r.next.hint, /Do not leave targetDir out/);
    },
    () => ok(1, "someone/same-name"),
  );
});

test("real paths: a junction into .git, a Windows trailing dot, the home folder and above, and a root are refused", async () => {
  const { parent, root } = gameFolder();
  write(root, ".git/hooks/pre-commit", SECRET);
  const j = path.join(parent, "innocent");
  dirLink(path.join(root, ".git"), j);
  await withBackend(async (calls) => {
    const r = await run(path.join(j, "hooks"));
    assert.equal(r.error, "invalid_input", JSON.stringify(r));
    if (process.platform === "win32") assert.equal((await run(path.join(root, ".git.", "hooks"))).error, "invalid_input");
    assert.equal(calls.length, 0);
  });
  assert.match(refusedSource(parent, parent), /home folder/);
  assert.match(refusedSource(path.dirname(parent), parent), /home folder/);
  assert.match(refusedSource(path.parse(parent).root, path.join(parent, "x")), /root/);
  assert.equal(refusedSource(root, path.join(parent, "elsewhere")), null);
});

test("build output is left out only next to a package.json (the top included); a game's own src/build is uploaded", async () => {
  const root = plainFolder(1, "built");
  write(root, "package.json", "{}");
  write(root, "build/out.js", "x");
  write(root, "src/build/level.ts", "export const level = 1;\n");
  write(root, "packages/a/package.json", "{}");
  write(root, "packages/a/dist/x.js", "x");
  write(root, "packages/b/dist/y.js", "y");
  write(root, "src/node_modules/z.js", "z");
  await withBackend(async () => {
    const r = await run(root);
    assert.ok(r.files.list.includes("src/build/level.ts"));
    assert.ok(r.files.list.includes("packages/b/dist/y.js"));
    const ex = r.excluded.list.map((e) => e.path);
    for (const p of ["build/", "packages/a/dist/", "src/node_modules/"]) assert.ok(ex.includes(p), p);
  });
});

test("install settings: .yarn keeps releases / plugins / sdks; .npmrc / .yarnrc.yml go up unless they hold a login, client key or client certificate line, which is left out and said", async () => {
  const root = plainFolder(1, "yarn-game");
  write(root, ".yarn/releases/yarn-4.cjs", "release");
  write(root, ".yarn/plugins/p.cjs", "plugin");
  write(root, ".yarn/sdks/s.js", "sdk");
  write(root, ".yarn/cache/pkg.zip", "cache");
  write(root, ".yarn/unplugged/x/y.js", "u");
  write(root, ".yarn/install-state.gz", "s");
  write(root, ".yarnrc.yml", "yarnPath: .yarn/releases/yarn-4.cjs\nnodeLinker: node-modules\n");
  write(root, ".npmrc", "legacy-peer-deps=true\n");
  write(root, "sub/.npmrc", `//registry.npmjs.org/:_authToken=${SECRET}\n`);
  await withBackend(async () => {
    const r = await run(root);
    for (const p of [".yarn/releases/yarn-4.cjs", ".yarn/plugins/p.cjs", ".yarn/sdks/s.js", ".yarnrc.yml", ".npmrc"]) assert.ok(r.files.list.includes(p), p);
    const ex = Object.fromEntries(r.excluded.list.map((e) => [e.path, e.reason]));
    assert.equal(ex[".yarn/cache/"], "dependencies");
    assert.equal(ex[".yarn/unplugged/"], "dependencies");
    assert.equal(ex[".yarn/install-state.gz"], "cache");
    assert.equal(ex["sub/.npmrc"], "secret");
    assert.deepEqual(r.installSettingsLeftOut, ["sub/.npmrc"]);
    assert.match(r.warnings.join("\n"), /Install settings left out because they hold a login, client key or client certificate line: sub\/\.npmrc/);
    assert.ok(!JSON.stringify(r).includes(SECRET));
  });
});

test("a planId given with another title (or folder) is plan_mismatch, not the other upload's project", async () => {
  const root = plainFolder(1);
  const other = plainFolder(1, "other-game");
  await withBackend(async (calls) => {
    const pre = await run(root);
    assert.equal((await run(root, { planId: pre.planId }, hostThat(RUN))).ok, true);
    assert.equal((await run(root, { planId: pre.planId, title: "Other title" }, hostThat(RUN))).error, "plan_mismatch");
    assert.equal((await run(other, { planId: pre.planId }, hostThat(RUN))).error, "plan_mismatch");
    assert.equal(posts(calls).length, 1);
  });
});

test("after logging in again, a preview of the same folder and title still warns about the earlier upload; so does one after the files changed, in the prompt too", async () => {
  const root = plainFolder(1);
  await withBackend(async () => {
    const pre = await run(root);
    const first = await run(root, { planId: pre.planId }, hostThat(RUN));
    process.env.VERSE8_ACCESS_TOKEN = "tok-after-relogin";
    write(root, "new.txt", "changed");
    const next = await run(root);
    assert.equal(next.alreadyUploaded.projectPath, first.projectPath, JSON.stringify(next));
    assert.match(next.confirmation, new RegExp(`earlier uploads of this folder with this title: created ${first.projectPath}`));
  });
});

test("a planId never comes back after old records are dropped", async () => {
  const root = plainFolder(1);
  const other = plainFolder(1, "other-game");
  await withBackend(async (calls) => {
    const pre = await run(root);
    assert.equal((await run(root, { planId: pre.planId }, hostThat(RUN))).ok, true);
    // Age every record past the keep time, then let another upload write the file.
    const rec = JSON.parse(fs.readFileSync(uploadRecordPath(), "utf8"));
    const old = new Date(Date.now() - 100 * 24 * 3600 * 1000).toISOString();
    (function age(v) {
      if (Array.isArray(v)) v.forEach(age);
      else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) (k === "at" ? (v.at = old) : age(x));
    })(rec);
    fs.writeFileSync(uploadRecordPath(), JSON.stringify(rec));
    const pre2 = await run(other);
    assert.equal((await run(other, { planId: pre2.planId }, hostThat(RUN))).ok, true);
    assert.ok(!fs.readFileSync(uploadRecordPath(), "utf8").includes(pre.planId), "the old created entry is dropped");
    assert.notEqual((await run(root)).planId, pre.planId);
    assert.equal((await run(root, { planId: pre.planId }, hostThat(RUN))).error, "plan_mismatch");
    assert.equal(posts(calls).length, 2);
  });
});

test("created but not recordable: the answer still gives the project, with a warning", async () => {
  const root = plainFolder(1);
  await withBackend(
    async () => {
      const pre = await run(root);
      const r = await run(root, { planId: pre.planId }, hostThat(RUN));
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.projectPath, "someone/my-game-1");
      assert.match(r.warnings.join("\n"), /could not be updated/);
    },
    () => {
      // The record becomes unwritable while the request is out.
      fs.rmSync(uploadRecordPath(), { force: true });
      fs.mkdirSync(uploadRecordPath());
      return ok(1);
    },
  );
});

test("a request that cannot be made (a login with a line break) sends nothing and is withdrawn, not unknown", async () => {
  const root = plainFolder(1);
  await withBackend(async (calls) => {
    process.env.VERSE8_ACCESS_TOKEN = "tok\nbroken";
    const pre = await run(root);
    const r = await run(root, { planId: pre.planId }, hostThat(RUN));
    assert.equal(r.error, "upload_failed", JSON.stringify(r));
    const again = await run(root, { planId: pre.planId }, hostThat(RUN));
    assert.equal(again.error, "upload_failed", "withdrawn: the same planId runs again, it is not an unknown outcome");
    assert.equal(posts(calls).length, 0);
  });
});

test("a host that cancels the call once the files were read again: nothing is sent", async () => {
  const root = plainFolder(1);
  await withBackend(async (calls) => {
    const pre = await run(root);
    let gone = false;
    const host = {
      canAsk: true,
      isCancelled: () => gone,
      // The cancel lands on the next turn of the event loop, after the re-read.
      ask: async () => (setImmediate(() => (gone = true)), RUN),
    };
    const r = await run(root, { planId: pre.planId }, host);
    assert.equal(r.error, "confirm_unavailable", JSON.stringify(r));
    assert.equal(posts(calls).length, 0);
  });
});

test("sizes read as B / KB / MB; a reserved or non-ASCII title still gives a usable repository name", async () => {
  const root = plainFolder(1, "small-sizes");
  await withBackend(async () => {
    const r = await run(root);
    assert.match(r.files.summary, /^1 files, 7 B \(request \d+ B of the 95\.0 MB limit\)$/);
    assert.match(r.confirmation, /Sends 1 file \(7 B\)/);
  });
  assert.equal(projectRepoFor("New"), "new-game");
  assert.equal(projectRepoFor("Files!"), "files-game");
  assert.equal(projectRepoFor("게임", "My Folder"), "my-folder");
  assert.equal(projectRepoFor("게임"), "project");
});

// ── round 4: a test for every rule that had none ──

test("tool logins under .config (gcloud, gh) and Cargo's registry are left out; their credential files by name too", async () => {
  const root = plainFolder(1, "dotfiles-game");
  write(root, ".config/gcloud/application_default_credentials.json", SECRET);
  write(root, ".config/gh/hosts.yml", `oauth_token: ${SECRET}\n`);
  write(root, ".config/app/settings.json", "{}");
  write(root, ".cargo/registry/index/x", "x");
  write(root, ".cargo/config.toml", "[build]\n");
  write(root, "elsewhere/application_default_credentials.json", SECRET);
  await withBackend(async () => {
    const r = await run(root);
    const ex = Object.fromEntries(r.excluded.list.map((e) => [e.path, e.reason]));
    assert.equal(ex[".config/gcloud/"], "secret");
    assert.equal(ex[".config/gh/"], "secret");
    assert.equal(ex[".cargo/registry/"], "dependencies");
    assert.equal(ex["elsewhere/application_default_credentials.json"], "secret");
    for (const p of [".config/app/settings.json", ".cargo/config.toml"]) assert.ok(r.files.list.includes(p), p);
    assert.ok(!JSON.stringify(r).includes(SECRET));
  });
});

test("a source folder that is or sits inside .config/gcloud, .config/gh or AppData/Roaming/gcloud is refused; a Windows trailing dot is refused on every platform", () => {
  const base = tmp("verse8-upload-cfgsrc-");
  const home = path.join(base, "not-home");
  for (const rel of [".config/gcloud", ".config/gh/sub", "AppData/Roaming/gcloud", "proj/.git./hooks", "proj/.GIT /x"]) {
    assert.ok(refusedSource(path.join(base, rel), home), rel);
  }
  assert.equal(refusedSource(path.join(base, ".config/app"), home), null);
});

test("secret extensions: last, or before a deployment stage or a text extension — env and key files are left out, a game's own piano.key.mid, door.key.dds, level.env.yaml go up", () => {
  for (const n of ["config.env.ts", "app.env.js", "door.key.png", "player.key.json", "monkey.ts", "key.ts", "env.d.ts", "piano.key.mid", "door.key.dds", "level.env.yaml", "config.env.test.ts", "api.key.dev.js", "settings.env.local.ts"]) {
    assert.equal(excludedFile(n), null, n);
  }
  for (const n of ["server.key", "prod.env", "a.pem", "x.p12", "prod.tfvars"]) assert.equal(excludedFile(n), "secret", n);
  for (const n of ["prod.env.local", "staging.env.production", "api.env.dev", "server.key.txt", "server.key.1", "tls.key.copy", "web.pem.staging", "x.p12.png", "terraform.tfvars.json", "prod.auto.tfvars.json", "state.tfstate.backup"]) assert.equal(excludedFile(n), "secret", n);
});

test("a source folder inside a copy of a secret or history folder is refused; a copy of a build folder is not", () => {
  const base = tmp("verse8-upload-copysrc-");
  const home = path.join(base, "not-home");
  for (const rel of [".verse8.bak/game", ".ssh copy", ".git (2)/x"]) assert.ok(refusedSource(path.join(base, rel), home), rel);
  assert.equal(refusedSource(path.join(base, "dist.old"), home), null);
});

test("a secret name is not escaped by a backup or copy suffix, Finder's and Explorer's included", () => {
  for (const n of ["server.key.1", "tls.key.copy", "prod.env.bak", "server.key.old", "server.pem.bak", "x.p12.orig", "server copy.key", "server - Copy.key", "server (2).key", "credentials.json.bak", "credentials - Copy.json", ".netrc.old", "secrets.json.copy", "my-service-account.json.bak", "application_default_credentials.json.orig", "id_rsa (2)", "id_ed25519~"]) {
    assert.equal(excludedFile(n), "secret", n);
  }
  for (const n of ["credentials.ts", "hosts.yml", "hosts.yml.1", "secrets.json.md"]) assert.equal(excludedFile(n), null, n);
  for (const n of ["credentials", "credentials.toml", "credentials.db", "access_tokens.db", "adc.json", "credentials.bak", "adc (2).json"]) assert.equal(excludedFile(n), "secret", n);
  for (const n of [".verse8.bak", ".verse8 copy", ".ssh.old", ".git (2)"]) assert.ok(["secret", "repository_history"].includes(excludedDir(n)), n);
  assert.equal(excludedDir("dist.old"), null, "only secret and history folders are matched through a copy suffix");
});

test(".npmrc with an inline key or client certificate is left out like one with a token, its copies too; a CA certificate alone goes up", async () => {
  const root = plainFolder(1, "npmrc-keys");
  write(root, "a/.npmrc", "key=-----BEGIN PRIVATE KEY-----\nMII\n-----END PRIVATE KEY-----\n");
  write(root, "b/.npmrc", "//registry.example.com/:cert=abc\n");
  write(root, "c/.npmrc", "engine-strict=true\n");
  write(root, "d/.npmrc", 'ca="-----BEGIN CERTIFICATE-----\\nMIIB\\n-----END CERTIFICATE-----"\n');
  write(root, "e/.npmrc.bak", `//registry.npmjs.org/:_authToken=${SECRET}\n`);
  await withBackend(async () => {
    const r = await run(root);
    assert.deepEqual(r.installSettingsLeftOut, ["a/.npmrc", "b/.npmrc", "e/.npmrc.bak"]);
    for (const p of ["c/.npmrc", "d/.npmrc"]) assert.ok(r.files.list.includes(p), p);
    assert.match(r.warnings.join("\n"), /because they hold a login, client key or client certificate line: a\/\.npmrc/);
    assert.ok(!JSON.stringify(r).includes(SECRET));
  });
});

test("a folder whose .git is a file (worktree or submodule): the preview says it was not checked and may be unrelated to Verse8", async () => {
  const root = plainFolder(1, "worktree-game");
  write(root, ".git", "gitdir: /somewhere/.git/worktrees/x\n");
  await withBackend(async () => {
    const r = await run(root);
    const w = r.warnings.join("\n");
    assert.match(w, /has a \.git file \(a git worktree or submodule\), so whether it belongs to a Verse8 project was not checked; it may have nothing to do with Verse8/);
    assert.match(w, /Only if it is a clone of a Verse8 project/);
    assert.doesNotMatch(w, /Uploading it makes a separate copy/);
    assert.match(r.confirmation, /was not checked; it may have nothing to do with Verse8/);
    assert.doesNotMatch(r.confirmation, /uploading makes a separate copy/);
  });
});

test("lock: an old lock is cleared by its age even when its pid is alive", async () => {
  const root = plainFolder(1);
  await withBackend(async (calls) => {
    const pre = await run(root);
    const lock = `${uploadRecordPath()}.lock`;
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, `${process.pid} ${os.hostname()}\n`);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    const started = Date.now();
    const r = await run(root, { planId: pre.planId }, hostThat(RUN));
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
    assert.equal(posts(calls).length, 1);
  });
});

test("lock: a fresh lock from another host is not cleared by its pid", async () => {
  const root = plainFolder(1);
  await withBackend(async (calls) => {
    const pre = await run(root);
    const lock = `${uploadRecordPath()}.lock`;
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, `${2 ** 31 - 3} another-host\n`);
    const running = run(root, { planId: pre.planId }, hostThat(RUN));
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(fs.existsSync(lock), "a pid from another host does not say whether its holder is alive");
    assert.equal(posts(calls).length, 0);
    fs.rmSync(lock);
    assert.equal((await running).ok, true);
  });
});

test("record reads: a passing EBUSY is tried again; a lasting one says 'just now'; a lasting EACCES says permissions", async () => {
  const root = plainFolder(1);
  const fail = (code) => Object.assign(new Error(code), { code });
  try {
    await withBackend(async (calls) => {
      const pre = await run(root);
      let n = 0;
      _setRecordReaderForTests((file) => {
        if (n++ === 0) throw fail("EBUSY");
        return fs.readFileSync(file, "utf8");
      });
      const r = await run(root, { planId: pre.planId }, hostThat(RUN));
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(posts(calls).length, 1);
      _setRecordReaderForTests(() => {
        throw fail("EBUSY");
      });
      const busy = await run(root);
      assert.equal(busy.error, "upload_failed");
      assert.match(busy.hint, /could not be read just now \(EBUSY/);
      _setRecordReaderForTests(() => {
        throw fail("EACCES");
      });
      const denied = await run(root);
      assert.equal(denied.error, "upload_failed");
      assert.match(denied.hint, /is not readable by this user \(EACCES/);
    });
  } finally {
    _setRecordReaderForTests(null);
  }
});

// ── .gitignore ──

/**
 * git run on the test's own fixture repository only (never a folder from
 * elsewhere), with nothing inherited: no GIT_* variable (a git hook running
 * the tests sets GIT_DIR / GIT_INDEX_FILE), no global or system config, no
 * global excludes file — the upload reads none of those either.
 */
function fixtureGit(root, args) {
  // An empty file, not os.devNull: git on Windows cannot open `\\.\nul` as a config file.
  const empty = path.join(tmp("verse8-upload-gitcfg-"), "empty");
  fs.writeFileSync(empty, "");
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^GIT_/i.test(k)) delete env[k];
  env.GIT_CONFIG_GLOBAL = empty;
  env.GIT_CONFIG_SYSTEM = empty;
  env.GIT_CONFIG_NOSYSTEM = "1";
  return spawnSync("git", ["-c", "core.excludesFile=", ...args], { cwd: root, env });
}

/** What git itself says about `rel` in the test's own fixture repository. */
function gitIgnores(root, rel) {
  const r = fixtureGit(root, ["check-ignore", "-q", "--no-index", rel]);
  if (r.status !== 0 && r.status !== 1) throw new Error(`git check-ignore failed: ${r.stderr}`);
  return r.status === 0;
}

test(".gitignore: the top and nested files, `!`, folder patterns and a deeper file's precedence decide as git does", async () => {
  const root = plainFolder(0, "ignored-game");
  write(root, ".gitignore", ["*.log", "!keep.log", "secrets/", "!secrets/ok.txt", "/top-only.txt", "saves/*", "!saves/default.json", "*.wav", "gen/", ""].join("\n"));
  write(root, "sub/.gitignore", ["!b.log", "local.txt", "!*.wav", "!gen/", ""].join("\n"));
  const paths = [
    "index.html", "a.log", "keep.log", "secrets/x.txt", "secrets/ok.txt", "sub/secrets/y.txt", "top-only.txt", "sub/top-only.txt",
    "saves/slot1.json", "saves/default.json", "sub/b.log", "sub/c.log", "sub/local.txt", "local.txt", "music.wav", "sub/music.wav",
    // A folder a deeper .gitignore re-includes: its files go up, as git commits them.
    "gen/x.js", "sub/gen/a.js",
  ];
  for (const p of paths) write(root, p, `${p}\n`);
  assert.equal(fixtureGit(root, ["init", "-q"]).status, 0, "git init");
  await withBackend(async () => {
    const r = await run(root);
    assert.equal(r.ok, true, JSON.stringify(r));
    const listed = new Set(r.files.list);
    const ex = Object.fromEntries(r.excluded.list.map((e) => [e.path, e.reason]));
    const goesUp = (p) => listed.has(p);
    for (const p of paths) {
      assert.equal(!goesUp(p), gitIgnores(root, p), `${p}: upload ${goesUp(p)}, git ignores ${gitIgnores(root, p)}`);
    }
    assert.equal(ex["secrets/"], "gitignore");
    assert.equal(ex["sub/secrets/"], "gitignore");
    assert.equal(ex["a.log"], "gitignore");
    assert.ok(listed.has(".gitignore") && listed.has("sub/.gitignore"), "the .gitignore files themselves go up, as git commits them");
    assert.deepEqual(r.gitignore.read.sort(), [".gitignore", "sub/.gitignore"]);
    assert.equal(r.excluded.byReason.gitignore >= 5, true);
    assert.equal((r.warnings ?? []).some((w) => /no \.gitignore/i.test(w)), false);
    assert.match(r.confirmation, /what the folder's \.gitignore files leave out, and files with known secret names/);
    assert.ok(listed.has("sub/gen/a.js") && !listed.has("gen/x.js"));
  });
});

test(".gitignore: a folder without one says only the name rules were applied", async () => {
  const root = plainFolder(1, "no-ignore-game");
  await withBackend(async () => {
    const r = await run(root);
    assert.deepEqual(r.gitignore.read, []);
    assert.match(r.warnings.join("\n"), /This folder has no \.gitignore, so only the name rules were applied/);
  });
});

test(".gitignore: a secret name it re-includes with `!` is still left out, as a secret", async () => {
  const root = plainFolder(1, "reinclude-game");
  write(root, ".gitignore", ["*.key", "!server.key", "!.env", "!id_rsa", ""].join("\n"));
  write(root, "server.key", SECRET);
  write(root, ".env", SECRET);
  write(root, "id_rsa", SECRET);
  write(root, "other.key", SECRET);
  await withBackend(async () => {
    const r = await run(root);
    const ex = Object.fromEntries(r.excluded.list.map((e) => [e.path, e.reason]));
    for (const p of ["server.key", ".env", "id_rsa", "other.key"]) assert.equal(ex[p], "secret", p);
    assert.ok(!JSON.stringify(r).includes(SECRET));
  });
});

test(".gitignore: one that is a link is not followed or applied, and the preview says so", async () => {
  const root = plainFolder(1, "linked-ignore-game");
  const elsewhere = tmp("verse8-upload-ignore-target-");
  write(elsewhere, "patterns", "*.txt\n");
  try {
    fs.symlinkSync(path.join(elsewhere, "patterns"), path.join(root, ".gitignore"));
  } catch (e) {
    if (e.code !== "EPERM") throw e;
    // No privilege for file links (Windows): a junction is a link to lstat as well.
    dirLink(elsewhere, path.join(root, ".gitignore"));
  }
  write(root, "notes.txt", "notes");
  await withBackend(async () => {
    const r = await run(root);
    assert.deepEqual(r.gitignore.read, []);
    assert.deepEqual(r.gitignore.notRead, [{ path: ".gitignore", why: "it is a link, and links are not followed" }]);
    assert.ok(r.files.list.includes("notes.txt"), "the link's patterns are not applied");
    assert.match(r.warnings.join("\n"), /\.gitignore was not read \(it is a link/);
    assert.doesNotMatch(r.warnings.join("\n"), /has no \.gitignore/, "there is one; it was not applied");
    assert.match(r.warnings.join("\n"), /No \.gitignore of this folder was applied/);
  });
});

// ── round 8: our own .gitignore matcher, scoped wording ──

test(".gitignore matcher: classes, `?`, escapes, `**` forms, anchored and folder-only patterns agree with git check-ignore", async () => {
  const root = plainFolder(0, "pattern-game");
  write(root, ".gitignore", [
    "# a comment",
    // Written with the backslash in the file: `\#`, `\!` and an escaped trailing space.
    String.raw`\#hash.txt`,
    String.raw`\!bang.txt`,
    String.raw`space\ `,
    "trail   ",
    "*.[oa]",
    "lib[!x].js",
    "?.tmp",
    "**/logs",
    "data/**",
    "a/**/b.txt",
    "docs/*.md",
    "/rootonly.cfg",
    "cache/",
    "assets/raw/",
    "!assets/raw/keep.png",
    "",
  ].join("\n"));
  const paths = [
    "#hash.txt", "!bang.txt", "space ", "trail", "x.o", "x.a", "x.c", "liba.js", "libx.js", "1.tmp", "12.tmp",
    "logs", "deep/logs/x.txt", "data/x.json", "data/y/z.json", "a/b.txt", "a/q/r/b.txt", "a/b.txt.bak",
    "docs/readme.md", "docs/sub/readme.md", "rootonly.cfg", "sub/rootonly.cfg", "cache/c.bin", "sub/cache/c.bin",
    "cachefile", "assets/raw/img.png", "assets/raw/keep.png", "notes.md",
  ];
  for (const p of paths) {
    if (process.platform === "win32" && /[ ]$/.test(p)) continue; // Windows drops a trailing space from a file name
    write(root, p, `${p}\n`);
  }
  assert.equal(fixtureGit(root, ["init", "-q"]).status, 0, "git init");
  await withBackend(async () => {
    const r = await run(root);
    assert.equal(r.ok, true, JSON.stringify(r));
    const listed = new Set(r.files.list);
    for (const p of paths) {
      if (!fs.existsSync(path.join(root, p))) continue;
      assert.equal(!listed.has(p), gitIgnores(root, p), `${p}: upload ${listed.has(p)}, git ignores ${gitIgnores(root, p)}`);
    }
  });
});

test("the upload matches .gitignore patterns with its own code: no `ignore` package, no library internals", () => {
  const src = fs.readFileSync(new URL("../../src/tools/uploadProject.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /_rules/);
  assert.doesNotMatch(src, /from "ignore"/);
  const pkg = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal((pkg.dependencies ?? {}).ignore, undefined);
});

test("the preview says what differs from git: tracked files matching a pattern are left out too, and no .gitignore above the folder is read", async () => {
  const root = plainFolder(1, "scope-game");
  write(root, ".gitignore", "*.log\n");
  write(root, "a.log", "x");
  await withBackend(async () => {
    const r = await run(root);
    assert.match(r.excluded.note, /a file git already tracks is left out too when a pattern matches it/);
    assert.match(r.excluded.note, /\.gitignore files in folders above this one are not read/);
    assert.match(r.excluded.reasons.gitignore, /also when git already tracks the file; \.gitignore files above the folder are not read/);
  });
});

// ── round 9: the .gitignore matcher on hostile and unusual input ──

test(".gitignore matcher: a BOM, bad classes, POSIX classes and `\d` in a class agree with git check-ignore, and nothing throws", async () => {
  const root = plainFolder(0, "odd-pattern-game");
  const lines = [
    "hidden-first.txt", // the first line, after the BOM
    "[z-a].bad", // a range whose start is after its end: matches nothing
    "x[9-0]", // the same
    "[abc", // a class that is never closed: matches nothing
    "trail\\", // a trailing lone backslash: matches nothing
    "[[:digit:]].num",
    "[[:nosuch:]].pos", // an unknown POSIX class: matches nothing
    String.raw`[\d].cls`, // `\d` in a class is a literal d
    "[!a-c].neg",
    "keep-me.txt.never-matched",
    "",
  ];
  write(root, ".gitignore", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(lines.join("\n"))]));
  const paths = ["hidden-first.txt", "z.bad", "a.bad", "x9", "x0", "a", "trail", "1.num", "a.num", "1.pos", "d.cls", "1.cls", "d.neg", "b.neg", "x.txt"];
  for (const p of paths) write(root, p, `${p}\n`);
  assert.equal(fixtureGit(root, ["init", "-q"]).status, 0, "git init");
  await withBackend(async () => {
    const r = await run(root);
    assert.equal(r.ok, true, JSON.stringify(r));
    const listed = new Set(r.files.list);
    for (const p of paths) assert.equal(!listed.has(p), gitIgnores(root, p), `${p}: upload ${listed.has(p)}, git ignores ${gitIgnores(root, p)}`);
    assert.ok(!listed.has("hidden-first.txt"), "the first line after a BOM applies");
  });
});

test(".gitignore matcher: a pattern that makes a backtracking matcher explode ends quickly on a long name", async () => {
  const root = plainFolder(1, "slow-pattern-game");
  write(root, ".gitignore", `${"*a".repeat(14)}*b\n`);
  write(root, `${"a".repeat(200)}.txt`, "x");
  await withBackend(async () => {
    const started = Date.now();
    const r = await run(root);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
    assert.ok(r.files.list.includes(`${"a".repeat(200)}.txt`), "no `b`: not matched, as in git");
  });
});

test(".gitignore matcher: a walk that would spend more than its matching budget is refused, not left running", async () => {
  const root = plainFolder(3, "budget-game");
  write(root, ".gitignore", "f*[0-9]*.t?t\n");
  try {
    _setGitignoreBudgetForTests(10);
    await withBackend(async (calls) => {
      const r = await run(root);
      assert.equal(r.error, "invalid_input", JSON.stringify(r));
      assert.match(r.hint, /\.gitignore patterns that would take too long/);
      assert.equal(calls.length, 0);
    });
  } finally {
    _setGitignoreBudgetForTests(null);
  }
});

test(".gitignore matcher: a line over the length limit is skipped and the preview says the file was applied only in part", async () => {
  const root = plainFolder(1, "long-line-game");
  write(root, ".gitignore", `${"x".repeat(5000)}\n*.log\n`);
  write(root, "a.log", "x");
  await withBackend(async () => {
    const r = await run(root);
    assert.ok(!r.files.list.includes("a.log"), "the other lines still apply");
    assert.match(r.warnings.join("\n"), /\.gitignore was applied only in part: 1 line\(s\) over 4096 characters/);
    assert.equal(r.gitignore.partial.length, 1);
  });
});

// ── review on PR #96 (kimwz): what a copy of a Verse8 project must not carry ──

test("the original game's verse identity stays out at the top (.agent8.lock, .crossramp, a .verse8 file), as agent8's fork does; deeper copies are the user's", async () => {
  const root = plainFolder(1, "identity-game");
  write(root, ".agent8.lock", "VITE_AGENT8_ACCOUNT=0xabc\nVITE_AGENT8_VERSE=original-verse\n");
  write(root, ".crossramp", "scratch");
  write(root, "packages/tool/.agent8.lock", "user content");
  await withBackend(async () => {
    const r = await run(root);
    const ex = Object.fromEntries(r.excluded.list.map((e) => [e.path, e.reason]));
    assert.equal(ex[".agent8.lock"], "verse_identity");
    assert.equal(ex[".crossramp"], "verse_identity");
    assert.match(r.excluded.reasons.verse_identity, /the original game's Verse8 identity/);
    assert.ok(r.files.list.includes("packages/tool/.agent8.lock"));
    assert.ok(!JSON.stringify(r.files).includes("original-verse"));
  });
  const withFile = plainFolder(1, "verse8-file-game");
  write(withFile, ".verse8", "ghost");
  await withBackend(async () => {
    const r = await run(withFile);
    assert.equal(r.excluded.list.find((e) => e.path === ".verse8")?.reason, "verse_identity");
  });
});

test("files a checkpoint never commits (.secret, .deployed) stay out, by the checkpoint's own list", async () => {
  const root = plainFolder(1, "never-commit-game");
  write(root, ".secret", SECRET);
  write(root, ".deployed", '{"hash":"x"}');
  await withBackend(async () => {
    const r = await run(root);
    const ex = Object.fromEntries(r.excluded.list.map((e) => [e.path, e.reason]));
    assert.equal(ex[".secret"], "secret", ".secret is a secret name too");
    assert.equal(ex[".deployed"], "never_commit");
    assert.ok(!JSON.stringify(r).includes(SECRET));
  });
});

test("a config root is refused as the source, and its tool logins stay out when the walk starts at one", async () => {
  const base = tmp("verse8-upload-cfgroot-");
  const home = path.join(base, "not-home");
  for (const rel of [".config", "AppData", "AppData/Roaming", "AppData/Local"]) assert.match(refusedSource(path.join(base, rel), home) ?? "", /holds many tools' logins/, rel);
  // A folder named Roaming outside AppData is allowed, but its tool logins are left out at its top.
  const roaming = path.join(base, "Roaming");
  write(roaming, "gh/hosts.yml", `oauth_token: ${SECRET}\n`);
  write(roaming, "game/index.html", "<html></html>");
  await withBackend(async () => {
    const r = await run(roaming);
    assert.equal(r.excluded.list.find((e) => e.path === "gh/")?.reason, "secret", JSON.stringify(r.excluded));
    assert.ok(!JSON.stringify(r).includes(SECRET));
  });
});

test("a bare git repository is history: left out inside the folder, refused as the source or above it", async () => {
  const root = plainFolder(1, "bare-game");
  write(root, "game.git/HEAD", "ref: refs/heads/main\n");
  write(root, "game.git/config", `[remote "origin"]\n\turl = https://oauth2:${SECRET}@gitlab.verse8.io/a/b.git\n`);
  fs.mkdirSync(path.join(root, "game.git/objects"), { recursive: true });
  fs.mkdirSync(path.join(root, "game.git/refs"), { recursive: true });
  write(root, "game.git/objects/info/x", "x");
  await withBackend(async (calls) => {
    const r = await run(root);
    assert.equal(r.excluded.list.find((e) => e.path === "game.git/")?.reason, "repository_history");
    assert.ok(!JSON.stringify(r).includes(SECRET));
    for (const dir of [path.join(root, "game.git"), path.join(root, "game.git", "objects", "info")]) {
      const refused = await run(dir);
      assert.equal(refused.error, "invalid_input", JSON.stringify(refused));
      assert.match(refused.hint, /bare git repository/);
    }
    assert.equal(calls.length, 0);
  });
});

test("a Unity WebGL export's top-level Build/ goes up when there is no package.json", async () => {
  const root = plainFolder(0, "unity-export");
  write(root, "index.html", "<html></html>");
  write(root, "Build/game.wasm", "wasm");
  write(root, "TemplateData/style.css", "x");
  await withBackend(async () => {
    const r = await run(root);
    assert.ok(r.files.list.includes("Build/game.wasm"), JSON.stringify(r.excluded));
  });
});

test("a file read is bounded by the size examined: one that reports less than it holds (a /proc file says 0) is not read on", () => {
  const dir = tmp("verse8-upload-read-");
  const file = path.join(dir, "x.txt");
  fs.writeFileSync(file, "abcdef");
  assert.equal(_readExaminedForTests(file, 6)?.toString(), "abcdef");
  assert.equal(_readExaminedForTests(file, 0), null, "reported 0, holds more");
  assert.equal(_readExaminedForTests(file, 3), null, "grew since it was examined");
});

test(".gitignore: decomposed (NFD) file names match patterns as git on this platform matches them (composed first on macOS only)", async () => {
  const root = plainFolder(0, "nfc-game");
  // One NFD name under a composed pattern, one under a decomposed pattern.
  const composedPattern = "게임.txt";
  const decomposedPattern = "맵.txt";
  write(root, ".gitignore", `${composedPattern}\n${decomposedPattern.normalize("NFD")}\n`);
  const names = [composedPattern.normalize("NFD"), decomposedPattern.normalize("NFD")];
  for (const p of names) write(root, p, "x");
  write(root, "keep.md", "x");
  assert.equal(fixtureGit(root, ["init", "-q"]).status, 0, "git init");
  await withBackend(async () => {
    const r = await run(root);
    const listed = new Set(r.files.list);
    for (const p of names) assert.equal(!listed.has(p), gitIgnores(root, p), `${p.normalize("NFC")} (NFD): upload ${listed.has(p)}, git ignores ${gitIgnores(root, p)}`);
    if (process.platform !== "darwin") assert.ok(!listed.has(names[1]), "a decomposed pattern leaves out a decomposed name");
  });
});

test(".gitignore matcher: a run of three or more stars is one `**`, as in git", async () => {
  const root = plainFolder(0, "stars-game");
  write(root, ".gitignore", ["***/deep.cfg", "m/***/n.cfg", "w***x", ""].join("\n"));
  const paths = ["deep.cfg", "a/b/deep.cfg", "m/n.cfg", "m/p/q/n.cfg", "wx", "wyyx", "keep.txt"];
  for (const p of paths) write(root, p, `${p}\n`);
  assert.equal(fixtureGit(root, ["init", "-q"]).status, 0, "git init");
  await withBackend(async () => {
    const r = await run(root);
    const listed = new Set(r.files.list);
    for (const p of paths) assert.equal(!listed.has(p), gitIgnores(root, p), `${p}: upload ${listed.has(p)}, git ignores ${gitIgnores(root, p)}`);
  });
});

// ── second review on PR #96 (kimwz): rules that looked at the top only ──

test(".secret is a secret name and .deployed a never-commit name at any depth, in any letter case and behind a copy suffix, as the agent8 snapshot leaves them out", async () => {
  const root = plainFolder(1, "secret-depth-game");
  write(root, "server/.secret", SECRET);
  write(root, ".secret.bak", SECRET);
  write(root, ".secret copy", SECRET);
  write(root, "a/.SECRET", SECRET);
  write(root, "Build/.secret", SECRET);
  write(root, "sub/.deployed", "{}");
  write(root, ".deployed.bak", "{}");
  write(root, "b/.DEPLOYED", "{}");
  await withBackend(async () => {
    const r = await run(root);
    const ex = Object.fromEntries(r.excluded.list.map((e) => [e.path, e.reason]));
    for (const p of ["server/.secret", ".secret.bak", ".secret copy", "a/.SECRET", "Build/.secret"]) assert.equal(ex[p], "secret", p);
    for (const p of ["sub/.deployed", ".deployed.bak", "b/.DEPLOYED"]) assert.equal(ex[p], "never_commit", p);
    assert.ok(!JSON.stringify(r).includes(SECRET));
  });
});

test("a copy of a root identity file is left out like the file (.agent8.lock.bak)", async () => {
  const root = plainFolder(1, "identity-copy-game");
  write(root, ".agent8.lock.bak", "VITE_AGENT8_VERSE=original\n");
  write(root, ".Agent8.lock (2)", "VITE_AGENT8_VERSE=original\n");
  await withBackend(async () => {
    const r = await run(root);
    const ex = Object.fromEntries(r.excluded.list.map((e) => [e.path, e.reason]));
    assert.equal(ex[".agent8.lock.bak"], "verse_identity");
    assert.equal(ex[".Agent8.lock (2)"], "verse_identity");
  });
});

test("without a package.json only a top-level build/ goes up; dist/, .next/, .vercel/, .netlify/ and coverage/ stay out", async () => {
  const root = plainFolder(0, "no-package-game");
  write(root, "index.html", "<html></html>");
  for (const d of ["Build", "dist", ".next", ".vercel", ".netlify", "coverage"]) write(root, `${d}/x.js`, "x");
  await withBackend(async () => {
    const r = await run(root);
    assert.ok(r.files.list.includes("Build/x.js"));
    const ex = Object.fromEntries(r.excluded.list.map((e) => [e.path, e.reason]));
    for (const d of ["dist/", ".next/", ".vercel/", ".netlify/", "coverage/"]) assert.equal(ex[d], "build_output", d);
  });
});

test("bare repositories are told by their HEAD: a worktree inside one is a checkout; a folder that only has HEAD, objects/ and refs/ is not one; one without refs/ is", async () => {
  const base = tmp("verse8-upload-bare2-");
  const home = path.join(base, "not-home");
  const bare = path.join(base, "game.git");
  write(bare, "HEAD", "ref: refs/heads/main\n");
  fs.mkdirSync(path.join(bare, "objects"), { recursive: true });
  // No refs/ (packed refs): still a bare repository.
  write(bare, "packed-refs", "# pack-refs\n");
  assert.match(refusedSource(bare, home) ?? "", /bare git repository/);
  // A `git worktree add` folder inside it is a checkout (it has a .git entry).
  const wt = path.join(bare, "work");
  write(wt, ".git", "gitdir: ../worktrees/work\n");
  write(wt, "index.html", "<html></html>");
  assert.equal(refusedSource(wt, home), null);
  // A plain folder with a file named HEAD and folders named objects/ and refs/ is not a repository.
  const plain = plainFolder(1, "plain-head-game");
  write(plain, "data/HEAD", "the head of the snake\n");
  fs.mkdirSync(path.join(plain, "data/objects"), { recursive: true });
  fs.mkdirSync(path.join(plain, "data/refs"), { recursive: true });
  write(plain, "data/objects/obj.json", "{}");
  await withBackend(async () => {
    const r = await run(plain);
    assert.ok(r.files.list.includes("data/HEAD") && r.files.list.includes("data/objects/obj.json"), JSON.stringify(r.excluded));
  });
});

test("a tool login under a copy of .config, and the GitHub CLI's Windows folder, stay out; a node_modules folder is refused as the source", async () => {
  const root = plainFolder(1, "config-copy-game");
  write(root, ".config.bak/gh/hosts.yml", `oauth_token: ${SECRET}\n`);
  write(root, "AppData/Roaming/GitHub CLI/hosts.yml", `oauth_token: ${SECRET}\n`);
  await withBackend(async () => {
    const r = await run(root);
    const ex = Object.fromEntries(r.excluded.list.map((e) => [e.path, e.reason]));
    assert.equal(ex[".config.bak/gh/"], "secret");
    assert.equal(ex["AppData/Roaming/GitHub CLI/"], "secret");
    assert.ok(!JSON.stringify(r).includes(SECRET));
  });
  const base = tmp("verse8-upload-nm-");
  const home = path.join(base, "not-home");
  assert.match(refusedSource(path.join(base, "AppData/Roaming/GitHub CLI"), home) ?? "", /tool's login/);
  assert.match(refusedSource(path.join(base, ".config.bak/gh"), home) ?? "", /tool's login/);
  assert.match(refusedSource(path.join(base, "game/node_modules/some-lib"), home) ?? "", /installed dependencies/);
});

test("the Verse8 config folder is left out by device and inode when the walk passes it under another name", async () => {
  const root = plainFolder(1, "holds-config-game");
  await withBackend(async () => {
    // XDG_CONFIG_HOME is a folder inside the source, not named .config.
    process.env.XDG_CONFIG_HOME = path.join(root, "cfg");
    write(root, "cfg/verse8/token", SECRET);
    const r = await run(root);
    assert.equal(r.excluded.list.find((e) => e.path === "cfg/verse8/")?.reason, "secret", JSON.stringify(r.excluded));
    assert.ok(!JSON.stringify(r).includes(SECRET));
  });
});

test(".gitignore: a `!` pattern written decomposed (NFD) does not re-include a composed (NFC) name, as git", async () => {
  const root = plainFolder(0, "nfd-pattern-game");
  const nfc = "게임.txt";
  write(root, ".gitignore", `*.txt\n!${nfc.normalize("NFD")}\n`);
  write(root, nfc, "x");
  write(root, "keep.md", "x");
  assert.equal(fixtureGit(root, ["init", "-q"]).status, 0, "git init");
  await withBackend(async () => {
    const r = await run(root);
    const listed = new Set(r.files.list.map((p) => p.normalize("NFC")));
    assert.equal(!listed.has(nfc), gitIgnores(root, nfc), `${nfc}: upload ${listed.has(nfc)}, git ignores ${gitIgnores(root, nfc)}`);
  });
});

// ── third review on PR #96 (kimwz): a rule applied to files only, or in one place only ──

test("install settings with a login inside a URL (proxy or registry user:password@host) are left out; plain registry URLs go up", async () => {
  const root = plainFolder(1, "url-login-game");
  write(root, "a/.npmrc", `https-proxy=http://user:${SECRET}@proxy.example.com:8080\n`);
  write(root, "b/.npmrc", `registry=https://user:${SECRET}@npm.example.com/\n`);
  write(root, "c/.yarnrc", `registry "https://user:${SECRET}@npm.example.com/"\n`);
  write(root, "d/.yarnrc.yml", `npmRegistryServer: "https://user:${SECRET}@npm.example.com"\n`);
  write(root, "e/.npmrc", "registry=https://registry.npmjs.org/\n@scope:registry=https://npm.pkg.github.com/\n");
  write(root, "f/.yarnrc.yml", 'npmRegistryServer: "https://registry.yarnpkg.com"\n');
  await withBackend(async () => {
    const r = await run(root);
    assert.deepEqual(r.installSettingsLeftOut, ["a/.npmrc", "b/.npmrc", "c/.yarnrc", "d/.yarnrc.yml"]);
    for (const p of ["e/.npmrc", "f/.yarnrc.yml"]) assert.ok(r.files.list.includes(p), p);
    assert.ok(!JSON.stringify(r).includes(SECRET));
  });
});

test("a folder named .secret or .deployed is left out whole, at any depth, in any letter case and behind a copy suffix; a source inside one is refused", async () => {
  const root = plainFolder(1, "secret-folder-game");
  write(root, ".secret/api.txt", SECRET);
  write(root, "server/.SECRET/key.json", SECRET);
  write(root, ".secret.bak/api.txt", SECRET);
  write(root, "sub/.deployed/state.json", "{}");
  write(root, ".Deployed (2)/state.json", "{}");
  await withBackend(async () => {
    const r = await run(root);
    const ex = Object.fromEntries(r.excluded.list.map((e) => [e.path, e.reason]));
    for (const p of [".secret/", "server/.SECRET/", ".secret.bak/"]) assert.equal(ex[p], "secret", p);
    for (const p of ["sub/.deployed/", ".Deployed (2)/"]) assert.equal(ex[p], "never_commit", p);
    assert.ok(!JSON.stringify(r).includes(SECRET));
  });
  const base = tmp("verse8-upload-nc-");
  const home = path.join(base, "not-home");
  assert.match(refusedSource(path.join(base, "game/.secret/inner"), home) ?? "", /never commits/);
  assert.match(refusedSource(path.join(base, "game/.deployed.bak"), home) ?? "", /never commits/);
});

test("dependency folders are judged by one rule in the walk and for the source folder: copies count, a venv counts only when it is one", async () => {
  const root = plainFolder(1, "deps-game");
  write(root, "node_modules.bak/lib/index.js", "x");
  write(root, "node_modules (2)/lib/index.js", "x");
  write(root, "tools/venv/lib/site.py", "x");
  write(root, "tools/venv/pyvenv.cfg", "home = /usr/bin\n");
  write(root, "levels/venv/level1.json", "{}");
  write(root, ".yarn/install-state.gz.bak", "x");
  await withBackend(async () => {
    const r = await run(root);
    const ex = Object.fromEntries(r.excluded.list.map((e) => [e.path, e.reason]));
    for (const p of ["node_modules.bak/", "node_modules (2)/", "tools/venv/"]) assert.equal(ex[p], "dependencies", p);
    assert.equal(ex[".yarn/install-state.gz.bak"], "cache");
    assert.ok(r.files.list.includes("levels/venv/level1.json"), "a folder merely named venv is the game's");
  });
  const base = tmp("verse8-upload-deps-");
  const home = path.join(base, "not-home");
  assert.match(refusedSource(path.join(base, "node_modules.bak/some-lib"), home) ?? "", /installed dependencies/);
  assert.match(refusedSource(path.join(base, "node_modules (2)"), home) ?? "", /installed dependencies/);
  assert.match(refusedSource(path.join(base, "game/.yarn/cache"), home) ?? "", /installed dependencies/);
  write(base, "env/venv/pyvenv.cfg", "home = /usr/bin\n");
  assert.match(refusedSource(path.join(base, "env/venv/lib"), home) ?? "", /installed dependencies/);
  write(base, "work/venv/game/index.html", "<html></html>");
  assert.equal(refusedSource(path.join(base, "work/venv/game"), home), null, "a folder merely named venv on the path");
});

test("run: a login that changed while the confirmation was open stops the upload before anything is sent or claimed", async () => {
  const root = plainFolder(1, "relogin-game");
  await withBackend(async (calls) => {
    const pre = await run(root);
    const host = hostThat(() => {
      process.env.VERSE8_ACCESS_TOKEN = "tok-someone-else";
      return RUN;
    });
    const r = await run(root, { planId: pre.planId }, host);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.error, "plan_mismatch");
    assert.match(r.message ?? JSON.stringify(r), /login changed/);
    assert.equal(posts(calls).length, 0);
    const record = fs.existsSync(uploadRecordPath()) ? JSON.parse(fs.readFileSync(uploadRecordPath(), "utf8")) : { attempts: [] };
    assert.equal(record.attempts.length, 0, "nothing claimed");
  });
});
