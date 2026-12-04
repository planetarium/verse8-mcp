// Asset tool listings that overlap a cache reset (re-login) or evict: a
// listing writes only to the state record it started on, and a call whose
// tool lost its owner meanwhile runs on a session of its own. Runs against
// dist/ with globalThis.fetch stubbed; held answers are released by hand, not
// by timers (issue #82).

import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import {
  cachedProxiedTool,
  callProxiedTool,
  discoverAllProxiedTools,
  discoveryRejectedToken,
  listProxiedTools,
  probeProxiedTools,
  resetProxyCaches,
} from "../../dist/proxy/forward.js";

const TOKEN = "tok-race";
const IMAGE = "mcp-image-svc.verse8.io";
const AUDIO = "mcp-audio-svc.verse8.io";
const IMAGE_URL = `https://${IMAGE}/mcp`;
const AUDIO_URL = `https://${AUDIO}/mcp`;
/** What the server passes for a tool its listing matched on the image service. */
const ON_IMAGE = { serviceUrl: IMAGE_URL };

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
 *  - `seen(req)` runs as it arrives, then `hold(req)` is awaited (a request
 *    whose signal aborts meanwhile fails like fetch does, and is marked
 *    `req.aborted`);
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
    const held = hold(req);
    if (held) {
      const aborted = new Promise((_, reject) =>
        init.signal?.addEventListener("abort", () => {
          req.aborted = true;
          reject(new DOMException("The operation was aborted.", "AbortError"));
        }),
      );
      await Promise.race([held, aborted]);
    }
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
  const sentSince = (n, pred = () => true) => calls.slice(n).filter(pred);
  return { route, calls, opener, sentSince };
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
const isCall = (req) => req.method === "tools/call";

// ── Listings across a reset ─────────────────────────────────────────────

for (const ends of ["older listing ends first", "newer listing ends first"]) {
  test(`a listing started before a reset never fills the newer record, and its caller gets its own answer (${ends})`, async () => {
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
    const order =
      ends === "older listing ends first"
        ? [[holdOld, before], [holdNew, after]]
        : [[holdNew, after], [holdOld, before]];
    const answers = new Map();
    for (const [hold, listing] of order) {
      hold.open();
      answers.set(listing, (await listing).map((t) => t.name));
    }
    // Each caller gets the answer of the record its listing started on.
    assert.deepEqual(answers.get(before), ["s1_generate"]);
    assert.deepEqual(answers.get(after), ["s2_generate"]);

    assert.ok(cachedProxiedTool("s2_generate"), "the newer listing is the cache");
    assert.equal(ranOn(await callProxiedTool("s2_generate", {}, TOKEN)), "s2_generate on s2", "the newer session is used");
    // The older listing owns no tool name: its name is not routed to the new session.
    assert.equal(ranOn(await callProxiedTool("s1_generate", {}, TOKEN, ON_IMAGE)), "unknown_tool");
  });
}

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

test("a 401 from before a reset records no refusal on the new state, but its caller is still told", async () => {
  const holdOld = gate();
  const oldInit = gate();
  const svc = services({
    seen: when((req) => req.method === "initialize", oldInit),
    hold: (req) => (req.method === "initialize" && req.session === 1 ? holdOld.promise : null),
    answer: (req) => (req.method === "initialize" && req.session === 1 ? "401" : null),
  });
  globalThis.fetch = svc.route;

  const before = listProxiedTools(TOKEN);
  await oldInit.promise;
  resetProxyCaches();
  holdOld.open();
  const r = await before;
  assert.deepEqual(r.tools, []);
  assert.equal(r.refused, true, "the caller whose listing was refused learns it");
  assert.equal(discoveryRejectedToken(TOKEN), false, "the refusal belongs to the dropped state");
});

test("a listing that failed (not refused) says so, so the caller can tell it from a missing tool", async () => {
  const svc = services({ answer: (req) => (req.method === "initialize" ? "503" : null) });
  globalThis.fetch = svc.route;
  const r = await listProxiedTools(TOKEN);
  assert.deepEqual([r.tools.length, r.refused, r.failed], [0, false, true]);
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
  assert.equal(ranOn(await callProxiedTool("s1_generate", {}, TOKEN, ON_IMAGE)), "unknown_tool");
});

// ── A call whose tool lost its owner while it waited ────────────────────

