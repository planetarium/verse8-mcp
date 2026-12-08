// INV-18: Uploading a local folder sends only what the preview listed, never through a link, and one plan creates at most one project.
// INV-17: A user-confirmation action writes nothing without the user's "Run".
// verse8_upload_project — a local game folder becomes a new Verse8 project
// through the agent8 backend's streaming import. fetch is mocked.
//  - the preview sends nothing and lists what goes out and what is left out
//  - secret files, dependencies, build output, history and links are left
//    out whatever the arguments; none of their bytes reach the request
//  - the request is the web import's: NDJSON, header {title, projectRepo},
//    one {path, content, encoding} line per file
//  - nothing is sent without the planId and the user's Run
//  - one plan creates at most one project: a repeat returns the recorded
//    project, an unknown outcome refuses the same planId, two calls at once
//    send once

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import {
  MAX_UPLOAD_REQUEST_BYTES,
  _resetUploadProjectStateForTests,
  excludedFile,
  projectRepoFor,
  runUploadProject,
  uploadProjectInputSchema,
  uploadRecordPath,
} from "../../dist/tools/uploadProject.js";
import { createServer } from "../../dist/server.js";

const SECRET = "SECRET-VALUE-must-not-leave-0123456789";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0xff, 0xfe]);
const RUN = { action: "accept", content: { choice: "Run" } };
const ROUTE = "/api/upload-project-stream";

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function write(root, rel, content) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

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
  write(root, "config/.ENV.production", `X=${SECRET}\n`);
  write(root, ".npmrc", `//registry.npmjs.org/:_authToken=${SECRET}\n`);
  write(root, "certs/server.pem", SECRET);
  write(root, "id_ed25519", SECRET);
  write(root, ".verse8/token", SECRET);
  write(root, ".git/HEAD", `ref: refs/heads/main ${SECRET}\n`);
  write(root, "node_modules/lib/index.js", SECRET);
  write(root, "packages/a/node_modules/x.js", SECRET);
  write(root, "dist/bundle.js", SECRET);
  write(root, ".DS_Store", SECRET);
  // Links are never followed: one to a folder outside (a junction on
  // Windows needs no privilege), one to a file outside when the platform
  // lets this user make it.
  const outside = path.join(parent, "outside");
  write(outside, "leak.txt", SECRET);
  fs.symlinkSync(outside, path.join(root, "linked-dir"), process.platform === "win32" ? "junction" : "dir");
  let fileLink = false;
  try {
    fs.symlinkSync(path.join(outside, "leak.txt"), path.join(root, "linked-file.txt"));
    fileLink = true;
  } catch {
    /* no privilege for file links on this machine */
  }
  return { parent, root, fileLink };
}

/**
 * Runs f with a mocked backend, a login and its own config folder (the
 * upload record). `answer(call)` decides each POST: a Response, or throws.
 */
async function withBackend(f, answer) {
  const saved = { fetch: globalThis.fetch, tok: process.env.VERSE8_ACCESS_TOKEN, xdg: process.env.XDG_CONFIG_HOME, be: process.env.VERSE8_AGENT8_BACKEND_URL };
  const calls = [];
  let n = 0;
  globalThis.fetch = async (u, init = {}) => {
    const url = new URL(u);
    const body = init.body ? Buffer.from(init.body).toString("utf8") : "";
    const call = { method: init.method ?? "GET", path: url.pathname, headers: init.headers ?? {}, body };
    calls.push(call);
    if (url.pathname !== ROUTE) return new Response("unrouted", { status: 599 });
    n += 1;
    if (answer) return answer(call, n);
    return new Response(JSON.stringify({ project: { id: 4100 + n, name: `my-game${n}`, path: `someone/my-game-${n}` }, commit: { id: `c0ffee${n}` } }), { status: 200 });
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

const run = (root, extra = {}, host) => runUploadProject(uploadProjectInputSchema.parse({ sourceDir: root, title: "My Game!", ...extra }), os.tmpdir(), host);
const posts = (calls) => calls.filter((c) => c.path === ROUTE);
const lines = (body) => body.trimEnd().split("\n").map((l) => JSON.parse(l));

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
    const ex = Object.fromEntries(r.excluded.list.map((e) => [e.path, e.reason]));
    assert.deepEqual(ex, {
      ".DS_Store": "system_file",
      ".env": "secret",
      ".env.local": "secret",
      ".git/": "repository_history",
      ".npmrc": "secret",
      ".verse8/": "secret",
      "certs/server.pem": "secret",
      "config/.ENV.production": "secret",
      "dist/": "build_output",
      id_ed25519: "secret",
      "linked-dir": "link",
      ...(fileLink ? { "linked-file.txt": "link" } : {}),
      "node_modules/": "dependencies",
      "packages/a/node_modules/": "dependencies",
    });
    assert.match(r.confirmation, /^Upload this local folder to Verse8 as a NEW project\? Folder: ".*my-game" \/ Sends 4 files \(0\.0 MB\) to a new project titled "My Game!"; secret files, dependencies, build output, history and links are left out/);
    assert.ok(!JSON.stringify(r).includes(SECRET));
  });
});

