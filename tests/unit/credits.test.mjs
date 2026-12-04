// verse8_credits (balance + tool-usage charges) and the jam credit top-up
// that runs right before a proxied *_generate call. fetch is mocked.

import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { formatCreditUsd } from "../../dist/api/credit.js";
import {
  CREDIT_HOOK_TIMEOUTS,
  _resetCreditStateForTests,
  creditShortfallNote,
  isAssetGenerationTool,
  runCredits,
  topupJamCreditBeforeGeneration,
} from "../../dist/tools/credits.js";
import { clearLog, peekAll } from "../../dist/util/v8CallLog.js";
import { resolveTokenForCall } from "../../dist/context/token.js";
import { createServer } from "../../dist/server.js";
import { discoverAllProxiedTools, resetProxyCaches } from "../../dist/proxy/forward.js";

const TOKEN = "test-token-credits";

// Shared module state (top-ups in flight, tool listings, the call log) is
// reset around every test, so no test depends on the order they run in
// (checked with --test-randomize).
const resetShared = () => {
  _resetCreditStateForTests();
  resetProxyCaches();
  clearLog();
};
beforeEach(resetShared);
afterEach(resetShared);
const AUDIT_LOG = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "verse8-credits-audit-")), "mcp.log");

function json(status, body) {
  return new Response(body === undefined ? "" : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "mcp-session-id": "s1" },
  });
}

/**
 * A Verse8 project folder (marker + gitlab.verse8.io origin). The real path,
 * so it equals process.cwd() after a chdir there (macOS: /var → /private/var).
 */
function verseProject(jam) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "verse8-credits-")));
  fs.mkdirSync(path.join(dir, ".verse8"));
  fs.writeFileSync(path.join(dir, ".verse8", "project.json"), JSON.stringify({ version: 1 }));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["remote", "add", "origin", "https://gitlab.verse8.io/u/demo.git"], { cwd: dir });
  if (jam === "MSU") fs.mkdirSync(path.join(dir, "src", "__system__", "maple"), { recursive: true });
  if (jam === "9C") {
    fs.mkdirSync(path.join(dir, "PROJECT"));
    fs.writeFileSync(path.join(dir, "PROJECT", "NineChronicles.md"), "# 9C\n");
  }
  return dir;
}

/** Runs `f` with VERSE8_* cleared, a token set and fetch routed to `route`. */
async function withApi(route, f) {
  const saved = {};
  for (const k of Object.keys(process.env)) if (k.startsWith("VERSE8_")) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.VERSE8_ACCESS_TOKEN = TOKEN;
  process.env.VERSE8_MCP_PROXIES = "image";
  // Keep the audit lines these calls write out of the real log.
  process.env.VERSE8_AUDIT_LOG_PATH = AUDIT_LOG;
  const savedFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const call = { url: u, method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body, signal: init.signal };
    calls.push(call);
    return route(call);
  };
  resetProxyCaches();
  try {
    return await f(calls);
  } finally {
    globalThis.fetch = savedFetch;
    resetProxyCaches();
    for (const k of Object.keys(process.env)) if (k.startsWith("VERSE8_")) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

test("formatCreditUsd shows USD like the web: cents from one cent up, exact below", () => {
  assert.equal(formatCreditUsd("12345678900"), "12.35");
  assert.equal(formatCreditUsd("10000000000"), "10.00");
  assert.equal(formatCreditUsd("1000000"), "0.001");
  assert.equal(formatCreditUsd("10000000"), "0.01");
  assert.equal(formatCreditUsd("0"), "0.00");
  assert.equal(formatCreditUsd("-5000000000"), "-5.00");
  assert.equal(formatCreditUsd(""), null);
  assert.equal(formatCreditUsd("1.5"), null);
  assert.equal(formatCreditUsd(undefined), null);
});

test("verse8_credits reads the balance and toolUsage events and shows the billed amounts", async () => {
  await withApi(
    ({ url }) => {
      if (url.pathname === "/v1/credit/user") return json(200, { id: "u1", credits: "7250000000" });
      if (url.pathname === "/v1/credit/user/events")
        return json(200, {
          total: 41,
          page: 2,
          limit: 5,
          events: [
            {
              id: 9,
              eventType: "toolUsage",
              createdAt: "2026-11-20T01:02:03.000Z",
              toolUsageEvent: { requestedToolName: "image_asset_generate", actualToolName: "image-gen", usageCount: 2 },
              creditAmount: "-40000000",
              creditAmountUsd: "-0.04",
            },
            { id: 8, eventType: "toolUsage", toolUsageEvent: { requestedToolName: "sfx_generate", usageCount: 1 }, creditAmountUsd: "-0.50" },
          ],
        });
      return json(404, {});
    },
    async (calls) => {
      const r = await runCredits({ page: 2, limit: 5 }, os.tmpdir());
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.balanceUsd, "7.25");
      assert.deepEqual(r.toolUsage, {
        total: 41,
        page: 2,
        limit: 5,
        events: [
          { tool: "image-gen", usageCount: 2, amountUsd: "0.04", at: "2026-11-20T01:02:03.000Z" },
          { tool: "sfx_generate", usageCount: 1, amountUsd: "0.50", at: null },
        ],
      });
      assert.equal(r.settingsUrl, "https://verse8.io/settings");
      const ev = calls.find((c) => c.url.pathname === "/v1/credit/user/events");
      assert.equal(ev.url.host, "v8-meme-api.verse8.io");
      assert.equal(ev.url.searchParams.get("eventType"), "toolUsage");
      assert.equal(ev.url.searchParams.get("page"), "2");
      assert.equal(ev.url.searchParams.get("limit"), "5");
      assert.ok(calls.every((c) => c.method === "GET" && c.headers.Authorization === `Bearer ${TOKEN}`));
    },
  );
});

test("verse8_credits: a failed balance read is an upstream_error, not a $0.00 balance", async () => {
  await withApi(
    ({ url }) => (url.pathname === "/v1/credit/user" ? json(500, { message: "boom" }) : json(200, { events: [] })),
    async () => {
      const r = await runCredits({}, os.tmpdir());
      assert.equal(r.ok, false);
      assert.equal(r.error, "upstream_error");
      assert.equal(r.status, 500);
    },
  );
});

test("verse8_credits without a login asks for one", async () => {
  await withApi(() => json(200, {}), async (calls) => {
    delete process.env.VERSE8_ACCESS_TOKEN;
    const savedXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "verse8-credits-xdg-"));
    let r;
    try {
      r = await runCredits({ projectDir: fs.mkdtempSync(path.join(os.tmpdir(), "verse8-credits-nologin-")) });
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdg;
    }
    assert.equal(r.ok, false);
    assert.equal(r.error, "not_logged_in");
    assert.equal(calls.length, 0);
  });
});

test("only upstream *_generate tools count as asset generation", () => {
  for (const n of ["image_asset_generate", "music_generate", "claythis_3d_generate", "spritesheet_variation_generate"]) {
    assert.equal(isAssetGenerationTool(n), true, n);
  }
  for (const n of ["asset_wait", "skybox_status", "ui_theme_list", "cinematic_asset_result", "verse8_credits"]) {
    assert.equal(isAssetGenerationTool(n), false, n);
  }
});

for (const [jam, route, name] of [
  ["MSU", "/v1/msu/credit/topup", "MapleStory Universe"],
  ["9C", "/v1/nine-chronicles/credit/topup", "Nine Chronicles"],
]) {
  test(`${jam} project: top-up is POSTed to ${route} and a real top-up adds one line`, async () => {
    const dir = verseProject(jam);
    await withApi(
      () => json(200, { toppedUp: true, balanceBefore: "1500000000", balanceAfter: "10000000000", delta: "8500000000" }),
      async (calls) => {
        const line = await topupJamCreditBeforeGeneration(dir, TOKEN);
        assert.equal(line, `Topped up ${name} jam credits by $8.50 (balance now $10.00).`);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].method, "POST");
        assert.equal(calls[0].url.href, `https://v8-meme-api.verse8.io${route}`);
        assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
        assert.equal(calls[0].body, undefined);
      },
    );
  });
}

test("MSU wins when a project matches both jams", async () => {
  const dir = verseProject("MSU");
  fs.mkdirSync(path.join(dir, "PROJECT"));
  fs.writeFileSync(path.join(dir, "PROJECT", "NineChronicles.md"), "# 9C\n");
  await withApi(() => json(200, { toppedUp: false }), async (calls) => {
    await topupJamCreditBeforeGeneration(dir, TOKEN);
    assert.deepEqual(calls.map((c) => c.url.pathname), ["/v1/msu/credit/topup"]);
  });
});

test("top-up stays silent when nothing was added, the account is refused, or the network fails", async () => {
  const dir = verseProject("MSU");
  for (const reply of [
    () => json(200, { toppedUp: false, delta: "0", balanceBefore: "9000000000", balanceAfter: "9000000000" }),
    () => json(403, { message: "MSU phone verification required" }),
    () => json(200, {}),
    () => {
      throw new TypeError("fetch failed");
    },
  ]) {
    await withApi(reply, async (calls) => {
      assert.equal(await topupJamCreditBeforeGeneration(dir, TOKEN), null);
      assert.equal(calls.length, 1);
    });
  }
});