test("a reset while a call waits (e.g. for a jam top-up): the call runs on a listing of its own", async () => {
  const svc = services({ tools: () => ["sfx_generate"] });
  globalThis.fetch = svc.route;

  await discoverAllProxiedTools(TOKEN);
  resetProxyCaches(); // between the listing and the call
  assert.equal(ranOn(await callProxiedTool("sfx_generate", {}, TOKEN, ON_IMAGE)), "sfx_generate on s2");
  assert.equal(cachedProxiedTool("sfx_generate"), undefined, "that listing answered the call only");

  // With the service cached, an unknown name sends nothing more.
  await discoverAllProxiedTools(TOKEN);
  const sent = svc.calls.length;
  assert.equal(ranOn(await callProxiedTool("nope_generate", {}, TOKEN, ON_IMAGE)), "unknown_tool");
  assert.equal(svc.calls.length, sent, "no listing for a name the cached service does not list");
});

test("a reset with the call's token unchanged: the old token's session never reaches the new state", async () => {
  const svc = services({ tools: () => ["sfx_generate"] });
  globalThis.fetch = svc.route;

  await discoverAllProxiedTools("tok-old");
  resetProxyCaches();
  assert.equal(ranOn(await callProxiedTool("sfx_generate", {}, "tok-old", { ...ON_IMAGE, currentToken: () => "tok-old" })), "sfx_generate on s2");
  assert.equal(svc.opener[2], "tok-old");
  assert.equal(cachedProxiedTool("sfx_generate"), undefined);

  // The next account lists afresh and its calls use a session it opened.
  await discoverAllProxiedTools("tok-new");
  assert.equal(ranOn(await callProxiedTool("sfx_generate", {}, "tok-new")), "sfx_generate on s3");
  assert.equal(svc.opener[3], "tok-new");
});

test("a re-login or logout while a call waits: the call picked for the previous account is not sent", async () => {
  const svc = services({ tools: () => ["sfx_generate"] });
  globalThis.fetch = svc.route;

  await discoverAllProxiedTools("tok-old");
  resetProxyCaches();
  const sent = svc.calls.length;
  for (const now of ["tok-new", null]) {
    const r = await callProxiedTool("sfx_generate", {}, "tok-old", { ...ON_IMAGE, currentToken: () => now });
    assert.equal(r.error, "account_changed");
    assert.match(r.hint, /Call the tool again/);
  }
  assert.equal(svc.calls.length, sent, "nothing is listed or called with the old token");
});

test("the lookup sees only the service the caller's listing matched", async () => {
  process.env.VERSE8_MCP_PROXIES = "image,audio";
  const svc = services({ tools: (req) => (req.host === AUDIO ? ["music_generate"] : ["sfx_generate"]) });
  globalThis.fetch = svc.route;

  await discoverAllProxiedTools(TOKEN);
  resetProxyCaches();
  const sent = svc.calls.length;
  assert.match(ranOn(await callProxiedTool("music_generate", {}, TOKEN, { serviceUrl: AUDIO_URL })), /^music_generate on s\d+$/);
  assert.deepEqual(new Set(svc.sentSince(sent).map((c) => c.host)), new Set([AUDIO]), "the image service is not listed");
  // Without the matched service (an older caller), an ownerless name is unknown and nothing is sent.
  const sent2 = svc.calls.length;
  assert.equal(ranOn(await callProxiedTool("music_generate", {}, TOKEN)), "unknown_tool");
  assert.equal(svc.calls.length, sent2);
});

test("two services listing one name: after the owner is evicted, the service the new listing matched runs it on its own session", async () => {
  process.env.VERSE8_MCP_PROXIES = "image,audio";
  let imageDown = false;
  let audioThrows = false;
  const svc = services({
    tools: () => ["shared_tool"],
    answer: (req) => {
      if (req.host === AUDIO) return audioThrows && isCall(req) ? "throw" : null;
      if (isCall(req)) return "throw"; // image unreachable: evicts its record
      return imageDown ? "503" : null;
    },
  });
  globalThis.fetch = svc.route;

  await discoverAllProxiedTools(TOKEN);
  const audioSession = svc.calls.find((c) => c.host === AUDIO && c.method === "initialize").session;
  assert.equal(ranOn(await callProxiedTool("shared_tool", {}, TOKEN)), "upstream_unreachable");
  imageDown = true;
  const listing = await listProxiedTools(TOKEN);
  const match = listing.tools.find((t) => t.name === "shared_tool");
  assert.equal(match.serviceUrl, AUDIO_URL);
  assert.equal(listing.failed, true);
  const sent = svc.calls.length;
  assert.equal(ranOn(await callProxiedTool("shared_tool", {}, TOKEN, { serviceUrl: match.serviceUrl })), `shared_tool on s${audioSession}`);
  assert.deepEqual(svc.sentSince(sent).map((c) => `${c.host} ${c.method}`), [`${AUDIO} tools/call`], "found in the audio cache: only the call goes out");

  // An unreachable answer on that session of its own leaves the shared audio record alone.
  audioThrows = true;
  assert.equal(ranOn(await callProxiedTool("shared_tool", {}, TOKEN, { serviceUrl: AUDIO_URL })), "upstream_unreachable");
  const sent2 = svc.calls.length;
  await listProxiedTools(TOKEN);
  assert.equal(svc.sentSince(sent2, (c) => c.host === AUDIO).length, 0, "the audio record is still cached");
});