test("excludedFile / projectRepoFor: the fixed rules", () => {
  for (const n of [".env", ".env.example", ".Env.local", ".npmrc", "id_rsa", "id_rsa.pub", "a.key", "B.PEM", "store.p12", "credentials.json"]) assert.equal(excludedFile(n), "secret", n);
  for (const n of ["main.ts", "env.ts", "environment.json", "keys.ts", "README.md"]) assert.equal(excludedFile(n), null, n);
  assert.equal(projectRepoFor("My Game!"), "my-game");
  assert.equal(projectRepoFor("게임"), "project");
  assert.equal(projectRepoFor("a".repeat(80)).length, 60);
});

test("preview: a source folder that is itself a link is refused, nothing read", async () => {
  const { parent, root } = gameFolder();
  const link = path.join(parent, "via-link");
  fs.symlinkSync(root, link, process.platform === "win32" ? "junction" : "dir");
  await withBackend(async (calls) => {
    const r = await run(link);
    assert.equal(r.error, "invalid_input");
    assert.match(r.hint, /is a link/);
    assert.equal(calls.length, 0);
  });
});

test("preview: a folder with nothing to upload is nothing_to_upload", async () => {
  const root = tmp("verse8-upload-empty-");
  write(root, ".env", SECRET);
  await withBackend(async (calls) => {
    const r = await run(root);
    assert.equal(r.error, "nothing_to_upload");
    assert.equal(calls.length, 0);
  });
});