test("no top-up call for a project outside every jam or a folder that is not a Verse8 project", async () => {
  const plain = verseProject(null);
  const notVerse = fs.mkdtempSync(path.join(os.tmpdir(), "verse8-credits-plain-"));
  fs.mkdirSync(path.join(notVerse, "src", "__system__", "maple"), { recursive: true });
  // An MSU project reached through `..` — projectDir is unvalidated tool input here.
  const dotted = `${verseProject("MSU")}${path.sep}src${path.sep}..`;
  await withApi(() => json(200, { toppedUp: true }), async (calls) => {
    assert.equal(await topupJamCreditBeforeGeneration(plain, TOKEN), null);
    assert.equal(await topupJamCreditBeforeGeneration(notVerse, TOKEN), null);
    assert.equal(await topupJamCreditBeforeGeneration(dotted, TOKEN), null);
    assert.equal(calls.length, 0);
  });
});

test("credit shortfall note carries the balance and the settings link; other failures get none", async () => {
  await withApi(({ url }) => (url.pathname === "/v1/credit/user" ? json(200, { credits: "30000000" }) : json(404, {})), async () => {
    const note = await creditShortfallNote(0, "Error: insufficient credits for image generation", TOKEN);
    assert.match(note, /balance \$0\.03/);
    assert.match(note, /https:\/\/verse8\.io\/settings/);
    assert.match(await creditShortfallNote(402, "payment required", TOKEN), /Not enough Verse8 credits/);
    assert.equal(await creditShortfallNote(500, "model timed out", TOKEN), null);
  });
});

/** Mock of v8-meme-api + one proxied MCP service exposing `tools`. */
function platform({ tools, callResult, topup, credits = "30000000", schema = { type: "object" } }) {
  const order = [];
  const route = ({ url, body }) => {
    if (url.host === "v8-meme-api.verse8.io") {
      order.push(url.pathname);
      if (url.pathname.endsWith("/credit/topup")) return json(200, topup);
      if (url.pathname === "/v1/credit/user") return json(200, { credits });
      return json(404, {});
    }
    const msg = JSON.parse(body);
    const rpc = (result) => json(200, { jsonrpc: "2.0", id: msg.id, result });
    if (msg.method === "initialize") return rpc({});
    if (msg.method === "notifications/initialized") return new Response("", { status: 202 });
    if (msg.method === "tools/list") return rpc({ tools: tools.map((name) => ({ name, inputSchema: schema })) });
    order.push(`tools/call:${msg.params.name}`);
    forwarded.push(msg.params.arguments);
    return rpc(callResult);
  };
  const forwarded = [];
  return { order, route, forwarded };
}

/** Runs `f` with the process cwd set to `dir` (the MCP server's cwd). */
async function inCwd(dir, f) {
  const orig = process.cwd();
  process.chdir(dir);
  try {
    return await f();
  } finally {
    process.chdir(orig);
  }
}

async function callTool(name, args, extra = {}) {
  const call = createServer()._requestHandlers.get("tools/call");
  return call({ method: "tools/call", params: { name, arguments: args } }, extra);
}

test("proxied *_generate in a jam project: top-up runs before the generation and its line is appended", async () => {
  const dir = verseProject("MSU");
  const p = platform({
    tools: ["image_asset_generate", "asset_wait"],
    callResult: { content: [{ type: "text", text: '{"jobId":"j1"}' }] },
    topup: { toppedUp: true, balanceBefore: "0", balanceAfter: "10000000000", delta: "10000000000" },
  });
  await withApi(p.route, async () => {
    const r = await callTool("image_asset_generate", { prompt: "a sword", projectDir: dir });
    assert.equal(r.isError, false);
    assert.deepEqual(p.order, ["/v1/msu/credit/topup", "tools/call:image_asset_generate"]);
    assert.equal(r.content.length, 2);
    assert.equal(r.content[0].text, '{"jobId":"j1"}');
    assert.equal(r.content[1].text, "Topped up MapleStory Universe jam credits by $10.00 (balance now $10.00).");

    p.order.length = 0;
    const wait = await callTool("asset_wait", { jobId: "j1", projectDir: dir });
    assert.deepEqual(p.order, ["tools/call:asset_wait"]);
    assert.equal(wait.content.length, 1);
  });
});

test("proxied generation that fails for lack of credits gets the balance and the settings link", async () => {
  const dir = verseProject(null);
  const p = platform({
    tools: ["sfx_generate"],
    callResult: { content: [{ type: "text", text: "Insufficient credits" }], isError: true },
    topup: { toppedUp: true },
    credits: "30000000",
  });
  await withApi(p.route, async () => {
    const r = await callTool("sfx_generate", { prompt: "boom", projectDir: dir });
    assert.equal(r.isError, true);
    assert.deepEqual(p.order, ["tools/call:sfx_generate", "/v1/credit/user"]);
    assert.equal(r.content.length, 2);
    assert.match(r.content[1].text, /^Not enough Verse8 credits \(balance \$0\.03\)\. Add credits in the browser at https:\/\/verse8\.io\/settings/);
  });
});

test("proxied *_generate without projectDir: the server's cwd decides the jam top-up", async () => {
  const dir = verseProject("9C");
  const p = platform({
    tools: ["music_generate"],
    callResult: { content: [{ type: "text", text: "ok" }] },
    topup: { toppedUp: true, balanceAfter: "10000000000", delta: "10000000000" },
  });
  await withApi(p.route, () =>
    inCwd(dir, async () => {
      const r = await callTool("music_generate", { prompt: "calm" });
      assert.deepEqual(p.order, ["/v1/nine-chronicles/credit/topup", "tools/call:music_generate"]);
      assert.match(r.content.at(-1).text, /^Topped up Nine Chronicles jam credits/);
    }),
  );
});

test("proxied projectDir picks the jam project and is not sent upstream", async () => {
  const jamDir = verseProject("MSU");
  const otherCwd = verseProject(null);
  const p = platform({
    tools: ["image_asset_generate", "asset_wait"],
    callResult: { content: [{ type: "text", text: "ok" }] },
    topup: { toppedUp: false },
  });
  await withApi(p.route, () =>
    inCwd(otherCwd, async () => {
      await callTool("image_asset_generate", { prompt: "a sword", projectDir: jamDir });
      await callTool("asset_wait", { jobId: "j1", projectDir: jamDir });
      assert.deepEqual(p.order, ["/v1/msu/credit/topup", "tools/call:image_asset_generate", "tools/call:asset_wait"]);
      assert.deepEqual(p.forwarded, [{ prompt: "a sword" }, { jobId: "j1" }]);
    }),
  );
});

test("proxied projectDir gets the same check as local tools; an upstream projectDir is left alone", async () => {
  const dir = verseProject("MSU");
  const p = platform({ tools: ["image_asset_generate"], callResult: { content: [{ type: "text", text: "ok" }] }, topup: {} });
  await withApi(p.route, async () => {
    const r = await callTool("image_asset_generate", { prompt: "x", projectDir: `${dir}${path.sep}src${path.sep}..` });
    assert.equal(r.isError, true);
    assert.equal(JSON.parse(r.content[0].text).error, "invalid_input");
    assert.deepEqual(p.order, []);
  });

  const { splitProjectDirArg, withProjectDirParam } = await import("../../dist/proxy/projectDirArg.js");
  const own = { type: "object", properties: { projectDir: { type: "string", description: "upstream's own" } } };
  // The upstream's value is forwarded and nothing local reads it.
  assert.deepEqual(splitProjectDirArg(own, { projectDir: "remote/x" }), {
    ok: true,
    projectDir: undefined,
    forwardArgs: { projectDir: "remote/x" },
  });
  assert.equal(withProjectDirParam(own).properties.projectDir.description, "upstream's own");
});

test("proxied tools advertise projectDir with the local tools' description", async () => {
  const p = platform({ tools: ["image_asset_generate"], callResult: {}, topup: {} });
  await withApi(p.route, async () => {
    const { tools } = await createServer()._requestHandlers.get("tools/list")({ method: "tools/list", params: {} }, {});
    const gen = tools.find((t) => t.name === "image_asset_generate");
    const local = tools.find((t) => t.name === "verse8_credits");
    assert.deepEqual(gen.inputSchema.properties.projectDir, local.inputSchema.properties.projectDir);
    assert.equal(gen.inputSchema.properties.projectDir.description, "Absolute path to the verse8 project. Defaults to the MCP server's cwd.");
  });
});

test("every credit hint links the same settings page, following VERSE8_WEB_URL", async () => {
  const { creditError } = await import("../../dist/tools/projectClone.js");
  const { runStatus } = await import("../../dist/tools/status.js");
  const staging = "https://staging.vibe.verse8.io/settings";
  await withApi(
    ({ url }) => {
      if (url.pathname === "/v1/auth/verify") return json(200, { user: "u1" });
      if (url.pathname === "/v1/credit/user") return json(200, { credits: "0" });
      return json(200, { events: [] });
    },
    async () => {
      process.env.VERSE8_WEB_URL = "https://staging.vibe.verse8.io";
      assert.ok(creditError(402, "no credit").hint.includes(staging));
      assert.equal((await runStatus(os.tmpdir())).creditRechargeUrl, staging);
      assert.equal((await runCredits({}, os.tmpdir())).settingsUrl, staging);
      assert.ok((await creditShortfallNote(402, "", TOKEN)).includes(staging));
    },
  );
});

