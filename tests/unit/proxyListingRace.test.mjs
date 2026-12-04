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

/** A promise with its resolve function. */
function gate() {
  let open;
  const promise = new Promise((r) => (open = r));
  return { promise, open };
}

/**
 * One asset service. Every initialize opens session `s<n>` (n counts from 1);
 * a listing on session s1 lists `s1_generate`, on s2 `s2_generate`, and so on
 * unless `sameTool` names one tool for all. `holds[method]?.[n]` is a gate the
 * answer to session n's `method` waits on; `seen[method]?.[n]` is opened as
 * that request arrives. `refuse[n]` answers session n's initialize with 401.
 */
function service({ holds = {}, seen = {}, refuse = {}, sameTool } = {}) {
  let inits = 0;
  const calls = [];
  const route = async (url, init = {}) => {
    const msg = JSON.parse(init.body);
    const headers = new Headers(init.headers);
    const n = msg.method === "initialize" ? ++inits : Number((headers.get("mcp-session-id") ?? "s0").slice(1));
    calls.push({ method: msg.method, session: n, name: msg.params?.name });
    seen[msg.method]?.[n]?.open();
    await holds[msg.method]?.[n]?.promise;
    const reply = (status, body, sid) =>
      new Response(body === undefined ? "" : JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...(sid ? { "mcp-session-id": sid } : {}) },
      });
    const rpc = (result) => reply(200, { jsonrpc: "2.0", id: msg.id, result });
    if (msg.method === "initialize") return refuse[n] ? reply(401, {}) : reply(200, { jsonrpc: "2.0", id: msg.id, result: {} }, `s${n}`);
    if (msg.method === "notifications/initialized") return reply(202);
    if (msg.method === "tools/list") return rpc({ tools: [{ name: sameTool ?? `s${n}_generate`, inputSchema: { type: "object" } }] });
    return rpc({ content: [{ type: "text", text: `${msg.params.name} on s${n}` }] });
  };
  return { route, calls };
}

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

test("a listing started before a reset and ending first does not keep the listing started after it out", async () => {
  const holdOld = gate();
  const holdNew = gate();
  const oldListing = gate();
  const newListing = gate();
  const svc = service({ holds: { "tools/list": { 1: holdOld, 2: holdNew } }, seen: { "tools/list": { 1: oldListing, 2: newListing } } });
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

  assert.equal(cachedProxiedTool("s1_generate"), undefined, "the older listing left nothing behind");
  assert.ok(cachedProxiedTool("s2_generate"), "the newer listing is the cache");
  assert.equal(ranOn(await callProxiedTool("s2_generate", {}, TOKEN)), "s2_generate on s2", "the newer session is used");
});

test("within one state record the first good listing is still kept", async () => {
  const holdSecond = gate();
  const svc = service({ holds: { "tools/list": { 2: holdSecond } } });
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
  const svc = service({ holds: { initialize: { 1: holdOld } }, seen: { initialize: { 1: oldInit } }, refuse: { 1: true } });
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
  const svc = service({ holds: { "tools/list": { 1: holdOld } }, seen: { "tools/list": { 1: oldListing } } });
  globalThis.fetch = svc.route;

  const probing = probeProxiedTools(TOKEN);
  await oldListing.promise;
  resetProxyCaches();
  holdOld.open();
  const probe = await probing;
  assert.deepEqual(probe.tools.map((t) => t.name), ["s1_generate"]);
  probe.commit();
  assert.equal(cachedProxiedTool("s1_generate"), undefined, "the dropped probe filled no cache or tool owner");

  // The next listing is a fresh one on a new session.
  assert.deepEqual((await discoverAllProxiedTools(TOKEN)).map((t) => t.name), ["s2_generate"]);
  assert.equal(ranOn(await callProxiedTool("s2_generate", {}, TOKEN)), "s2_generate on s2");
});

test("a reset while a call waits (e.g. for a jam top-up) lists again instead of ending unknown_tool", async () => {
  const svc = service({ sameTool: "sfx_generate" });
  globalThis.fetch = svc.route;

  assert.deepEqual((await discoverAllProxiedTools(TOKEN)).map((t) => t.name), ["sfx_generate"]);
  resetProxyCaches(); // between the listing and the call
  assert.equal(ranOn(await callProxiedTool("sfx_generate", {}, TOKEN)), "sfx_generate on s2");
  // A name no service lists is still unknown_tool.
  assert.equal(ranOn(await callProxiedTool("nope_generate", {}, TOKEN)), "unknown_tool");
});