test("preview: files over the 95 MB limit are refused from their sizes, before any is read", async () => {
  const root = tmp("verse8-upload-big-");
  write(root, "index.html", "x");
  const big = path.join(root, "assets", "huge.bin");
  fs.mkdirSync(path.dirname(big), { recursive: true });
  fs.writeFileSync(big, "");
  fs.truncateSync(big, MAX_UPLOAD_REQUEST_BYTES);
  await withBackend(async (calls) => {
    const r = await run(root);
    assert.equal(r.error, "upload_too_large", JSON.stringify(r));
    assert.equal(r.largest[0].path, "assets/huge.bin");
    assert.equal(calls.length, 0);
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
    assert.equal(sent[0].headers["Content-Type"], "application/x-ndjson");
    assert.equal(sent[0].headers.Authorization, "Bearer tok-upload");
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
    assert.equal(r.projectPath, "someone/my-game-1");
    assert.equal(r.next.tool, "verse8_open_project");
    assert.deepEqual(r.next.args, { project: "someone/my-game-1", targetDir: parent });
    assert.ok(fs.existsSync(path.join(root, ".env")), "the local folder must not change");
  });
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

test("run: a file changed after the preview (or while the prompt was open) stops it before anything is sent", async () => {
  const { root } = gameFolder();
  await withBackend(async (calls) => {
    const pre = await run(root);
    write(root, "src/main.ts", "changed");
    const r = await run(root, { planId: pre.planId }, hostThat(RUN));
    assert.equal(r.error, "plan_mismatch");
    const pre2 = await run(root);
    const during = await run(root, { planId: pre2.planId }, hostThat(() => (write(root, "src/new.ts", "x"), RUN)));
    assert.equal(during.error, "plan_mismatch");
    assert.equal(during.afterConfirmation, true);
    // A new secret file changes nothing that is sent: the plan still holds.
    const pre3 = await run(root);
    write(root, ".env.staging", SECRET);
    const ok = await run(root, { planId: pre3.planId }, hostThat(RUN));
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(posts(calls).length, 1);
  });
});

// ── one plan, one project ──

test("repeat: the same planId again returns the recorded project and sends nothing; a new preview warns and differs", async () => {
  const { root } = gameFolder();
  await withBackend(async (calls) => {
    const pre = await run(root);
    const first = await run(root, { planId: pre.planId }, hostThat(RUN));
    assert.equal(first.ok, true);
    const host = hostThat(RUN);
    const again = await run(root, { planId: pre.planId }, host);
    assert.equal(again.ok, true);
    assert.equal(again.alreadyUploaded, true);
    assert.equal(again.projectPath, first.projectPath);
    assert.equal(host.asked.length, 0);
    assert.equal(posts(calls).length, 1);
    const record = JSON.parse(fs.readFileSync(uploadRecordPath(), "utf8"));
    assert.ok(!JSON.stringify(record).includes("tok-upload"), "the record must not hold the token");
    const next = await run(root);
    assert.notEqual(next.planId, pre.planId);
    assert.equal(next.alreadyUploaded.projectPath, first.projectPath);
    assert.match(next.warnings[0], /creates ANOTHER project/);
    assert.match(next.confirmation, /an earlier upload of this folder with this title exists or may exist/);
  });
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
      assert.match(next.warnings[0], /unknown outcome/);
      assert.equal(next.earlierAttempts[0].status, "unknown");
      const ok = await run(root, { planId: next.planId }, hostThat(RUN));
      assert.equal(ok.ok, true, JSON.stringify(ok));
      assert.equal(posts(calls).length, 2);
    },
    (_call, n) => {
      if (n === 1) throw new TypeError("fetch failed: socket hang up");
      return new Response(JSON.stringify({ project: { id: 9, path: "someone/my-game" }, commit: { id: "c1" } }), { status: 200 });
    },
  );
});

test("a refusal while writing the commit leaves the outcome unknown; a refusal before creating lets the same planId run again", async () => {
  const { root } = gameFolder();
  const answers = [
    new Response("Unauthorized", { status: 401 }),
    new Response(JSON.stringify({ error: "Upload is too large", details: "over 50MB" }), { status: 413 }),
  ];
  await withBackend(
    async (calls) => {
      const pre = await run(root);
      const r401 = await run(root, { planId: pre.planId }, hostThat(RUN));
      assert.equal(r401.error, "unauthorized");
      assert.match(r401.hint, /VERSE8_ACCESS_TOKEN/);
      const r413 = await run(root, { planId: pre.planId }, hostThat(RUN));
      assert.equal(r413.error, "upload_outcome_unknown", JSON.stringify(r413));
      assert.equal(posts(calls).length, 2);
    },
    (_call, n) => answers[n - 1],
  );
});

test("two calls at once with the same planId send once", async () => {
  const { root } = gameFolder();
  let release;
  const gate = new Promise((r) => (release = r));
  await withBackend(
    async (calls) => {
      const pre = await run(root);
      const a = run(root, { planId: pre.planId }, hostThat(RUN));
      while (posts(calls).length === 0) await new Promise((r) => setTimeout(r, 5));
      const b = await run(root, { planId: pre.planId }, hostThat(RUN));
      assert.equal(b.error, "upload_in_flight", JSON.stringify(b));
      release();
      assert.equal((await a).ok, true);
      assert.equal(posts(calls).length, 1);
    },
    async () => {
      await gate;
      return new Response(JSON.stringify({ project: { id: 1, path: "someone/my-game" } }), { status: 200 });
    },
  );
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