test("verse8_credits is listed once logged in", async () => {
  await withApi(() => json(200, { tools: [] }), async () => {
    const { tools } = await createServer()._requestHandlers.get("tools/list")({ method: "tools/list", params: {} }, {});
    const t = tools.find((x) => x.name === "verse8_credits");
    assert.ok(t);
    assert.ok(t.description.length <= 2048);
  });
});

test("the audit log of these tests goes to a temp file, not the real one", async () => {
  await withApi(({ url }) => (url.pathname === "/v1/credit/user" ? json(200, { credits: "1" }) : json(200, { events: [] })), async () => {
    assert.equal(process.env.VERSE8_AUDIT_LOG_PATH, AUDIT_LOG);
    await callTool("verse8_credits", { projectDir: os.tmpdir() });
  });
  assert.match(fs.readFileSync(AUDIT_LOG, "utf8"), /"tool":"verse8_credits"/);
});

/** Route for a jam top-up whose answer waits until `release()` is called. */
function slowTopup(topup) {
  let release;
  const gate = new Promise((r) => (release = r));
  const posts = [];
  const route = async ({ url, init }) => {
    if (url.pathname.endsWith("/credit/topup")) {
      posts.push(url.pathname);
      await gate;
      return json(200, topup);
    }
    return json(404, {});
  };
  return { route, posts, release: () => release() };
}

test("parallel *_generate calls in one jam share a single top-up request; only one result gets the line", async () => {
  const dir = verseProject("MSU");
  const t = slowTopup({ toppedUp: true, balanceBefore: "0", balanceAfter: "10000000000", delta: "10000000000" });
  await withApi(t.route, async () => {
    const all = Promise.all([1, 2, 3].map(() => topupJamCreditBeforeGeneration(dir, TOKEN)));
    await new Promise((r) => setTimeout(r, 20));
    t.release();
    const lines = await all;
    assert.deepEqual(t.posts, ["/v1/msu/credit/topup"]);
    assert.equal(lines.filter(Boolean).length, 1);
    // Once settled, the next call asks again.
    await topupJamCreditBeforeGeneration(dir, TOKEN);
    assert.equal(t.posts.length, 2);
  });
});

test("a top-up that does not answer in time is dropped and the generation goes on", async () => {
  const dir = verseProject("9C");
  const p = platform({ tools: ["sfx_generate"], callResult: { content: [{ type: "text", text: "ok" }] }, topup: {} });
  const route = (c) => (c.url.pathname.endsWith("/credit/topup") ? new Promise((_, rej) => c.signal?.addEventListener("abort", () => rej(new Error("aborted")))) : p.route(c));
  const saved = { ...CREDIT_HOOK_TIMEOUTS };
  CREDIT_HOOK_TIMEOUTS.topupMs = 50;
  try {
    await withApi(route, async () => {
      const r = await callTool("sfx_generate", { prompt: "boom", projectDir: dir });
      assert.equal(r.isError, false);
      assert.deepEqual(p.order, ["tools/call:sfx_generate"]);
      assert.equal(r.content.length, 1);
    });
  } finally {
    Object.assign(CREDIT_HOOK_TIMEOUTS, saved);
  }
});

test("a call cancelled while its top-up is pending does not send the generation", async () => {
  const dir = verseProject("MSU");
  const p = platform({ tools: ["image_asset_generate"], callResult: { content: [{ type: "text", text: "ok" }] }, topup: {} });
  const t = slowTopup({ toppedUp: false });
  const route = (c) => (c.url.pathname.endsWith("/credit/topup") ? t.route(c) : p.route(c));
  await withApi(route, async () => {
    const ac = new AbortController();
    const pending = callTool("image_asset_generate", { prompt: "a sword", projectDir: dir }, { signal: ac.signal });
    await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    // The top-up answers later; a call that still waited on it would only
    // go on then (and send the generation).
    const later = setTimeout(t.release, 200);
    const r = await pending;
    clearTimeout(later);
    t.release();
    assert.equal(r.isError, true);
    assert.equal(JSON.parse(r.content[0].text).error, "generation_cancelled");
    assert.deepEqual(p.order, []);
  });
});

test("shortfall note: a balance read that fails or hangs still gives the link, without a balance", async () => {
  const saved = { ...CREDIT_HOOK_TIMEOUTS };
  CREDIT_HOOK_TIMEOUTS.balanceMs = 50;
  try {
    await withApi(() => json(500, { message: "down" }), async () => {
      const note = await creditShortfallNote(402, "payment required", TOKEN);
      assert.match(note, /^Not enough Verse8 credits\. Add credits in the browser at https:\/\/verse8\.io\/settings/);
    });
    await withApi((c) => new Promise((_, rej) => c.signal?.addEventListener("abort", () => rej(new Error("aborted")))), async () => {
      const started = Date.now();
      const note = await creditShortfallNote(402, "payment required", TOKEN);
      assert.ok(Date.now() - started < 2000);
      assert.match(note, /^Not enough Verse8 credits\. Add credits/);
    });
  } finally {
    Object.assign(CREDIT_HOOK_TIMEOUTS, saved);
  }
});

test("shortfall note on the proxy path: 402 and credit-specific codes only", async () => {
  await withApi(({ url }) => (url.pathname === "/v1/credit/user" ? json(200, { credits: "0" }) : json(404, {})), async () => {
    assert.match(await creditShortfallNote(0, '{"error":"INSUFFICIENT_CREDITS"}', TOKEN), /Not enough Verse8 credits/);
    assert.match(await creditShortfallNote(0, "Credit balance is insufficient", TOKEN), /Not enough Verse8 credits/);
    assert.equal(await creditShortfallNote(0, "insufficient funds for gas * price + value", TOKEN), null);
    assert.equal(await creditShortfallNote(0, 'echo: "recharge the battery"', TOKEN), null);
    assert.equal(await creditShortfallNote(0, "top up the water tank", TOKEN), null);
  });
});

test("proxied HTTP 402 gets the balance and the settings link", async () => {
  const dir = verseProject(null);
  const route = ({ url, body }) => {
    if (url.host === "v8-meme-api.verse8.io") return url.pathname === "/v1/credit/user" ? json(200, { credits: "20000000" }) : json(404, {});
    const msg = JSON.parse(body);
    if (msg.method === "initialize") return json(200, { jsonrpc: "2.0", id: msg.id, result: {} });
    if (msg.method === "notifications/initialized") return new Response("", { status: 202 });
    if (msg.method === "tools/list") return json(200, { jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "sfx_generate", inputSchema: { type: "object" } }] } });
    return new Response("Payment Required", { status: 402 });
  };
  await withApi(route, async () => {
    const r = await callTool("sfx_generate", { prompt: "boom", projectDir: dir });
    assert.equal(r.isError, true);
    assert.match(r.content.at(-1).text, /^Not enough Verse8 credits \(balance \$0\.02\)\. Add credits in the browser at https:\/\/verse8\.io\/settings/);
  });
});

test("account details stay out of the call log that checkpoint commits carry", async () => {
  clearLog();
  const dir = verseProject("MSU");
  // verse8_credits: name and status only.
  await withApi(({ url }) => (url.pathname === "/v1/credit/user" ? json(200, { credits: "7250000000" }) : json(200, { total: 1, events: [] })), async () => {
    await callTool("verse8_credits", { projectDir: dir });
  });
  // A proxied generation whose result is only the account lines (empty upstream content).
  const p = platform({
    tools: ["image_asset_generate"],
    callResult: { content: [], isError: true },
    topup: { toppedUp: true, balanceBefore: "0", balanceAfter: "10000000000", delta: "10000000000" },
    credits: "7250000000",
  });
  await withApi(p.route, async () => {
    const r = await callTool("image_asset_generate", { prompt: "a sword", projectDir: dir });
    assert.match(r.content.map((c) => c.text).join("\n"), /balance now \$10\.00/);
  });
  const log = peekAll(dir);
  assert.deepEqual(log.map((e) => e.name), ["verse8_credits", "image_asset_generate"]);
  assert.deepEqual(Object.keys(log[0]).sort(), ["name", "status", "timestampMs"]);
  const text = JSON.stringify(log);
  assert.doesNotMatch(text, /7\.25|10\.00|Topped up|Not enough Verse8 credits/);
  clearLog();
});

test("verse8_credits gives up on a credit API that does not answer", async () => {
  const saved = { ...CREDIT_HOOK_TIMEOUTS };
  CREDIT_HOOK_TIMEOUTS.readMs = 50;
  try {
    await withApi((c) => new Promise((_, rej) => c.signal?.addEventListener("abort", () => rej(new Error("aborted")))), async () => {
      const r = await runCredits({}, os.tmpdir());
      assert.equal(r.ok, false);
      assert.equal(r.error, "upstream_unreachable");
    });
  } finally {
    Object.assign(CREDIT_HOOK_TIMEOUTS, saved);
  }
});

/**
 * Runs `f` with no VERSE8_ACCESS_TOKEN and an empty config folder, so only
 * project token files count.
 */
async function withFileTokens(route, f) {
  return withApi(route, async (calls) => {
    delete process.env.VERSE8_ACCESS_TOKEN;
    const savedXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "verse8-credits-xdg-"));
    try {
      return await f(calls);
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdg;
    }
  });
}

const bearer = (c) => new Headers(c.headers).get("authorization");
/** "GET /v1/credit/user" for the platform API, "mcp <method>" for an asset service. */
const label = (c) => (c.url.host === "v8-meme-api.verse8.io" ? `${c.method} ${c.url.pathname}` : `mcp ${JSON.parse(c.body).method}`);

