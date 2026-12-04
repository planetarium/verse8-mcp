// Asset tool listings that overlap a cache reset (re-login) or evict: a
// listing writes only to the state record it started on. Runs against dist/
// with globalThis.fetch stubbed; held answers are released by hand, not by
// timers (issue #82).

import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import {
  cachedProxiedTool,
  callProxiedTool,
  discoverAllProxiedTools,
  discoveryRejectedToken,
  probeProxiedTools,
  resetProxyCaches,
} from "../../dist/proxy/forward.js";

const TOKEN = "tok-race";
const IMAGE = "mcp-image-svc.verse8.io";
const AUDIO = "mcp-audio-svc.verse8.io";

/** A promise with its resolve function. */
function gate() {
  let open;
  const promise = new Promise((r) => (open = r));
  return { promise, open };
}

/**
 * Asset services. Every initialize opens session `s<n>` (n counts from 1
 * across services; `opener[n]` is the token that opened it); a request
 * without a session is session 0. Each request `req` = { host, method,
 * session, token, name }:
 *  - `seen(req)` runs as it arrives, then `hold(req)` is awaited;
 *  - `answer(req)` may return "401", "503", "throw" or "expired" (a tools/call
 *    answered "session expired");
 *  - a listing lists `tools(req)` (default `s<n>_generate`);
 *  - a call answers "<name> on s<n>".
 */
function services({ seen = () => {}, hold = () => null, answer = () => null, tools } = {}) {
  let inits = 0;
  const calls = [];
  const opener = {};
  const route = async (url, init = {}) => {
    const msg = JSON.parse(init.body);
    const headers = new Headers(init.headers);
    const token = headers.get("authorization").replace(/^Bearer /, "");
    const session = msg.method === "initialize" ? ++inits : Number((headers.get("mcp-session-id") ?? "s0").slice(1));
    if (msg.method === "initialize") opener[session] = token;
    const req = { host: new URL(String(url)).host, method: msg.method, session, token, name: msg.params?.name };
    calls.push(req);
    seen(req);
    await hold(req);
    const reply = (status, body, sid) =>
      new Response(body === undefined ? "" : JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...(sid ? { "mcp-session-id": sid } : {}) },
      });
    const rpc = (result) => reply(200, { jsonrpc: "2.0", id: msg.id, result });
    const a = answer(req);
    if (a === "throw") throw new TypeError("fetch failed");
    if (a === "401" || a === "503") return reply(Number(a), {});
    if (a === "expired") return reply(404, { jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "No valid session ID provided" } });
    if (msg.method === "initialize") return reply(200, { jsonrpc: "2.0", id: msg.id, result: {} }, `s${session}`);
    if (msg.method === "notifications/initialized") return reply(202);
    if (msg.method === "tools/list") {
      const names = tools ? tools(req) : [`s${session}_generate`];
      return rpc({ tools: names.map((name) => ({ name, inputSchema: { type: "object" } })) });
    }
    return rpc({ content: [{ type: "text", text: `${msg.params.name} on s${session}` }] });
  };
  return { route, calls, opener };
}

/** Opens `g` once a request matching `pred` arrives. */
const when = (pred, g) => (req) => {
  if (pred(req)) g.open();
};

let saved;
beforeEach(() => {
  saved = { fetch: globalThis.fetch, env: { ...process.env } };
  for (const k of Object.keys(process.env)) if (k.startsWith("VERSE8_")) delete process.env[k];
  process.env.VERSE8_MCP_PROXIES = "image";
  resetProxyCaches();
});
afterEach(() => {
  globalThis.fetch = saved.fetch;
  for (const k of Object.keys(process.env)) if (!(k in saved.env)) delete process.env[k];
  Object.assign(process.env, saved.env);
  resetProxyCaches();
});

const ranOn = (r) => (r.ok ? r.result.content[0].text : r.error);
const listOn = (n) => (req) => req.method === "tools/list" && req.session === n;