test("a call on a session of its own that gets 'session expired' renews it privately and retries once", async () => {
  const svc = services({ tools: () => ["sfx_generate"], answer: (req) => (isCall(req) && req.session === 2 ? "expired" : null) });
  globalThis.fetch = svc.route;

  await discoverAllProxiedTools(TOKEN); // s1
  resetProxyCaches();
  assert.equal(ranOn(await callProxiedTool("sfx_generate", {}, TOKEN, ON_IMAGE)), "sfx_generate on s3");
  assert.equal(cachedProxiedTool("sfx_generate"), undefined, "neither session joined the shared cache");
});

for (const path of ["a session of its own", "the shared record"]) {
  test(`INV-10: on ${path}, no fresh session after 'session expired' means no resend — the first answer surfaces`, async () => {
    const own = path === "a session of its own";
    // s1 is the shared listing; on its own the lookup opens s2 and the renewal
    // would open s3. The renewal (s3, or s2 on the shared path) fails.
    const failFrom = own ? 3 : 2;
    const svc = services({
      tools: () => ["sfx_generate"],
      answer: (req) => {
        if (isCall(req)) return "expired";
        return req.method === "initialize" && req.session >= failFrom ? "503" : null;
      },
    });
    globalThis.fetch = svc.route;

    await discoverAllProxiedTools(TOKEN); // s1
    if (own) resetProxyCaches();
    const sent = svc.calls.length;
    const r = await callProxiedTool("sfx_generate", {}, TOKEN, ON_IMAGE);
    assert.equal(r.error, "upstream_http_404");
    assert.equal(svc.sentSince(sent, isCall).length, 1, "the call was sent once");
  });
}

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
      if (isCall(req) && req.session === 1 && req.token === "tok-b") return bFirstCall.promise;
      if (listOn(2)(req)) return holdA.promise;
      if (listOn(3)(req)) return holdB.promise;
      return null;
    },
    answer: (req) => (isCall(req) && req.session <= 1 ? "expired" : null),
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

// ── Unknown-tool hints and cancellation ─────────────────────────────────

for (const [answer, hint] of [["401", /HTTP 401/], ["503", /could not be listed just now; calling again may work/]]) {
  test(`a lookup whose listing is answered ${answer} says so in the unknown_tool hint`, async () => {
    const svc = services({ tools: () => ["sfx_generate"], answer: (req) => (req.session > 1 && req.method === "initialize" ? answer : null) });
    globalThis.fetch = svc.route;
    await discoverAllProxiedTools(TOKEN);
    resetProxyCaches();
    const r = await callProxiedTool("sfx_generate", {}, TOKEN, ON_IMAGE);
    assert.equal(r.error, "unknown_tool");
    assert.match(r.hint, hint);
  });
}

test("a host cancellation during the lookup aborts its listing and sends no tools/call", async () => {
  const listing = gate();
  const svc = services({
    tools: () => ["sfx_generate"],
    seen: when(listOn(2), listing),
    hold: (req) => (listOn(2)(req) ? new Promise(() => {}) : null),
  });
  globalThis.fetch = svc.route;
  await discoverAllProxiedTools(TOKEN);
  resetProxyCaches();
  const ac = new AbortController();
  const p = callProxiedTool("sfx_generate", {}, TOKEN, { ...ON_IMAGE, signal: ac.signal });
  await listing.promise;
  ac.abort();
  const r = await p;
  assert.equal(r.error, "call_cancelled");
  assert.ok(svc.calls.find(listOn(2)).aborted, "the listing request itself was aborted");
  assert.equal(svc.calls.filter(isCall).length, 0);
});

test("a host cancellation after the lookup is checked right before the tools/call goes out", async () => {
  const svc = services({ tools: () => ["sfx_generate"] });
  globalThis.fetch = svc.route;
  await discoverAllProxiedTools(TOKEN);
  const ac = new AbortController();
  ac.abort();
  assert.equal((await callProxiedTool("sfx_generate", {}, TOKEN, { ...ON_IMAGE, signal: ac.signal })).error, "call_cancelled");
  assert.equal(svc.calls.filter(isCall).length, 0);
});