test("one token rule: projectDir's folder if given, else the server cwd; VERSE8_ACCESS_TOKEN wins", async () => {
  const project = verseProject(null);
  fs.writeFileSync(path.join(project, ".verse8", "token"), "tok-project");
  const serverCwd = verseProject(null);
  fs.writeFileSync(path.join(serverCwd, ".verse8", "token"), "tok-cwd");
  await withFileTokens(() => json(404, {}), async () => {
    assert.equal(resolveTokenForCall(project, serverCwd).token, "tok-project");
    assert.equal(resolveTokenForCall(undefined, serverCwd).token, "tok-cwd");
    process.env.VERSE8_ACCESS_TOKEN = "tok-env";
    assert.equal(resolveTokenForCall(project, serverCwd).token, "tok-env");
  });
});

test("verse8_credits, the jam top-up and the proxied generation use the same account for a projectDir", async () => {
  const project = verseProject("MSU");
  fs.writeFileSync(path.join(project, ".verse8", "token"), "tok-project");
  const serverCwd = verseProject(null);
  fs.writeFileSync(path.join(serverCwd, ".verse8", "token"), "tok-cwd");
  const p = platform({
    tools: ["image_asset_generate"],
    callResult: { content: [{ type: "text", text: "Insufficient credits" }], isError: true },
    topup: { toppedUp: false },
  });
  const route = (c) => (c.url.pathname === "/v1/credit/user/events" ? json(200, { events: [] }) : p.route(c));
  await withFileTokens(route, async (calls) => {
    await inCwd(serverCwd, async () => {
      await callTool("verse8_credits", { projectDir: project });
      await callTool("image_asset_generate", { prompt: "a sword", projectDir: project });
    });
    const seen = calls.map(label);
    // verse8_credits reads balance and events in parallel; the rest is ordered.
    assert.deepEqual(seen.slice(0, 2).sort(), ["GET /v1/credit/user", "GET /v1/credit/user/events"]);
    assert.deepEqual(seen.slice(2), [
      "mcp initialize",
      "mcp notifications/initialized",
      "mcp tools/list",
      "POST /v1/msu/credit/topup",
      "mcp tools/call",
      "GET /v1/credit/user",
    ]);
    // With a cold cache the tools are listed with the cwd token (an argument
    // that may turn out to be the upstream's own picks no token); everything
    // that reads or spends this account's credits uses the project's token.
    const listing = new Set(["mcp initialize", "mcp notifications/initialized", "mcp tools/list"]);
    assert.deepEqual([...new Set(calls.filter((c) => listing.has(label(c))).map(bearer))], ["Bearer tok-cwd"]);
    assert.deepEqual([...new Set(calls.filter((c) => !listing.has(label(c))).map(bearer))], ["Bearer tok-project"]);
  });
});

test("a call cancelled before the top-up is reached sends no top-up request", async () => {
  const dir = verseProject("MSU");
  await withApi(() => json(200, { toppedUp: true }), async (calls) => {
    const ac = new AbortController();
    ac.abort();
    assert.equal(await topupJamCreditBeforeGeneration(dir, TOKEN, ac.signal), null);
    assert.equal(calls.length, 0);
  });
});

test("verse8_credits closes the other read when one fails", async () => {
  let eventsSignal;
  const route = (c) => {
    if (c.url.pathname === "/v1/credit/user") return Promise.reject(new Error("connection reset"));
    eventsSignal = c.signal;
    return new Promise((_, rej) => c.signal?.addEventListener("abort", () => rej(new Error("aborted"))));
  };
  await withApi(route, async () => {
    const r = await runCredits({}, os.tmpdir());
    assert.equal(r.error, "upstream_unreachable");
    assert.equal(eventsSignal?.aborted, true);
  });
});

test("verse8_credits stops reading when the call is cancelled", async () => {
  await withApi((c) => new Promise((_, rej) => c.signal?.addEventListener("abort", () => rej(new Error("aborted")))), async () => {
    const ac = new AbortController();
    const started = Date.now();
    const pending = runCredits({}, os.tmpdir(), ac.signal);
    setTimeout(() => ac.abort(), 20);
    const r = await pending;
    assert.equal(r.error, "upstream_unreachable");
    assert.ok(Date.now() - started < 2000, "returned on cancel, not at the read limit");
  });
});

test("an upstream-owned projectDir picks nothing local: listing and call use the cwd token, no jam check, cwd log bucket", async () => {
  // The value names an MSU project whose token the asset services refuse:
  // if anything local read it, the listing would be refused (unknown_tool),
  // a top-up would be POSTed, or the call would be logged under it.
  const project = verseProject("MSU");
  fs.writeFileSync(path.join(project, ".verse8", "token"), "tok-refused");
  const serverCwd = verseProject(null);
  fs.writeFileSync(path.join(serverCwd, ".verse8", "token"), "tok-cwd");
  const p = platform({
    tools: ["remote_generate"],
    callResult: { content: [{ type: "text", text: "ok" }] },
    topup: { toppedUp: true },
    schema: { type: "object", properties: { projectDir: { type: "string" } } },
  });
  const route = (c) =>
    c.url.host !== "v8-meme-api.verse8.io" && bearer(c) === "Bearer tok-refused" ? new Response("Unauthorized", { status: 401 }) : p.route(c);
  clearLog();
  await withFileTokens(route, async (calls) => {
    await inCwd(serverCwd, async () => {
      // The first call lists the tools (cold cache), the later ones read the cache.
      for (const projectDir of [project, "remote/x", project]) {
        const r = await callTool("remote_generate", { prompt: "x", projectDir });
        assert.equal(r.isError, false, JSON.stringify(r));
      }
    });
    assert.deepEqual(p.forwarded.map((a) => a.projectDir), [project, "remote/x", project]);
    assert.deepEqual([...new Set(calls.map(bearer))], ["Bearer tok-cwd"]);
    assert.ok(calls.some((c) => label(c) === "mcp tools/list"));
    assert.ok(!calls.some((c) => c.url.pathname.endsWith("/credit/topup")), "no jam top-up from an upstream value");
  });
  assert.equal(peekAll(project).length, 0, "not logged under the upstream value");
  assert.equal(peekAll(serverCwd).filter((e) => e.name === "remote_generate").length, 3);
  clearLog();
});

test("a local projectDir is logged under that project, not the server cwd", async () => {
  const project = verseProject(null);
  const serverCwd = verseProject(null);
  const p = platform({ tools: ["sfx_generate"], callResult: { content: [{ type: "text", text: "ok" }] }, topup: {} });
  clearLog();
  await withApi(p.route, () => inCwd(serverCwd, () => callTool("sfx_generate", { prompt: "boom", projectDir: project })));
  assert.deepEqual(peekAll(project).map((e) => e.name), ["sfx_generate"]);
  assert.deepEqual(peekAll(project)[0].input, { prompt: "boom", projectDir: project });
  assert.equal(peekAll(serverCwd).length, 0);
  clearLog();
});

test("an invalid projectDir: with the listing cached nothing is sent; without it only the listing is", async () => {
  const p = platform({ tools: ["sfx_generate"], callResult: { content: [{ type: "text", text: "ok" }] }, topup: { toppedUp: true } });
  await withApi(p.route, async (calls) => {
    for (const cache of ["cold", "warm"]) {
      const before = calls.length;
      const r = await callTool("sfx_generate", { prompt: "boom", projectDir: "./asset" });
      assert.equal(JSON.parse(r.content[0].text).error, "invalid_input", cache);
      const sent = calls.slice(before).map(label);
      assert.deepEqual(sent, cache === "cold" ? ["mcp initialize", "mcp notifications/initialized", "mcp tools/list"] : [], cache);
    }
    assert.deepEqual(p.order, []);
  });
});

test("a proxied call never switches accounts: a token file changed during discovery means the call is not sent (#82)", async () => {
  const project = verseProject(null);
  const tokenFile = path.join(project, ".verse8", "token");
  fs.writeFileSync(tokenFile, "tok-project");
  const p = platform({ tools: ["sfx_generate"], callResult: { content: [{ type: "text", text: "ok" }] }, topup: {} });
  const route = (c) => {
    if (c.url.host !== "v8-meme-api.verse8.io" && JSON.parse(c.body).method === "initialize") fs.writeFileSync(tokenFile, "tok-new");
    return p.route(c);
  };
  await withFileTokens(route, async (calls) => {
    const r = await callTool("sfx_generate", { prompt: "boom", projectDir: project });
    // The token is checked again before the tools/call goes out: it changed, so the call is dropped.
    assert.equal(errorOf(r), "token_changed");
    assert.deepEqual([...new Set(calls.map(bearer))], ["Bearer tok-project"]);
    assert.equal(calls.filter((c) => c.body && JSON.parse(c.body).method === "tools/call").length, 0);
  });
});