test("a listing started before a reset and ending first does not keep the listing started after it out", async () => {
  const holdOld = gate();
  const holdNew = gate();
  const oldListing = gate();
  const newListing = gate();
  const svc = services({
    seen: (req) => {
      when(listOn(1), oldListing)(req);
      when(listOn(2), newListing)(req);
    },
    hold: (req) => (listOn(1)(req) ? holdOld.promise : listOn(2)(req) ? holdNew.promise : null),
  });
  globalThis.fetch = svc.route;

  const before = discoverAllProxiedTools(TOKEN);
  await oldListing.promise;
  resetProxyCaches(); // e.g. a re-login
  const after = discoverAllProxiedTools(TOKEN);
  await newListing.promise;
  holdOld.open();
  // The older caller still gets its own answer (not an empty list).
  assert.deepEqual((await before).map((t) => t.name), ["s1_generate"]);
  holdNew.open();
  assert.deepEqual((await after).map((t) => t.name), ["s2_generate"]);

  assert.ok(cachedProxiedTool("s2_generate"), "the newer listing is the cache");
  assert.equal(ranOn(await callProxiedTool("s2_generate", {}, TOKEN)), "s2_generate on s2", "the newer session is used");
  // The older listing owns no tool name: its name is not routed to the new session.
  assert.equal(ranOn(await callProxiedTool("s1_generate", {}, TOKEN)), "unknown_tool");
});

test("within one state record the first good listing is still kept", async () => {
  const holdSecond = gate();
  const svc = services({ hold: (req) => (listOn(2)(req) ? holdSecond.promise : null) });
  globalThis.fetch = svc.route;
  const first = discoverAllProxiedTools(TOKEN);
  const second = discoverAllProxiedTools("tok-other"); // another token: its own listing
  assert.deepEqual((await first).map((t) => t.name), ["s1_generate"]);
  holdSecond.open();
  assert.deepEqual((await second).map((t) => t.name), ["s1_generate"], "the cache answers");
  assert.equal(cachedProxiedTool("s2_generate"), undefined);
});

test("a 401 from before a reset arriving after it records no refusal on the new state", async () => {
  const holdOld = gate();
  const oldInit = gate();
  const svc = services({
    seen: when((req) => req.method === "initialize", oldInit),
    hold: (req) => (req.method === "initialize" && req.session === 1 ? holdOld.promise : null),
    answer: (req) => (req.method === "initialize" && req.session === 1 ? "401" : null),
  });
  globalThis.fetch = svc.route;

  const before = discoverAllProxiedTools(TOKEN);
  await oldInit.promise;
  resetProxyCaches();
  holdOld.open();
  assert.deepEqual(await before, []);
  assert.equal(discoveryRejectedToken(TOKEN), false, "the refusal belongs to the dropped state");
});

test("probe.commit() of a probe started before a reset writes neither the new state nor the tool owners", async () => {
  const holdOld = gate();
  const oldListing = gate();
  const svc = services({ seen: when(listOn(1), oldListing), hold: (req) => (listOn(1)(req) ? holdOld.promise : null) });
  globalThis.fetch = svc.route;

  const probing = probeProxiedTools(TOKEN);
  await oldListing.promise;
  resetProxyCaches();
  holdOld.open();
  const probe = await probing;
  assert.deepEqual(probe.tools.map((t) => t.name), ["s1_generate"]);
  probe.commit();
  assert.equal(cachedProxiedTool("s1_generate"), undefined, "the dropped probe filled no cache");

  // The next listing is a fresh one on a new session.
  assert.deepEqual((await discoverAllProxiedTools(TOKEN)).map((t) => t.name), ["s2_generate"]);
  assert.equal(ranOn(await callProxiedTool("s2_generate", {}, TOKEN)), "s2_generate on s2");
  // The probe's name has no owner, so it is not sent on the new session.
  assert.equal(ranOn(await callProxiedTool("s1_generate", {}, TOKEN)), "unknown_tool");
});

test("a reset while a call waits (e.g. for a jam top-up) runs the call on a listing of its own, not unknown_tool", async () => {
  const svc = services({ tools: () => ["sfx_generate"] });
  globalThis.fetch = svc.route;

  assert.deepEqual((await discoverAllProxiedTools(TOKEN)).map((t) => t.name), ["sfx_generate"]);
  resetProxyCaches(); // between the listing and the call
  assert.equal(ranOn(await callProxiedTool("sfx_generate", {}, TOKEN)), "sfx_generate on s2");
  assert.equal(cachedProxiedTool("sfx_generate"), undefined, "that listing answered the call only");

  // With the service cached, an unknown name sends nothing more.
  await discoverAllProxiedTools(TOKEN);
  const sent = svc.calls.length;
  assert.equal(ranOn(await callProxiedTool("nope_generate", {}, TOKEN)), "unknown_tool");
  assert.equal(svc.calls.length, sent, "no listing for a name the cached service does not list");
});

