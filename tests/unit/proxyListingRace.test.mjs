// Asset tool listings that overlap a cache reset (re-login) or evict: a
// listing writes only to the state record it started on, and a call whose
// tool lost its owner meanwhile never evicts or fills the shared record.
// Runs against dist/ with globalThis.fetch stubbed; held answers are released
// by hand, not by timers (issue #82).

import { afterEach, beforeEach, test as nodeTest } from "node:test";
import assert from "node:assert/strict";

import {
  cachedProxiedTool,
  callProxiedTool,
  discoverAllProxiedTools,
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
/** Every test here waits on gates or aborts: a regression fails after this instead of hanging the run. */
const BOUNDED = { timeout: 5000 };
/** `node:test`'s `test`, always with the `BOUNDED` time limit. */
const test = (name, ...rest) => {
  const fn = rest.pop();
  return nodeTest(name, { ...BOUNDED, ...(rest[0] ?? {}) }, fn);
};

/** A promise with its resolve function. */
function gate() {
  let open;
  const promise = new Promise((r) => (open = r));
  return { promise, open };
}

/**
 * Asset services. Every initialize opens session n and answers with the
 * `mcp-session-id` `sid(n)` (default `s<n>`; null sends none; n counts from 1
 * across services; `opener[n]` is the token that opened it); a request
 * without a session is session 0. Each request `req` = { host, method,
 * session, token, name }:
 *  - a request whose signal has already fired fails like fetch does;
 *  - `seen(req)` runs as it arrives, then `hold(req)` is awaited (a request
 *    whose signal fires meanwhile fails like fetch does, marked `req.aborted`);
 *  - `answer(req)` may return "401", "503", "throw" or "expired" (a tools/call
 *    answered "session expired");
 *  - a listing lists `tools(req)` (default `s<n>_generate`);
 *  - a call answers "<name> on s<n>".
 */
function services({ seen = () => {}, hold = () => null, answer = () => null, tools, sid = (n) => `s${n}` } = {}) {
  let inits = 0;
  const calls = [];
  const opener = {};
  const abortError = () => new DOMException("The operation was aborted.", "AbortError");
  const route = async (url, init = {}) => {
    const msg = JSON.parse(init.body);
    const headers = new Headers(init.headers);
    const token = headers.get("authorization").replace(/^Bearer /, "");
    const session = msg.method === "initialize" ? ++inits : Number((headers.get("mcp-session-id") ?? "s0").slice(1));
    if (msg.method === "initialize") opener[session] = token;
    const req = { host: new URL(String(url)).host, method: msg.method, session, token, name: msg.params?.name };
    calls.push(req);
    if (init.signal?.aborted) {
      req.aborted = true;
      throw abortError();
    }
    seen(req);
    const held = hold(req);
    if (held) {
      const aborted = new Promise((_, reject) =>
        init.signal?.addEventListener("abort", () => {
          req.aborted = true;
          reject(abortError());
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
    if (msg.method === "initialize") return reply(200, { jsonrpc: "2.0", id: msg.id, result: {} }, sid(session));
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
const steps = (reqs) => reqs.map((c) => `${c.host} ${c.method}`);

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

test("a 401 from before a reset is told to its own caller and never to a later one", async () => {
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
  assert.deepEqual([r.tools.length, r.refused], [0, true], "the caller whose listing was refused learns it");
  const later = await listProxiedTools(TOKEN);
  assert.deepEqual([later.tools.map((t) => t.name), later.refused], [["s2_generate"], false]);
});

test("a listing that failed (not refused) says so, so the caller can tell it from a missing tool", async () => {
  const svc = services({ answer: (req) => (req.method === "initialize" ? "503" : null) });
  globalThis.fetch = svc.route;
  const r = await listProxiedTools(TOKEN);
  assert.deepEqual([r.tools.length, r.refused, r.failed], [0, false, true]);
});

test("a token refused while another token's listing fills the same record: the tools are there, no refusal is reported", async () => {
  const holdRefused = gate();
  const refusedInit = gate();
  const svc = services({
    seen: when((req) => req.method === "initialize" && req.token === "tok-refused", refusedInit),
    hold: (req) => (req.method === "initialize" && req.token === "tok-refused" ? holdRefused.promise : null),
    answer: (req) => (req.token === "tok-refused" ? "401" : null),
  });
  globalThis.fetch = svc.route;
  const refused = listProxiedTools("tok-refused");
  await refusedInit.promise;
  await listProxiedTools(TOKEN); // fills the record
  holdRefused.open();
  const r = await refused;
  assert.deepEqual([r.tools.length > 0, r.refused, r.failed], [true, false, false]);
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

// ── A call whose tool lost its owner ────────────────────────────────────

test("a reset between the listing and the call: the call runs on a listing of its own", async () => {
  const svc = services({ tools: () => ["sfx_generate"] });
  globalThis.fetch = svc.route;

  await discoverAllProxiedTools(TOKEN);
  resetProxyCaches();
  assert.equal(ranOn(await callProxiedTool("sfx_generate", {}, TOKEN, ON_IMAGE)), "sfx_generate on s2");
  assert.equal(cachedProxiedTool("sfx_generate"), undefined, "that listing answered the call only");

  // With the service cached, an unknown name sends nothing more.
  await discoverAllProxiedTools(TOKEN);
  const sent = svc.calls.length;
  assert.equal(ranOn(await callProxiedTool("nope_generate", {}, TOKEN, ON_IMAGE)), "unknown_tool");
  assert.equal(svc.calls.length, sent, "no listing for a name the cached service does not list");
});

test("a lookup listing that answers without the name ends unknown_tool and sends no tools/call", async () => {
  const svc = services({ tools: (req) => (req.session > 1 ? ["other_generate"] : ["sfx_generate"]) });
  globalThis.fetch = svc.route;
  await discoverAllProxiedTools(TOKEN);
  resetProxyCaches();
  const r = await callProxiedTool("sfx_generate", {}, TOKEN, ON_IMAGE);
  assert.equal(r.error, "unknown_tool");
  assert.match(r.hint, /not listed by the service it was matched to/);
  assert.equal(svc.calls.filter(isCall).length, 0);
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

for (const [change, now, error, hint] of [
  ["a re-login (new token)", "tok-new", "token_changed", /changed while it was waiting.*Call the tool again/],
  ["a logout (no token)", null, "not_logged_in", /No Verse8 login any more.*verse8_login_start/],
]) {
  test(`${change} while a call waits: the call picked for the previous token is not sent`, async () => {
    const svc = services({ tools: () => ["sfx_generate"] });
    globalThis.fetch = svc.route;

    await discoverAllProxiedTools("tok-old");
    resetProxyCaches();
    const sent = svc.calls.length;
    const r = await callProxiedTool("sfx_generate", {}, "tok-old", { ...ON_IMAGE, currentToken: () => now });
    assert.equal(r.error, error);
    assert.match(r.hint, hint);
    assert.equal(svc.calls.length, sent, "nothing is listed or called with the old token");
  });
}

test("a re-login while a call waits, then a listing with the new token refills the owner: the old token's call is still not sent", async () => {
  const svc = services({ tools: () => ["sfx_generate"] });
  globalThis.fetch = svc.route;

  await discoverAllProxiedTools("tok-old");
  resetProxyCaches();
  await discoverAllProxiedTools("tok-new"); // e.g. the host's tools/list after the login
  const r = await callProxiedTool("sfx_generate", {}, "tok-old", { ...ON_IMAGE, currentToken: () => "tok-new" });
  assert.equal(r.error, "token_changed");
  assert.equal(svc.calls.filter(isCall).length, 0);
});

test("a token change between a 'session expired' answer and the retry: nothing is listed or resent with the old token", async () => {
  let current = TOKEN;
  const svc = services({
    tools: () => ["sfx_generate"],
    seen: (req) => {
      if (isCall(req)) current = "tok-new"; // the login changes while the first call is out
    },
    answer: (req) => (isCall(req) ? "expired" : null),
  });
  globalThis.fetch = svc.route;
  await discoverAllProxiedTools(TOKEN);
  const sent = svc.calls.length;
  const r = await callProxiedTool("sfx_generate", {}, TOKEN, { ...ON_IMAGE, currentToken: () => current });
  assert.equal(r.error, "token_changed");
  assert.deepEqual(steps(svc.sentSince(sent)), [`${IMAGE} tools/call`]);
  assert.ok(cachedProxiedTool("sfx_generate"), "the shared record is not evicted for a retry that will not happen");
});

test("the lookup sees only the service the caller's listing matched, and opens a new session there", async () => {
  process.env.VERSE8_MCP_PROXIES = "image,audio";
  const svc = services({ tools: (req) => (req.host === AUDIO ? ["music_generate"] : ["sfx_generate"]) });
  globalThis.fetch = svc.route;

  await discoverAllProxiedTools(TOKEN); // sessions 1 and 2
  resetProxyCaches();
  const sent = svc.calls.length;
  assert.equal(ranOn(await callProxiedTool("music_generate", {}, TOKEN, { serviceUrl: AUDIO_URL })), "music_generate on s3");
  assert.deepEqual(steps(svc.sentSince(sent)), [
    `${AUDIO} initialize`,
    `${AUDIO} notifications/initialized`,
    `${AUDIO} tools/list`,
    `${AUDIO} tools/call`,
  ]);
  // Without the matched service (an older caller), an ownerless name is unknown and nothing is sent.
  const sent2 = svc.calls.length;
  assert.equal(ranOn(await callProxiedTool("music_generate", {}, TOKEN)), "unknown_tool");
  assert.equal(svc.calls.length, sent2);
});

test("two services listing one name: after the owner is evicted, the matched service runs it and its shared record is never evicted by that call", async () => {
  process.env.VERSE8_MCP_PROXIES = "image,audio";
  let imageDown = false;
  let audioAnswer = null;
  const svc = services({
    tools: () => ["shared_tool"],
    answer: (req) => {
      if (req.host === AUDIO) return isCall(req) && req.session <= 2 ? audioAnswer : null;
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
  assert.deepEqual(steps(svc.sentSince(sent)), [`${AUDIO} tools/call`], "found in the audio cache: only the call goes out");

  for (const answer of ["throw", "expired"]) {
    audioAnswer = answer;
    await callProxiedTool("shared_tool", {}, TOKEN, { serviceUrl: AUDIO_URL });
    const before = svc.calls.length;
    await listProxiedTools(TOKEN);
    assert.equal(svc.sentSince(before, (c) => c.host === AUDIO).length, 0, `after '${answer}' the audio record is still cached`);
  }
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

for (const ends of ["A's listing ends first", "B's listing ends first"]) {
  test(`INV-10: two calls whose sessions expire together each retry on the session their own listing opened (${ends})`, async () => {
    // Call A evicts and lists (session 2, held); call B then evicts that
    // record and lists (session 3, held).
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
    const order = ends === "A's listing ends first" ? [[holdA, a], [holdB, b]] : [[holdB, b], [holdA, a]];
    const results = new Map();
    for (const [hold, call] of order) {
      hold.open();
      results.set(call, ranOn(await call));
    }
    assert.equal(results.get(a), "sfx_generate on s2", "A retries on its own fresh session");
    assert.equal(results.get(b), "sfx_generate on s3");
    // The cache is B's (the listing started on the current record), not A's.
    assert.equal(ranOn(await callProxiedTool("sfx_generate", {}, "tok-a")), "sfx_generate on s3");
  });
}

for (const ownSession of [false, true]) {
  for (const renewal of ["no session ID", "the expired session ID again"]) {
    test(`INV-10: ${ownSession ? "on a session of its own" : "on the shared record"}, a renewal that answers with ${renewal} is not a fresh session — no resend`, async () => {
      // The session that expires: s1 (shared) or s2 (the lookup's own). The renewal opens the next one.
      const expiring = ownSession ? 2 : 1;
      const svc = services({
        tools: () => ["sfx_generate"],
        sid: (n) => (n <= expiring ? `s${n}` : renewal === "no session ID" ? null : `s${expiring}`),
        answer: (req) => (isCall(req) ? "expired" : null),
      });
      globalThis.fetch = svc.route;
      await discoverAllProxiedTools(TOKEN); // s1
      if (ownSession) resetProxyCaches();
      const r = await callProxiedTool("sfx_generate", {}, TOKEN, ON_IMAGE);
      assert.equal(r.error, "upstream_http_404", "the first answer surfaces");
      assert.equal(svc.calls.filter(isCall).length, 1, "the call was sent once");
      assert.equal(svc.calls.filter((c) => c.method === "initialize").length, expiring + 1, "the renewal did run");
    });
  }
}

test("a call cancelled while its first tools/call is out, answered 'session expired': nothing is evicted or listed", async () => {
  const ac = new AbortController();
  const svc = services({
    tools: () => ["sfx_generate"],
    seen: (req) => {
      if (isCall(req)) ac.abort();
    },
    answer: (req) => (isCall(req) ? "expired" : null),
  });
  globalThis.fetch = svc.route;
  await discoverAllProxiedTools(TOKEN);
  const sent = svc.calls.length;
  const r = await callProxiedTool("sfx_generate", {}, TOKEN, { signal: ac.signal });
  assert.equal(r.error, "call_cancelled");
  assert.deepEqual(steps(svc.sentSince(sent)), [`${IMAGE} tools/call`]);
  assert.ok(cachedProxiedTool("sfx_generate"), "the shared record was not evicted");
});

for (const path of ["the shared retry listing", "the lookup after a reset"]) {
  test(`a token change while ${path} runs, which is then refused: token_changed, not the listing's own failure`, async () => {
    let current = TOKEN;
    const renewal = 2; // the listing opened after s1
    const svc = services({
      tools: () => ["sfx_generate"],
      seen: (req) => {
        if (req.method === "initialize" && req.session === renewal) current = "tok-new"; // a re-login meanwhile
      },
      answer: (req) => {
        if (req.method === "initialize" && req.session === renewal) return "401";
        return isCall(req) ? "expired" : null;
      },
    });
    globalThis.fetch = svc.route;
    await discoverAllProxiedTools(TOKEN); // s1
    if (path === "the lookup after a reset") resetProxyCaches();
    const r = await callProxiedTool("sfx_generate", {}, TOKEN, { ...ON_IMAGE, currentToken: () => current });
    assert.equal(r.error, "token_changed");
  });
}

for (const kind of ["listing", "probe"]) {
  test(`a ${kind} that failed on a record a reset dropped still finds the tools of the record a newer listing filled`, async () => {
    const holdOld = gate();
    const oldInit = gate();
    const svc = services({
      seen: when((req) => req.method === "initialize" && req.session === 1, oldInit),
      hold: (req) => (req.method === "initialize" && req.session === 1 ? holdOld.promise : null),
      answer: (req) => (req.method === "initialize" && req.session === 1 ? "503" : null),
    });
    globalThis.fetch = svc.route;

    const before = kind === "listing" ? listProxiedTools(TOKEN) : probeProxiedTools(TOKEN);
    await oldInit.promise;
    resetProxyCaches();
    assert.deepEqual((await discoverAllProxiedTools(TOKEN)).map((t) => t.name), ["s2_generate"]);
    holdOld.open();
    const r = await before;
    assert.deepEqual(r.tools.map((t) => t.name), ["s2_generate"], "the current record answers");
    if (kind === "listing") assert.equal(r.failed, false, "no failure is reported for a service whose tools are known");
    assert.equal(ranOn(await callProxiedTool("s2_generate", {}, TOKEN)), "s2_generate on s2");
  });
}

test("a 401 is reported even when the current cache (same token) supplies that service's tools after a reset", async () => {
  // Image refuses the first listing and answers the later one; audio always fails.
  process.env.VERSE8_MCP_PROXIES = "image,audio";
  const holdOld = gate();
  const oldInits = gate();
  let oldSeen = 0;
  const svc = services({
    tools: (req) => [req.host === IMAGE ? "sfx_generate" : "music_generate"],
    seen: (req) => {
      if (req.method === "initialize" && req.session <= 2 && ++oldSeen === 2) oldInits.open();
    },
    hold: (req) => (req.method === "initialize" && req.session <= 2 ? holdOld.promise : null),
    answer: (req) => {
      if (req.method !== "initialize") return null;
      if (req.host === AUDIO) return "503";
      return req.session <= 2 ? "401" : null; // sessions 1–2 are the old listing's

    },
  });
  globalThis.fetch = svc.route;

  const before = listProxiedTools(TOKEN);
  await oldInits.promise;
  resetProxyCaches();
  await listProxiedTools(TOKEN); // fills image only (audio fails again)
  holdOld.open();
  const r = await before;
  assert.deepEqual(r.tools.map((t) => t.name), ["sfx_generate"], "image's tools come from the current cache");
  assert.equal(r.refused, true, "the 401 this listing got is still reported (the server then retries with the projectDir's token)");
  assert.equal(r.failed, true, "audio still has no tools");
});

for (const kind of ["listing", "probe"]) {
  test(`a ${kind} with the previous token that failed after a re-login never borrows the new login's cache`, async () => {
    const holdOld = gate();
    const oldInit = gate();
    const svc = services({
      seen: when((req) => req.method === "initialize" && req.token === "tok-old", oldInit),
      hold: (req) => (req.method === "initialize" && req.token === "tok-old" ? holdOld.promise : null),
      answer: (req) => (req.method === "initialize" && req.token === "tok-old" ? "503" : null),
    });
    globalThis.fetch = svc.route;

    const before = kind === "listing" ? listProxiedTools("tok-old") : probeProxiedTools("tok-old");
    await oldInit.promise;
    resetProxyCaches(); // verse8_login with another account
    assert.equal((await discoverAllProxiedTools("tok-new")).length, 1, "the new login fills the current record");
    holdOld.open();
    const r = await before;
    assert.deepEqual(r.tools, [], "the old token finds nothing to call (and so no top-up follows)");
    if (kind === "listing") assert.equal(r.failed, true);
  });
}

// ── Lookup failures and cancellation ────────────────────────────────────

for (const [answer, error, hint] of [
  ["401", "upstream_http_401", /refused the token.*HTTP 401/],
  ["503", "upstream_unreachable", /could not be listed just now; calling again may work/],
]) {
  test(`a lookup whose listing is answered ${answer} ends ${error}, not unknown_tool`, async () => {
    const svc = services({ tools: () => ["sfx_generate"], answer: (req) => (req.session > 1 && req.method === "initialize" ? answer : null) });
    globalThis.fetch = svc.route;
    await discoverAllProxiedTools(TOKEN);
    resetProxyCaches();
    const r = await callProxiedTool("sfx_generate", {}, TOKEN, ON_IMAGE);
    assert.equal(r.error, error);
    assert.match(r.hint, hint);
  });
}

test("a host cancellation during the lookup aborts its listing and sends no tools/call", BOUNDED, async () => {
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

test("a host cancellation right after the lookup listing answered: no tools/call is sent", async () => {
  const ac = new AbortController();
  const svc = services({
    tools: () => ["sfx_generate"],
    seen: (req) => {
      if (listOn(2)(req)) ac.abort(); // the listing still answers (it is not held)
    },
  });
  globalThis.fetch = svc.route;
  await discoverAllProxiedTools(TOKEN);
  resetProxyCaches();
  const r = await callProxiedTool("sfx_generate", {}, TOKEN, { ...ON_IMAGE, signal: ac.signal });
  assert.equal(r.error, "call_cancelled");
  assert.equal(svc.calls.filter(isCall).length, 0);
});

test("an already-cancelled call sends nothing, whether its tool has an owner or not", async () => {
  const svc = services({ tools: () => ["sfx_generate"] });
  globalThis.fetch = svc.route;
  await discoverAllProxiedTools(TOKEN);
  const ac = new AbortController();
  ac.abort();
  for (const reset of [false, true]) {
    if (reset) resetProxyCaches();
    const sent = svc.calls.length;
    assert.equal((await callProxiedTool("sfx_generate", {}, TOKEN, { ...ON_IMAGE, signal: ac.signal })).error, "call_cancelled");
    assert.equal(svc.calls.length, sent);
  }
});

test("a host cancellation while a shared retry listing is pending ends the call as cancelled without waiting for it", BOUNDED, async () => {
  const relisting = gate();
  const svc = services({
    tools: () => ["sfx_generate"],
    seen: when(listOn(2), relisting),
    hold: (req) => (listOn(2)(req) ? new Promise(() => {}) : null), // the shared listing never ends
    answer: (req) => (isCall(req) && req.session === 1 ? "expired" : null),
  });
  globalThis.fetch = svc.route;
  await discoverAllProxiedTools(TOKEN);
  const ac = new AbortController();
  const p = callProxiedTool("sfx_generate", {}, TOKEN, { signal: ac.signal });
  await relisting.promise;
  ac.abort();
  assert.equal((await p).error, "call_cancelled");
  assert.equal(svc.calls.filter(isCall).length, 1, "only the first call went out");
});