test("a rejected project token names its file: on the call, during discovery, and in verse8_credits", async () => {
  const project = verseProject(null);
  const tokenFile = path.join(project, ".verse8", "token");
  fs.writeFileSync(tokenFile, "tok-expired");
  const mcpRoute = (rejectAt) => ({ url, body }) => {
    if (url.host === "v8-meme-api.verse8.io") return json(401, { message: "Unauthorized" });
    const msg = JSON.parse(body);
    if (msg.method === rejectAt) return new Response("Unauthorized", { status: 401 });
    if (msg.method === "initialize") return json(200, { jsonrpc: "2.0", id: msg.id, result: {} });
    if (msg.method === "notifications/initialized") return new Response("", { status: 202 });
    if (msg.method === "tools/list") return json(200, { jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "sfx_generate", inputSchema: { type: "object" } }] } });
    return json(200, { jsonrpc: "2.0", id: msg.id, result: { content: [] } });
  };
  for (const rejectAt of ["tools/call", "initialize", "tools/list"]) {
    await withFileTokens(mcpRoute(rejectAt), async () => {
      const r = await callTool("sfx_generate", { prompt: "boom", projectDir: project });
      assert.equal(r.isError, true);
      const out = JSON.parse(r.content[0].text);
      // A refused discovery cannot tell whether the tool exists: unknown_tool, with the token named.
      assert.equal(out.error, rejectAt === "tools/call" ? "upstream_http_401" : "unknown_tool", rejectAt);
      assert.ok(out.hint.includes(`project token file ${tokenFile}`), `${rejectAt}: ${out.hint}`);
    });
  }
  await withFileTokens(mcpRoute("none"), async () => {
    const r = await runCredits({ projectDir: project }, os.tmpdir());
    assert.equal(r.error, "upstream_error");
    assert.ok(r.hint.includes(`project token file ${tokenFile}`), r.hint);
  });
});

/** Asset services that refuse `refused` tokens while listing; `delayMs` per service host. */
function listingRoute({ refused = new Set(), refusedHosts = new Set(), delayMs = {} }) {
  return async (c) => {
    if (c.url.host === "v8-meme-api.verse8.io") return json(404, {});
    const msg = JSON.parse(c.body);
    await new Promise((r) => setTimeout(r, delayMs[c.url.host] ?? 0));
    if (msg.method === "initialize" && (refused.has(bearer(c)) || refusedHosts.has(c.url.host))) {
      return new Response("Unauthorized", { status: 401 });
    }
    const rpc = (result) => json(200, { jsonrpc: "2.0", id: msg.id, result });
    if (msg.method === "initialize") return rpc({});
    if (msg.method === "notifications/initialized") return new Response("", { status: 202 });
    if (msg.method === "tools/list") return rpc({ tools: [{ name: `${c.url.host.split(".")[0]}_tool`, inputSchema: { type: "object" } }] });
    return rpc({ content: [] });
  };
}

const REFUSED_HINT = /refused the token while listing/;

test("discovery 401 hint: gone once another token fills that service's tool list", async () => {
  const refused = new Set(["Bearer tok-a"]);
  await withApi(listingRoute({ refused }), async () => {
    process.env.VERSE8_ACCESS_TOKEN = "tok-a";
    const first = JSON.parse((await callTool("no_such_generate", {})).content[0].text);
    assert.match(first.hint, REFUSED_HINT);
    process.env.VERSE8_ACCESS_TOKEN = "tok-b";
    assert.doesNotMatch(JSON.parse((await callTool("no_such_generate", {})).content[0].text).hint, REFUSED_HINT);
    // Back to the first token: the service's tools are known now, so the
    // name is simply unknown — no stale "refused" hint.
    process.env.VERSE8_ACCESS_TOKEN = "tok-a";
    assert.doesNotMatch(JSON.parse((await callTool("no_such_generate", {})).content[0].text).hint, REFUSED_HINT);
  });
});

test("discovery 401 hint: one service refusing and another listing keeps the hint, whichever answers last", async () => {
  for (const slow of ["mcp-image-svc.verse8.io", "mcp-audio-svc.verse8.io"]) {
    await withApi(listingRoute({ refusedHosts: new Set(["mcp-image-svc.verse8.io"]), delayMs: { [slow]: 30 } }), async () => {
      process.env.VERSE8_MCP_PROXIES = "image,audio";
      const r = await callTool("no_such_generate", {});
      assert.match(JSON.parse(r.content[0].text).hint, REFUSED_HINT, `slow=${slow}`);
      // The listed service's tool still runs.
      assert.equal((await callTool("mcp-audio-svc_tool", {})).isError, false);
    });
  }
});

test("verse8_credits returns a 401 at once and cancels the other read", async () => {
  let eventsSignal;
  const route = (c) => {
    if (c.url.pathname === "/v1/credit/user") return json(401, { message: "Unauthorized" });
    eventsSignal = c.signal;
    return new Promise((_, rej) => c.signal?.addEventListener("abort", () => rej(new Error("aborted"))));
  };
  await withApi(route, async () => {
    const started = Date.now();
    const r = await runCredits({}, os.tmpdir());
    assert.equal(r.error, "upstream_error");
    assert.equal(r.status, 401);
    assert.match(r.hint, /^GET \/v1\/credit\/user failed: HTTP 401/);
    assert.match(r.hint, /VERSE8_ACCESS_TOKEN/);
    assert.equal(eventsSignal?.aborted, true);
    assert.ok(Date.now() - started < 2000, "did not wait for the read limit");
  });
});

// ── Fifth review ─────────────────────────────────────────────────────────

/**
 * Asset services that refuse `refused` bearer tokens (401 on initialize) and
 * list `tool` with `schema` for every other token.
 */
function refusingRoute({ refused, tool = "sfx_generate", schema = { type: "object" }, topup = { toppedUp: false } }) {
  return (c) => {
    if (c.url.host === "v8-meme-api.verse8.io") return json(200, c.url.pathname.endsWith("/credit/topup") ? topup : { credits: "0" });
    const msg = JSON.parse(c.body);
    if (refused.has(bearer(c))) return new Response("Unauthorized", { status: 401 });
    const rpc = (result) => json(200, { jsonrpc: "2.0", id: msg.id, result });
    if (msg.method === "initialize") return rpc({});
    if (msg.method === "notifications/initialized") return new Response("", { status: 202 });
    if (msg.method === "tools/list") return rpc({ tools: [{ name: tool, inputSchema: schema }] });
    return rpc({ content: [{ type: "text", text: "ok" }] });
  };
}

test("cwd token refused while listing, project token valid: every call lists again with the project's token and runs", async () => {
  const project = verseProject(null);
  fs.writeFileSync(path.join(project, ".verse8", "token"), "tok-project");
  const serverCwd = verseProject(null);
  fs.writeFileSync(path.join(serverCwd, ".verse8", "token"), "tok-cwd-expired");
  await withFileTokens(refusingRoute({ refused: new Set(["Bearer tok-cwd-expired"]) }), async (calls) => {
    await inCwd(serverCwd, async () => {
      for (let i = 0; i < 2; i++) {
        resetProxyCaches(); // each call starts with an empty cache
        const r = await callTool("sfx_generate", { prompt: "boom", projectDir: project });
        assert.equal(r.isError, false, JSON.stringify(r));
      }
    });
    const billed = calls.filter((c) => label(c) === "mcp tools/call");
    assert.equal(billed.length, 2);
    assert.deepEqual([...new Set(billed.map(bearer))], ["Bearer tok-project"]);
  });
});

test("cwd token refused while listing: an upstream-owned projectDir ends exactly as a call without it", async () => {
  const project = verseProject("MSU");
  fs.writeFileSync(path.join(project, ".verse8", "token"), "tok-project");
  const serverCwd = verseProject(null);
  fs.writeFileSync(path.join(serverCwd, ".verse8", "token"), "tok-cwd-expired");
  const route = refusingRoute({
    refused: new Set(["Bearer tok-cwd-expired"]),
    tool: "remote_generate",
    schema: { type: "object", properties: { projectDir: { type: "string" } } },
  });
  await withFileTokens(route, async (calls) => {
    await inCwd(serverCwd, async () => {
      resetProxyCaches();
      const without = JSON.parse((await callTool("remote_generate", { prompt: "x" })).content[0].text);
      resetProxyCaches();
      const withValue = JSON.parse((await callTool("remote_generate", { prompt: "x", projectDir: project })).content[0].text);
      assert.equal(withValue.error, "unknown_tool");
      assert.deepEqual(withValue, without);
      assert.match(withValue.hint, /refused the token while listing/);
    });
    assert.ok(!calls.some((c) => label(c) === "mcp tools/call"), "nothing sent with any token");
    assert.ok(!calls.some((c) => c.url.pathname.endsWith("/credit/topup")), "no jam top-up");
  });
});

test("cwd and project tokens both refused while listing: the hint names both", async () => {
  const project = verseProject(null);
  const projectTokenFile = path.join(project, ".verse8", "token");
  fs.writeFileSync(projectTokenFile, "tok-project-expired");
  const serverCwd = verseProject(null);
  const cwdTokenFile = path.join(serverCwd, ".verse8", "token");
  fs.writeFileSync(cwdTokenFile, "tok-cwd-expired");
  await withFileTokens(refusingRoute({ refused: new Set(["Bearer tok-cwd-expired", "Bearer tok-project-expired"]) }), async () => {
    await inCwd(serverCwd, async () => {
      const out = JSON.parse((await callTool("sfx_generate", { prompt: "boom", projectDir: project })).content[0].text);
      assert.equal(out.error, "unknown_tool");
      assert.ok(out.hint.includes(cwdTokenFile), out.hint);
      assert.ok(out.hint.includes(projectTokenFile), out.hint);
    });
  });
});