test("a re-login with another token while a call waits: the old token's session never reaches the new state", async () => {
  const svc = services({ tools: () => ["sfx_generate"] });
  globalThis.fetch = svc.route;

  await discoverAllProxiedTools("tok-old");
  resetProxyCaches(); // verse8_login with another account
  // The waiting call still runs with the token it picked before the reset.
  assert.equal(ranOn(await callProxiedTool("sfx_generate", {}, "tok-old")), "sfx_generate on s2");
  assert.equal(svc.opener[2], "tok-old");
  assert.equal(cachedProxiedTool("sfx_generate"), undefined);

  // The new account lists afresh and its calls use a session it opened.
  await discoverAllProxiedTools("tok-new");
  assert.equal(ranOn(await callProxiedTool("sfx_generate", {}, "tok-new")), "sfx_generate on s3");
  assert.equal(svc.opener[3], "tok-new");
});

test("a token refused while a call looks its tool up again says so in the unknown_tool hint", async () => {
  const svc = services({ tools: () => ["sfx_generate"], answer: (req) => (req.session > 1 && req.method === "initialize" ? "401" : null) });
  globalThis.fetch = svc.route;
  await discoverAllProxiedTools(TOKEN);
  resetProxyCaches();
  const r = await callProxiedTool("sfx_generate", {}, TOKEN);
  assert.equal(r.error, "unknown_tool");
  assert.match(r.hint, /HTTP 401/);
});

test("INV-10: two calls whose sessions expire together each retry on the session their own listing opened", async () => {
  // Call A evicts and lists (session 2, held); call B then evicts that record
  // and lists (session 3, held); A's listing ends first.
  const bFirstCall = gate();
  const aListing = gate();
  const bListing = gate();
  const holdA = gate();
  const holdB = gate();
  const svc = services({
    tools: () => ["sfx_generate"],
    seen: (req) => {
      when(listOn(2), aListing)(req);
      when(listOn(3), bListing)(req);
    },
    hold: (req) => {
      if (req.method === "tools/call" && req.session === 1 && req.token === "tok-b") return bFirstCall.promise;
      if (listOn(2)(req)) return holdA.promise;
      if (listOn(3)(req)) return holdB.promise;
      return null;
    },
    answer: (req) => (req.method === "tools/call" && req.session <= 1 ? "expired" : null),
  });
  globalThis.fetch = svc.route;

  await discoverAllProxiedTools("tok-a"); // session 1
  const a = callProxiedTool("sfx_generate", {}, "tok-a");
  const b = callProxiedTool("sfx_generate", {}, "tok-b");
  await aListing.promise; // A evicted and is listing on the record it made
  bFirstCall.open();
  await bListing.promise; // B evicted that record and is listing on a newer one
  holdA.open();
  assert.equal(ranOn(await a), "sfx_generate on s2", "A retries on its own fresh session");
  holdB.open();
  assert.equal(ranOn(await b), "sfx_generate on s3");
  // The cache is B's (the listing started on the current record), not A's.
  assert.equal(ranOn(await callProxiedTool("sfx_generate", {}, "tok-a")), "sfx_generate on s3");
});

test("two services listing one name: after the owner is evicted and cannot list, the other service runs it", async () => {
  process.env.VERSE8_MCP_PROXIES = "image,audio";
  let imageDown = false;
  const svc = services({
    tools: () => ["shared_tool"],
    answer: (req) => {
      if (req.host !== IMAGE) return null;
      if (req.method === "tools/call") return "throw"; // unreachable: evicts the image record
      return imageDown ? "503" : null;
    },
  });
  globalThis.fetch = svc.route;

  await discoverAllProxiedTools(TOKEN);
  const audioSession = svc.calls.find((c) => c.host === AUDIO && c.method === "initialize").session;
  assert.equal(ranOn(await callProxiedTool("shared_tool", {}, TOKEN)), "upstream_unreachable");
  imageDown = true;
  assert.equal(ranOn(await callProxiedTool("shared_tool", {}, TOKEN)), `shared_tool on s${audioSession}`);
});