test("with an upstream-owned schema cached and no cwd token, not_logged_in is logged under the cwd", async () => {
  const project = verseProject(null);
  fs.writeFileSync(path.join(project, ".verse8", "token"), "tok-project");
  const serverCwd = verseProject(null);
  const route = refusingRoute({ refused: new Set(), tool: "remote_generate", schema: { type: "object", properties: { projectDir: { type: "string" } } } });
  clearLog();
  await withFileTokens(route, async () => {
    await inCwd(serverCwd, async () => {
      process.env.VERSE8_ACCESS_TOKEN = "tok-env"; // fills the cache
      await callTool("remote_generate", { prompt: "x" });
      delete process.env.VERSE8_ACCESS_TOKEN;
      clearLog();
      const out = JSON.parse((await callTool("remote_generate", { prompt: "x", projectDir: project })).content[0].text);
      assert.equal(out.error, "not_logged_in");
    });
  });
  assert.equal(peekAll(project).length, 0, "not under the upstream value");
  assert.deepEqual(peekAll(serverCwd).map((e) => e.status), ["error"]);
  clearLog();
});

test("discovery 401 hint: dropped when the same service later fails that token another way (503, network error)", async () => {
  for (const later of ["503", "throw"]) {
    let answer = "401";
    const route = (c) => {
      if (c.url.host === "v8-meme-api.verse8.io") return json(404, {});
      if (answer === "throw") return Promise.reject(new TypeError("fetch failed"));
      return new Response("nope", { status: Number(answer) });
    };
    await withApi(route, async () => {
      assert.match(JSON.parse((await callTool("sfx_generate", {})).content[0].text).hint, REFUSED_HINT, later);
      answer = later;
      assert.doesNotMatch(JSON.parse((await callTool("sfx_generate", {})).content[0].text).hint, REFUSED_HINT, later);
    });
  }
});

test("a call never takes over another token's discovery in flight", async () => {
  const a = verseProject(null);
  fs.writeFileSync(path.join(a, ".verse8", "token"), "tok-a-refused");
  const b = verseProject(null);
  fs.writeFileSync(path.join(b, ".verse8", "token"), "tok-b");
  const inner = refusingRoute({ refused: new Set(["Bearer tok-a-refused"]) });
  const route = async (c) => {
    if (bearer(c) === "Bearer tok-a-refused") await new Promise((r) => setTimeout(r, 40));
    return inner(c);
  };
  await withFileTokens(route, async () => {
    // The server cwd (this repo) has no token here, so each call lists with its project's token.
    const [ra, rb] = await Promise.all([
      callTool("sfx_generate", { prompt: "a", projectDir: a }),
      new Promise((r) => setTimeout(r, 5)).then(() => callTool("sfx_generate", { prompt: "b", projectDir: b })),
    ]);
    // A's own listing is refused, but B filled the cache meanwhile: A finds
    // the tool (rule 3) and its call is refused with A's own token.
    assert.equal(JSON.parse(ra.content[0].text).error, "upstream_http_401");
    assert.equal(rb.isError, false, JSON.stringify(rb));
  });
});

/** A 200 whose body stalls until the request is aborted, then fails to read. */
function stalled200(c) {
  const body = new ReadableStream({
    start(controller) {
      c.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
}

test("verse8_credits: a thrown read is reported, not the 200 our abort cut off", async () => {
  const route = (c) =>
    c.url.pathname === "/v1/credit/user"
      ? new Promise((_, rej) => setTimeout(() => rej(new TypeError("connection reset")), 20))
      : stalled200(c);
  await withApi(route, async () => {
    const r = await runCredits({}, os.tmpdir());
    assert.equal(r.error, "upstream_unreachable", JSON.stringify(r));
    assert.match(r.hint, /connection reset/);
  });
});

test("verse8_credits: the events read failing first is reported, not the balance read's AbortError", async () => {
  const route = (c) =>
    c.url.pathname === "/v1/credit/user/events"
      ? Promise.reject(new TypeError("connection reset"))
      : new Promise((_, rej) => c.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
  await withApi(route, async () => {
    const r = await runCredits({}, os.tmpdir());
    assert.equal(r.error, "upstream_unreachable");
    assert.match(r.hint, /connection reset/);
    assert.doesNotMatch(r.hint, /aborted/i);
  });
});

test("verse8_credits: a failing events read is reported with its route and status", async () => {
  await withApi(({ url }) => (url.pathname === "/v1/credit/user" ? json(200, { credits: "1000000000" }) : json(500, { message: "boom" })), async () => {
    const r = await runCredits({}, os.tmpdir());
    assert.equal(r.error, "upstream_error");
    assert.equal(r.status, 500);
    assert.match(r.hint, /^GET \/v1\/credit\/user\/events failed: HTTP 500/);
  });
});

test("verse8_credits: a 200 cut off by the read limit is a timeout, not an error answer", async () => {
  const saved = { ...CREDIT_HOOK_TIMEOUTS };
  CREDIT_HOOK_TIMEOUTS.readMs = 50;
  try {
    await withApi(stalled200, async () => {
      const r = await runCredits({}, os.tmpdir());
      assert.equal(r.error, "upstream_unreachable", JSON.stringify(r));
    });
  } finally {
    Object.assign(CREDIT_HOOK_TIMEOUTS, saved);
  }
});

test("cancelling through the server stops verse8_credits and the shortfall balance read", async () => {
  const hang = (c) => new Promise((_, rej) => c.signal?.addEventListener("abort", () => rej(new Error("aborted"))));
  await withApi(hang, async () => {
    const ac = new AbortController();
    const started = Date.now();
    const pending = callTool("verse8_credits", { projectDir: os.tmpdir() }, { signal: ac.signal });
    setTimeout(() => ac.abort(), 20);
    const r = await pending;
    assert.equal(JSON.parse(r.content[0].text).error, "upstream_unreachable");
    assert.ok(Date.now() - started < 2000, "verse8_credits returned on cancel");
  });

  const dir = verseProject(null);
  const p = platform({ tools: ["sfx_generate"], callResult: { content: [{ type: "text", text: "Insufficient credits" }], isError: true }, topup: {} });
  const ac = new AbortController();
  // The generation fails for lack of credits; the call is cancelled while the balance is read.
  const route = (c) => {
    if (c.url.pathname === "/v1/credit/user") {
      setTimeout(() => ac.abort(), 20);
      return hang(c);
    }
    return p.route(c);
  };
  await withApi(route, async () => {
    const started = Date.now();
    const r = await callTool("sfx_generate", { prompt: "boom", projectDir: dir }, { signal: ac.signal });
    assert.ok(Date.now() - started < 2000, "the shortfall read stopped on cancel");
    assert.match(r.content.at(-1).text, /^Not enough Verse8 credits\. Add credits/);
  });
});

// ── Sixth review: the listing-state rules (applyListing), with concurrent
//    calls under two tokens in both orders ─────────────────────────────────

/**
 * Asset service mock. `answer(token, method)` returns "ok" (list the tool),
 * "401", "503", "rpc-error" (200 with a JSON-RPC error instead of tools) or
 * "throw"; `hold(token)` is awaited before answering, so a test releases a
 * token's answers explicitly instead of relying on timers. `tools(token)`
 * names the listed tools (default: `tool`).
 */
function scriptedService({ answer, hold = () => null, tool = "sfx_generate", tools, schema = { type: "object" } }) {
  return async (c) => {
    if (c.url.host === "v8-meme-api.verse8.io") return json(200, c.url.pathname.endsWith("/credit/topup") ? { toppedUp: false } : { credits: "0" });
    const msg = JSON.parse(c.body);
    const token = bearer(c).replace(/^Bearer /, "");
    await hold(token, msg.method);
    const rpc = (result) => json(200, { jsonrpc: "2.0", id: msg.id, result });
    if (msg.method === "notifications/initialized") return new Response("", { status: 202 });
    const a = answer(token, msg.method);
    if (a === "throw") throw new TypeError("fetch failed");
    if (a === "401" || a === "503") return new Response("no", { status: Number(a) });
    if (msg.method === "initialize") return rpc({});
    if (msg.method === "tools/list") {
      if (a === "rpc-error") return json(200, { jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "internal" } });
      return rpc({ tools: (tools ? tools(token) : [tool]).map((name) => ({ name, inputSchema: schema })) });
    }
    return rpc({ content: [{ type: "text", text: `ran as ${token}` }] });
  };
}

/** A promise with its resolve function, to release held answers. */
function gate() {
  let open;
  const promise = new Promise((r) => (open = r));
  return { promise, open };
}

/** Two project folders whose token files hold `tokA` / `tokB` (no cwd token). */
function twoProjects(tokA, tokB) {
  const a = verseProject(null);
  fs.writeFileSync(path.join(a, ".verse8", "token"), tokA);
  const b = verseProject(null);
  fs.writeFileSync(path.join(b, ".verse8", "token"), tokB);
  return { a, b };
}

const errorOf = (r) => (r.isError ? JSON.parse(r.content[0].text).error : "ok");

for (const order of ["good first", "bad first"]) {
  for (const bad of ["401", "503", "rpc-error", "throw"]) {
    test(`listing rules, two tokens (${order}, other token's listing: ${bad}): a good list is never wiped, both calls see it`, async () => {
      const { a, b } = twoProjects("tok-good", "tok-bad");
      // The later token's answers are held until the earlier token's call has
      // finished: "good first" holds the bad token, "bad first" the good one.
      const later = gate();
      const heldToken = order === "good first" ? "tok-bad" : "tok-good";
      const hold = (token) => (token === heldToken ? later.promise : null);
      const answer = (token, method) => (token === "tok-bad" && (method !== "tools/call" || bad === "401") ? (bad === "rpc-error" && method === "initialize" ? "ok" : bad) : "ok");
      await withFileTokens(scriptedService({ answer, hold }), async () => {
        const pa = callTool("sfx_generate", { prompt: "a", projectDir: a });
        const pb = callTool("sfx_generate", { prompt: "b", projectDir: b });
        (order === "good first" ? pa : pb).then(later.open);
        const [ra, rb] = await Promise.all([pa, pb]);
        assert.equal(errorOf(ra), "ok", JSON.stringify(ra));
        // Rule 3: when the good list is already cached as the bad listing
        // ends, the bad token's call finds the tool (and runs with its own
        // token). Ending first, before any list exists, it has nothing to find.
        const expected = order === "bad first" ? "unknown_tool" : bad === "401" ? "upstream_http_401" : "ok";
        assert.equal(errorOf(rb), expected, JSON.stringify(rb));
        // Rules 1–2: the cache still lists the tool for a third call.
        const rc = await callTool("sfx_generate", { prompt: "c", projectDir: a });
        assert.equal(errorOf(rc), "ok");
      });
    });
  }
}

test("listing rules: a 200 with a JSON-RPC error instead of tools is never cached as an empty list", async () => {
  let broken = true;
  const answer = (_t, method) => (broken && method === "tools/list" ? "rpc-error" : "ok");
  await withApi(scriptedService({ answer }), async () => {
    assert.equal(errorOf(await callTool("sfx_generate", {})), "unknown_tool");
    broken = false;
    // Not cached as []: the next call lists again and finds the tool.
    assert.equal(errorOf(await callTool("sfx_generate", {})), "ok");
  });
});

test("an upstream-owned projectDir's probe changes no shared state: later calls are unaffected", async () => {
  const project = verseProject("MSU");
  fs.writeFileSync(path.join(project, ".verse8", "token"), "tok-project");
  const serverCwd = verseProject(null);
  fs.writeFileSync(path.join(serverCwd, ".verse8", "token"), "tok-cwd-expired");
  const answer = (token) => (token === "tok-cwd-expired" ? "401" : "ok");
  const route = scriptedService({ answer, tool: "remote_generate", schema: { type: "object", properties: { projectDir: { type: "string" } } } });
  await withFileTokens(route, async (calls) => {
    await inCwd(serverCwd, async () => {
      const first = JSON.parse((await callTool("remote_generate", { prompt: "x", projectDir: project })).content[0].text);
      assert.equal(first.error, "unknown_tool");
      // The probe was dropped: the cache is still empty and the cwd refusal stands.
      const later = JSON.parse((await callTool("remote_generate", { prompt: "y" })).content[0].text);
      assert.equal(later.error, "unknown_tool");
      assert.match(later.hint, /refused the token while listing/);
    });
    assert.ok(!calls.some((c) => c.url.host !== "v8-meme-api.verse8.io" && JSON.parse(c.body).method === "tools/call"), "no tools/call");
    assert.ok(!calls.some((c) => c.url.pathname.endsWith("/credit/topup")), "no top-up");
  });
});

test("no second listing when the projectDir's token is the cwd's (e.g. VERSE8_ACCESS_TOKEN)", async () => {
  const project = verseProject(null);
  await withApi(scriptedService({ answer: () => "401" }), async (calls) => {
    // withApi sets VERSE8_ACCESS_TOKEN: cwd and projectDir resolve to the same token.
    const out = JSON.parse((await callTool("sfx_generate", { prompt: "x", projectDir: project })).content[0].text);
    assert.equal(out.error, "unknown_tool");
    assert.equal(calls.filter((c) => label(c) === "mcp initialize").length, 1, "listed once");
  });
});

test("not_logged_in for a local projectDir known from the cached schema is logged under that project", async () => {
  const project = verseProject(null);
  const serverCwd = verseProject(null);
  await withFileTokens(scriptedService({ answer: () => "ok" }), async () => {
    await inCwd(serverCwd, async () => {
      process.env.VERSE8_ACCESS_TOKEN = "tok-env"; // fills the cache
      await callTool("sfx_generate", { prompt: "x" });
      delete process.env.VERSE8_ACCESS_TOKEN;
      clearLog();
      const out = JSON.parse((await callTool("sfx_generate", { prompt: "y", projectDir: project })).content[0].text);
      assert.equal(out.error, "not_logged_in");
    });
  });
  assert.deepEqual(peekAll(project).map((e) => e.status), ["error"]);
  assert.equal(peekAll(serverCwd).length, 0);
});

test("verse8_credits: a 401 decides when its headers arrive, even if the other read throws before its body ends", async () => {
  const route = (c) => {
    if (c.url.pathname === "/v1/credit/user") {
      // The body honours its request's cancel: a shared cancel switch would
      // cut it off and the hint would lose "Unauthorized".
      const body = new ReadableStream({
        start(controller) {
          const timer = setTimeout(() => {
            controller.enqueue(new TextEncoder().encode('{"message":"Unauthorized"}'));
            controller.close();
          }, 40);
          c.signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            controller.error(new DOMException("aborted", "AbortError"));
          });
        },
      });
      return new Response(body, { status: 401 });
    }
    return new Promise((_, rej) => setTimeout(() => rej(new TypeError("connection reset")), 10));
  };
  await withApi(route, async () => {
    const r = await runCredits({}, os.tmpdir());
    assert.equal(r.error, "upstream_error", JSON.stringify(r));
    assert.equal(r.status, 401);
    assert.match(r.hint, /VERSE8_ACCESS_TOKEN/);
    assert.match(r.hint, /Unauthorized/, "its own body is still read");
  });
});

test("a 2xx without `credits` (or without `events`) is an error, never a $0.00 balance or no charges", async () => {
  for (const [balance, events, route] of [
    [{ id: "u1" }, { events: [] }, "/v1/credit/user"],
    [{ credits: "1000000000" }, { total: 0 }, "/v1/credit/user/events"],
  ]) {
    await withApi(({ url }) => json(200, url.pathname === "/v1/credit/user" ? balance : events), async () => {
      const r = await runCredits({}, os.tmpdir());
      assert.equal(r.error, "upstream_error", JSON.stringify(r));
      assert.ok(r.hint.startsWith(`GET ${route} failed: HTTP 200`), r.hint);
    });
  }
  await withApi(() => json(200, { id: "u1" }), async () => {
    const note = await creditShortfallNote(402, "", TOKEN);
    assert.match(note, /^Not enough Verse8 credits\. Add credits/, "no balance rather than $0.00");
  });
});

// ── Seventh review ───────────────────────────────────────────────────────

test("listing rule 1: a cache already there is kept when another token's different good listing ends later", async () => {
  const { a, b } = twoProjects("tok-a", "tok-b");
  const later = gate();
  const hold = (token) => (token === "tok-b" ? later.promise : null);
  const tools = (token) => (token === "tok-a" ? ["a_generate"] : ["b_generate"]);
  await withFileTokens(scriptedService({ answer: () => "ok", hold, tools }), async () => {
    const pa = callTool("a_generate", { prompt: "a", projectDir: a });
    const pb = callTool("b_generate", { prompt: "b", projectDir: b });
    pa.then(later.open);
    const [ra, rb] = await Promise.all([pa, pb]);
    assert.equal(errorOf(ra), "ok");
    // B's own list arrived second: A's cached list stays, so b_generate is not in it.
    assert.equal(errorOf(rb), "unknown_tool");
    assert.equal(errorOf(await callTool("a_generate", { prompt: "again", projectDir: b })), "ok");
  });
});

test("several services: a call that waited for a slower service sees the cache another call filled meanwhile", async () => {
  const { a, b } = twoProjects("tok-a", "tok-b");
  const later = gate();
  const route = async (c) => {
    if (c.url.host === "v8-meme-api.verse8.io") return json(200, { toppedUp: false });
    const msg = JSON.parse(c.body);
    const token = bearer(c).replace(/^Bearer /, "");
    const image = c.url.host === "mcp-image-svc.verse8.io";
    // tok-a: the image service fails at once; the audio service is held until tok-b's call is done.
    if (token === "tok-a" && image) return new Response("busy", { status: 503 });
    if (token === "tok-a") await later.promise;
    const rpc = (result) => json(200, { jsonrpc: "2.0", id: msg.id, result });
    if (msg.method === "initialize") return rpc({});
    if (msg.method === "notifications/initialized") return new Response("", { status: 202 });
    if (msg.method === "tools/list") return rpc({ tools: [{ name: image ? "sfx_generate" : "music_generate", inputSchema: { type: "object" } }] });
    return rpc({ content: [{ type: "text", text: "ok" }] });
  };
  await withFileTokens(route, async () => {
    process.env.VERSE8_MCP_PROXIES = "image,audio";
    const pa = callTool("sfx_generate", { prompt: "a", projectDir: a });
    const rb = await callTool("sfx_generate", { prompt: "b", projectDir: b });
    assert.equal(errorOf(rb), "ok");
    later.open();
    // Found from the cache tok-b filled; the call itself runs with tok-a (503 there).
    assert.equal(errorOf(await pa), "upstream_http_503");
  });
});

test("a tool list with a non-object or nameless item is not a listing; built-in tools still list", async () => {
  let broken = true;
  const route = (c) => {
    if (c.url.host === "v8-meme-api.verse8.io") return json(404, {});
    const msg = JSON.parse(c.body);
    const rpc = (result) => json(200, { jsonrpc: "2.0", id: msg.id, result });
    if (msg.method === "initialize") return rpc({});
    if (msg.method === "notifications/initialized") return new Response("", { status: 202 });
    if (msg.method === "tools/list") return rpc({ tools: broken ? [null, { inputSchema: {} }, { name: "sfx_generate", inputSchema: {} }] : [{ name: "sfx_generate", inputSchema: {} }] });
    return rpc({ content: [{ type: "text", text: "ok" }] });
  };
  await withApi(route, async () => {
    const { tools } = await createServer()._requestHandlers.get("tools/list")({ method: "tools/list", params: {} }, {});
    assert.ok(tools.some((t) => t.name === "verse8_credits"));
    assert.ok(!tools.some((t) => t.name === "sfx_generate"), "the broken list is not used");
    assert.equal(errorOf(await callTool("sfx_generate", {})), "unknown_tool");
    broken = false;
    assert.equal(errorOf(await callTool("sfx_generate", {})), "ok", "not cached: listed again");
  });
});

test("a numeric `credits` that cannot be shown exactly (1e21) is an error, never balanceUsd null", async () => {
  await withApi(({ url }) => json(200, url.pathname === "/v1/credit/user" ? { credits: 1e21 } : { events: [] }), async () => {
    const r = await runCredits({}, os.tmpdir());
    assert.equal(r.error, "upstream_error", JSON.stringify(r));
  });
});

test("after a reset, an older top-up finishing does not drop the newer top-up's entry", async () => {
  const dir = verseProject("MSU");
  const first = gate();
  let posts = 0;
  const route = async (c) => {
    if (!c.url.pathname.endsWith("/credit/topup")) return json(404, {});
    posts += 1;
    if (posts === 1) await first.promise;
    else await new Promise((r) => c.signal?.addEventListener("abort", r));
    return json(200, { toppedUp: false });
  };
  const saved = { ...CREDIT_HOOK_TIMEOUTS };
  CREDIT_HOOK_TIMEOUTS.topupMs = 2000; // the newer request ends at this limit, not at test end
  await withApi(route, async () => {
    const older = topupJamCreditBeforeGeneration(dir, TOKEN);
    await new Promise((r) => setImmediate(r));
    _resetCreditStateForTests();
    const ac = new AbortController();
    const newer = topupJamCreditBeforeGeneration(dir, TOKEN, ac.signal);
    await new Promise((r) => setImmediate(r));
    first.open();
    await older;
    // The newer request is still in flight: a third call joins it instead of POSTing again.
    const third = topupJamCreditBeforeGeneration(dir, TOKEN, ac.signal);
    await new Promise((r) => setImmediate(r));
    assert.equal(posts, 2);
    ac.abort();
    await Promise.all([newer, third]);
  });
  Object.assign(CREDIT_HOOK_TIMEOUTS, saved);
});

// ── Issue #82 ────────────────────────────────────────────────────────────

/**
 * A jam project whose token file holds "tok-before" and a route whose credit
 * top-up is held: `whileWaiting(dir)` runs while the generation call waits
 * on it (after the call has listed and matched its tool), then it is released.
 * `lookup(c)` may answer the asset service's requests sent after that point.
 */
async function duringTopup(whileWaiting, { lookup, extra } = {}) {
  const dir = verseProject("MSU");
  fs.writeFileSync(path.join(dir, ".verse8", "token"), "tok-before");
  const topupSeen = gate();
  const release = gate();
  let released = false;
  const service = scriptedService({ answer: () => "ok" });
  const route = async (c) => {
    if (c.url.host === "v8-meme-api.verse8.io" && c.url.pathname.endsWith("/credit/topup")) {
      topupSeen.open();
      await release.promise;
      return json(200, { toppedUp: false });
    }
    if (released && lookup) {
      const answered = await lookup(c);
      if (answered) return answered;
    }
    return service(c);
  };
  return withFileTokens(route, async (calls) => {
    const p = callTool("sfx_generate", { prompt: "a", projectDir: dir }, extra);
    await topupSeen.promise;
    await whileWaiting(dir);
    released = true;
    release.open();
    const r = await p;
    const sentCalls = calls.filter((c) => c.body && JSON.parse(c.body).method === "tools/call");
    return { r, sentCalls };
  });
}

/** The tests below wait on gates: a regression fails after this instead of hanging the run. */
const GATED = { timeout: 5000 };

test("a re-login with another account while the jam top-up waits: the paid call picked for the previous token is not sent", GATED, async () => {
  const { r, sentCalls } = await duringTopup((dir) => {
    fs.writeFileSync(path.join(dir, ".verse8", "token"), "tok-after");
    resetProxyCaches(); // what verse8_login does
  });
  assert.equal(errorOf(r), "token_changed");
  assert.equal(sentCalls.length, 0);
});

test("a re-login while the top-up waits, then a listing with the new token refills the tool's owner: the old token's call is still not sent", GATED, async () => {
  const { r, sentCalls } = await duringTopup(async (dir) => {
    fs.writeFileSync(path.join(dir, ".verse8", "token"), "tok-after");
    resetProxyCaches();
    await discoverAllProxiedTools("tok-after"); // e.g. the host's tools/list after the login
  });
  assert.equal(errorOf(r), "token_changed");
  assert.equal(sentCalls.length, 0);
});

test("a cache reset with the same token while the top-up waits: the call still runs, once, on a listing of its own", GATED, async () => {
  const { r, sentCalls } = await duringTopup(() => resetProxyCaches());
  assert.equal(errorOf(r), "ok");
  assert.equal(r.content[0].text, "ran as tok-before");
  assert.equal(sentCalls.length, 1);
});

test("a host cancellation during the lookup after a reset: call_cancelled, no tools/call sent", GATED, async () => {
  const ac = new AbortController();
  const { r, sentCalls } = await duringTopup(() => resetProxyCaches(), {
    extra: { signal: ac.signal },
    // The host cancels once the lookup's initialize is out; it fails as fetch does.
    lookup: (c) => {
      if (JSON.parse(c.body).method !== "initialize") return null;
      const failed = new Promise((_, reject) =>
        c.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
      );
      ac.abort();
      return failed;
    },
  });
  assert.equal(errorOf(r), "call_cancelled");
  assert.equal(sentCalls.length, 0);
});

/**
 * A jam project whose token file holds "tok-before"; the listing with that
 * token is held until `whileListing(dir)` has run (it answers 503 when
 * `oldListingFails`). Returns the call's result, the top-ups and tools/calls sent.
 */
async function duringListing(whileListing, { oldListingFails = false } = {}) {
  const dir = verseProject("MSU");
  fs.writeFileSync(path.join(dir, ".verse8", "token"), "tok-before");
  const listingSeen = gate();
  const release = gate();
  const service = scriptedService({
    answer: (token, method) => (oldListingFails && token === "tok-before" && method === "initialize" ? "503" : "ok"),
  });
  const route = async (c) => {
    if (c.url.host !== "v8-meme-api.verse8.io" && JSON.parse(c.body).method === "initialize" && bearer(c) === "Bearer tok-before") {
      listingSeen.open();
      await release.promise;
    }
    return service(c);
  };
  return withFileTokens(route, async (calls) => {
    const p = callTool("sfx_generate", { prompt: "a", projectDir: dir });
    await listingSeen.promise;
    await whileListing(dir);
    release.open();
    const r = await p;
    const topups = calls.filter((c) => c.url.pathname.endsWith("/credit/topup"));
    const sentCalls = calls.filter((c) => c.body && JSON.parse(c.body).method === "tools/call");
    return { r, topups, sentCalls };
  });
}

test("a re-login while the call is still listing: neither the jam top-up nor the call goes out for the previous login", GATED, async () => {
  const { r, topups, sentCalls } = await duringListing((dir) => {
    fs.writeFileSync(path.join(dir, ".verse8", "token"), "tok-after");
    resetProxyCaches();
  });
  assert.equal(errorOf(r), "token_changed");
  assert.deepEqual([topups.length, sentCalls.length], [0, 0]);
});

test("a re-login while the call is listing, the old listing then fails: the new login's cache is not borrowed, no top-up", GATED, async () => {
  const { r, topups, sentCalls } = await duringListing(
    async (dir) => {
      fs.writeFileSync(path.join(dir, ".verse8", "token"), "tok-after");
      resetProxyCaches();
      await discoverAllProxiedTools("tok-after"); // the new login fills the cache
    },
    { oldListingFails: true },
  );
  assert.equal(errorOf(r), "unknown_tool", "the old token found no tools of its own");
  assert.deepEqual([topups.length, sentCalls.length], [0, 0]);
});

test("a listing that fails (503, not 401) ends unknown_tool with a hint that calling again may work", async () => {
  await withApi(scriptedService({ answer: () => "503" }), async () => {
    const r = await callTool("sfx_generate", {});
    assert.equal(errorOf(r), "unknown_tool");
    assert.match(JSON.parse(r.content[0].text).hint, /could not be listed just now; calling again may work/);
  });
});
