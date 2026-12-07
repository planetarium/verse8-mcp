// publishInfo: the publish-dialog details the web fills in from the server —
// the release note types and tags it lists, the web's new-tag rule, when a
// media change reads the theme colors again, and the color read itself.
// fetch is mocked.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  isCoverHost,
  isPrivateHost,
  newTagProblem,
  readOfficialTags,
  readReleaseTypeOptions,
  readThemeColors,
  rejectedTagsHint,
  resetPublishListCache,
  reservedTags,
  resolveUserTags,
  TAG_OPTIONS_SHOWN,
  tagOptionsOf,
  themeColorSource,
} from "../../dist/tools/publishInfo.js";
import { TAG_SEARCH_LIMIT } from "../../dist/api/v8MemeApi.js";
import { MAX_IMAGE_BYTES } from "../../dist/api/verse8Web.js";

const ALL_TYPES = ["New", "Improvements", "Balance", "Events", "Compatibility", "BugFixes"];
const QUADS = ["#000000", "#111111", "#222222", "#333333"];

async function withFetch(handler, fn) {
  resetPublishListCache();
  const saved = { fetch: globalThis.fetch, web: process.env.VERSE8_WEB_URL, api: process.env.VERSE8_API_URL };
  globalThis.fetch = handler;
  delete process.env.VERSE8_WEB_URL;
  delete process.env.VERSE8_API_URL;
  try {
    return await fn();
  } finally {
    globalThis.fetch = saved.fetch;
    for (const [k, v] of [["VERSE8_WEB_URL", saved.web], ["VERSE8_API_URL", saved.api]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });
const answer = (status, body, headers = {}) => async () => json(status, body, headers);

// ── release note types ──

test("readReleaseTypeOptions: only the server's types the tool schema accepts; none known or an odd answer → the built-in list", async () => {
  const known = await withFetch(answer(200, { releaseType: ["New", "Hotfix", "BugFixes"] }), () => readReleaseTypeOptions());
  assert.deepEqual(known, { types: ["New", "BugFixes"], fromServer: true }, "a type the server added first is not offered");
  for (const body of [{ releaseType: ["new", "bugfixes"] }, { releaseType: [] }, { releaseType: [1] }, { types: ALL_TYPES }]) {
    const r = await withFetch(answer(200, body), () => readReleaseTypeOptions());
    assert.deepEqual(r.types, ALL_TYPES, JSON.stringify(body));
    assert.equal(r.fromServer, false, JSON.stringify(body));
    assert.ok(r.reason, JSON.stringify(body));
  }
});

test("readReleaseTypeOptions: a good answer is kept for the process; a failure is remembered for a minute, then retried", async () => {
  let calls = 0;
  const answers = [() => json(503, {}), () => json(200, { releaseType: ALL_TYPES })];
  const handler = async () => {
    calls++;
    return answers[Math.min(calls - 1, answers.length - 1)]();
  };
  const t0 = 1_000_000;
  await withFetch(handler, async () => {
    const down = await readReleaseTypeOptions(t0);
    assert.equal(down.fromServer, false);
    assert.equal((await readReleaseTypeOptions(t0 + 30_000)).fromServer, false, "still the remembered failure");
    assert.equal(calls, 1);
    const up = await readReleaseTypeOptions(t0 + 61_000);
    assert.equal(up.fromServer, true);
    await readReleaseTypeOptions(t0 + 10_000_000);
    assert.equal(calls, 2, "a good answer is not asked again");
  });
});

// ── tags ──

test("newTagProblem: the web's rule — ≤15 characters of Hangul, Latin, digits, kana, CJK and spaces", () => {
  for (const ok of ["Action", "퍼즐 게임", "ぱずる", "カタカナ", "冒険", "Top 10", "x".repeat(15), "  padded  "]) {
    assert.equal(newTagProblem(ok), null, ok);
  }
  assert.match(newTagProblem("x".repeat(16)), /longer than 15/);
  for (const bad of ["sci-fi", "C++", "🎮 game", "under_score", "a.b", "ゲーム"]) assert.match(newTagProblem(bad), /only letters/, bad);
  assert.equal(newTagProblem("   "), "empty");
});

test("newTagProblem: names the characters the web refuses and says what to do", () => {
  for (const [tag, ch] of [["ゲーム", "ー"], ["ヴァン", "ヴ"], ["ぁい", "ぁ"], ["ァイ", "ァ"], ["ヵ所", "ヵ"], ["ヶ月", "ヶ"], ["Café", "é"]]) {
    const why = newTagProblem(tag);
    assert.ok(why.includes(`"${ch}"`), `${tag}: ${why}`);
    assert.match(why, /pick an existing tag or leave those characters out/);
  }
  // Small kana inside the web's ranges are fine.
  assert.equal(newTagProblem("ちぃさい"), null);
});

test("newTagProblem: spaces are a space, a tab or U+3000 — a line break or other control is refused", () => {
  for (const ok of ["a b", "a\tb", "a　b"]) assert.equal(newTagProblem(ok), null, JSON.stringify(ok));
  for (const bad of ["a\nb", "a\rb", "a\u000bb", "a b", "a b"]) assert.match(newTagProblem(bad), /does not allow/, JSON.stringify(bad));
});

test("resolveUserTags: tags and server names are NFC-normalized before matching; blank server names are dropped", async () => {
  const decomposed = "가나"; // 가나 as separate jamo
  const r = await withFetch(answer(200, { total: 0, tags: [] }), () => resolveUserTags([decomposed], [], { names: ["가나"] }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.tags, ["가나"]);
  // A new tag typed as jamo is sent composed.
  const fresh = await withFetch(answer(200, { total: 0, tags: [] }), () => resolveUserTags([decomposed], [], { names: [] }));
  assert.deepEqual(fresh.tags, ["가나"]);
  const official = await withFetch(answer(200, { tags: [{ name: "   " }, { name: "" }, { name: "가", usageCount: 1 }] }), () => readOfficialTags());
  assert.deepEqual(official.names, ["가"]);
});

test("resolveUserTags: an existing tag whose server name has surrounding spaces is sent without them", async () => {
  const r = await withFetch(answer(200, { tags: [] }), () => resolveUserTags(["rpg"], [], { names: [" RPG "] }));
  assert.deepEqual(r.tags, ["RPG"]);
  assert.deepEqual(r.matched, [{ from: "rpg", to: "RPG" }]);
});

test("resolveUserTags: searches with the server's maximum page, and says when a full page may have hidden the tag", async () => {
  let limit;
  assert.equal(TAG_SEARCH_LIMIT, 100, "g2-sync caps the search at 100");
  const page = Array.from({ length: TAG_SEARCH_LIMIT }, (_, i) => ({ id: i, name: `rpg variant ${i}` }));
  const handler = async (url) => {
    limit = new URL(url).searchParams.get("limit");
    return json(200, { total: TAG_SEARCH_LIMIT, tags: page });
  };
  const r = await withFetch(handler, () => resolveUserTags(["RPG"], [], { names: [] }));
  assert.equal(limit, String(TAG_SEARCH_LIMIT));
  assert.equal(r.ok, true);
  assert.deepEqual(r.tags, ["RPG"]);
  assert.match(r.notices.join("\n"), new RegExp(`maximum of ${TAG_SEARCH_LIMIT} results without an exact match for "RPG".*may have been missed; those tags were treated as new tags`));
  // One short of a full page: nothing may be hidden.
  const almost = await withFetch(answer(200, { tags: page.slice(1) }), () => resolveUserTags(["RPG"], [], { names: [] }));
  assert.deepEqual(almost.notices, []);
  const short = await withFetch(answer(200, { total: 1, tags: [{ id: 1, name: "rpg variant" }] }), () => resolveUserTags(["RPG"], [], { names: [] }));
  assert.deepEqual(short.notices, []);
});

test("tagOptionsOf: only the TAG_OPTIONS_SHOWN most used official tags are offered", async () => {
  const n = TAG_OPTIONS_SHOWN + 5;
  // Listed least used first, so the order has to come from the sort.
  const tags = Array.from({ length: n }, (_, i) => ({ id: i, name: `tag${i}`, usageCount: i }));
  const official = await withFetch(answer(200, { tags }), () => readOfficialTags());
  const options = tagOptionsOf(official);
  assert.equal(options.length, TAG_OPTIONS_SHOWN);
  assert.equal(options[0], `tag${n - 1}`);
  assert.equal(options.at(-1), `tag${n - TAG_OPTIONS_SHOWN}`);
});

test("readOfficialTags / tagOptionsOf: most used first, entries without a name and system tags left out", async () => {
  const body = {
    total: 5,
    tags: [
      { id: 1, name: "Puzzle", usageCount: 2 },
      { id: 2, usageCount: 99 },
      { id: 3, name: "__MSU", usageCount: 50 },
      { id: 4, name: "Action", usageCount: 9 },
      { id: 5, name: "Casual" },
    ],
  };
  const official = await withFetch(answer(200, body), () => readOfficialTags());
  assert.deepEqual(official.names, ["Action", "Puzzle", "Casual"]);
  assert.deepEqual(tagOptionsOf(official), ["Action", "Puzzle", "Casual"]);
  const down = await withFetch(answer(503, {}), () => readOfficialTags());
  assert.equal(down.names, null);
  assert.equal(tagOptionsOf(down), null);
});

test("reservedTags: a system tag is one after trimming", () => {
  assert.deepEqual(reservedTags([" __MSU", "rpg", "__9C ", "a__b"]), [" __MSU", "__9C "]);
  assert.deepEqual(reservedTags(undefined), []);
});

test("resolveUserTags: official tags, then the game's own tags, then the server search; a matched tag skips the new-tag rule", async () => {
  const searched = [];
  const handler = async (url) => {
    const u = new URL(url);
    searched.push(u.searchParams.get("tag"));
    return new Response(JSON.stringify({ total: 1, tags: [{ id: 1, name: "Hack-and-Slash", usageCount: 3 }, { id: 2, name: "__MSU", usageCount: 1 }] }), { status: 200 });
  };
  const ok = await withFetch(handler, () => resolveUserTags(["sci-fi", "MY TAG", "hack-and-slash", "a"], ["My Tag"], { names: ["Sci-Fi"] }));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(ok.tags, ["Sci-Fi", "My Tag", "Hack-and-Slash", "a"]);
  assert.deepEqual(ok.matched, [
    { from: "sci-fi", to: "Sci-Fi" },
    { from: "MY TAG", to: "My Tag" },
    { from: "hack-and-slash", to: "Hack-and-Slash" },
  ]);
  assert.deepEqual(searched, ["hack-and-slash"], "known tags and 1-character tags are not searched for");
  assert.deepEqual(ok.notices, []);
});

test("resolveUserTags: a system tag on the game or in the search never matches", async () => {
  const handler = answer(200, { total: 1, tags: [{ id: 2, name: "__MSU", usageCount: 1 }] });
  const r = await withFetch(handler, () => resolveUserTags(["__review_required", "__msu"], ["__review_required"], { names: [] }));
  assert.equal(r.ok, false);
  assert.deepEqual(r.rejected.map((x) => x.tag), ["__review_required", "__msu"]);
});

test("resolveUserTags: each failed list says what was still matched", async () => {
  // Official list read, search down: official + on-game matches still apply.
  const searchDown = await withFetch(answer(503, {}), () => resolveUserTags(["action", "brand new"], ["Mine"], { names: ["Action"] }));
  assert.equal(searchDown.ok, true);
  assert.deepEqual(searchDown.tags, ["Action", "brand new"]);
  assert.equal(searchDown.notices.length, 1);
  assert.match(searchDown.notices[0], /tag search could not be read \(GET \/v1\/verse-tag\/search: HTTP 503\); tags were matched only against the official tag list and the tags already on the game/);
  // Official list down, search up: the search match still applies.
  const officialDown = await withFetch(answer(200, { total: 1, tags: [{ id: 9, name: "Sci-Fi" }] }), () =>
    resolveUserTags(["sci-fi"], [], { names: null, reason: "GET /v1/verse-tag/tags: HTTP 503" }),
  );
  assert.equal(officialDown.ok, true);
  assert.deepEqual(officialDown.tags, ["Sci-Fi"]);
  assert.equal(officialDown.notices.length, 1);
  assert.match(officialDown.notices[0], /official tag list could not be read .*HTTP 503.*matched only against the tags already on the game and the server's tag search/);
});

test("rejectedTagsHint: says the lists were down when they were, so the refusal does not read as permanent", () => {
  const rejected = [{ tag: "Sci-Fi", reason: "only letters" }];
  assert.doesNotMatch(rejectedTagsHint(rejected, ["Action"]), /could not be read|came back full/);
  assert.match(rejectedTagsHint(rejected, null, { listsDown: true, maybeHidden: [] }), /could not be read just now/);
  assert.match(rejectedTagsHint(rejected, null, { listsDown: false, maybeHidden: ["Sci-Fi"] }), /search came back full for "Sci-Fi".*pass it with its existing spelling exactly/);
});

test("resolveUserTags: a refused tag whose search came back full is flagged, so the refusal says it may exist", async () => {
  const page = Array.from({ length: TAG_SEARCH_LIMIT }, (_, i) => ({ id: i, name: `sci-fi ${i}` }));
  const r = await withFetch(answer(200, { tags: page }), () => resolveUserTags(["Sci-Fi"], [], { names: [] }));
  assert.equal(r.ok, false);
  assert.deepEqual(r.unsure, { listsDown: false, maybeHidden: ["Sci-Fi"] });
  const down = await withFetch(answer(503, {}), () => resolveUserTags(["Sci-Fi"], [], { names: [] }));
  assert.deepEqual(down.unsure, { listsDown: true, maybeHidden: [] });
});

// ── theme colors: when ──

test("themeColorSource: the web's rule for when a media change reads the theme colors again", () => {
  const cover = "https://contents.verse8.io/verses/old.png";
  const video = "https://v/a.mp4";
  const cases = [
    // [input, expected]
    [{ newImagePath: "/p/c.png", newVideo: false }, { source: { kind: "file", path: "/p/c.png" }, standsInForVideo: false }],
    [{ newImageUrl: "https://x/c.png", newVideo: false, currentImageUrl: cover }, { source: { kind: "url", url: "https://x/c.png" }, standsInForVideo: false }],
    // A new video: the cover stands in for its first frame — the new cover first.
    [{ newVideo: true, currentImageUrl: cover }, { source: { kind: "url", url: cover }, standsInForVideo: true }],
    [{ newImageUrl: "https://x/c.png", newVideo: true, currentImageUrl: cover }, { source: { kind: "url", url: "https://x/c.png" }, standsInForVideo: true }],
    [{ newVideo: true }, null],
    // The video removed: from the cover, the new one first.
    [{ newVideo: false, clearVideo: true, currentImageUrl: cover, currentVideoUrl: video }, { source: { kind: "url", url: cover }, standsInForVideo: false }],
    [{ newImageUrl: "https://x/c.png", newVideo: false, clearVideo: true, currentImageUrl: cover, currentVideoUrl: video }, { source: { kind: "url", url: "https://x/c.png" }, standsInForVideo: false }],
    // Clearing a video that was never there changes nothing.
    [{ newVideo: false, clearVideo: true, currentImageUrl: cover }, null],
    // A new cover while the video stays: the colors stay with the video.
    [{ newImageUrl: "https://x/c.png", newVideo: false, currentImageUrl: cover, currentVideoUrl: video }, null],
    [{ newVideo: false, currentImageUrl: cover }, null],
  ];
  for (const [input, expected] of cases) assert.deepEqual(themeColorSource(input), expected, JSON.stringify(input));
});

// ── theme colors: the read ──

test("readThemeColors: maps the four quarters to primary…quaternary and sends a typed image file", async () => {
  let sent;
  const handler = async (url, init) => {
    sent = { url: new URL(url), file: init.body.get("image"), auth: init.headers?.Authorization };
    return new Response(JSON.stringify({ imageQuadrants: QUADS }), { status: 200 });
  };
  const ok = await withFetch(handler, () => readThemeColors({ kind: "file", path: "/p/cover.webp" }, new Uint8Array([1, 2, 3])));
  assert.deepEqual(ok, { ok: true, colors: { primary: "#000000", secondary: "#111111", tertiary: "#222222", quaternary: "#333333" } });
  assert.equal(sent.url.href, "https://verse8.io/api/analyze-image");
  assert.equal(sent.auth, undefined);
  assert.equal(sent.file.type, "image/webp");
  assert.equal(sent.file.name, "cover.webp");
});

test("readThemeColors: a 500, an odd answer or a network error is a reason, not a throw", async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const file = { kind: "file", path: "/p/c.png" };
  const bad = await withFetch(answer(500, { error: "Input buffer contains unsupported image format" }), () => readThemeColors(file, bytes));
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /HTTP 500/);
  // Each check alone: four non-hex values, and three valid ones.
  for (const q of [["red", "green", "blue", "gray"], QUADS.slice(0, 3)]) {
    const odd = await withFetch(answer(200, { imageQuadrants: q }), () => readThemeColors(file, bytes));
    assert.equal(odd.ok, false, JSON.stringify(q));
    assert.match(odd.reason, /unexpected answer/);
  }
  const thrown = await withFetch(async () => { throw new Error("ECONNRESET"); }, () => readThemeColors(file, bytes));
  assert.equal(thrown.ok, false);
  assert.match(thrown.reason, /ECONNRESET/);
});

test("readThemeColors: a hosted cover is downloaded over https without credentials and redirects, typed from its answer", async () => {
  const seen = [];
  const handler = async (url, init = {}) => {
    const u = new URL(url);
    seen.push({ path: u.pathname, auth: init.headers?.Authorization, redirect: init.redirect, file: init.body instanceof FormData ? init.body.get("image") : null });
    if (u.pathname === "/c") return new Response(new Uint8Array([9, 9]), { status: 200, headers: { "content-type": "image/jpeg" } });
    return new Response(JSON.stringify({ imageQuadrants: QUADS }), { status: 200 });
  };
  const ok = await withFetch(handler, () => readThemeColors({ kind: "url", url: "https://contents.verse8.io/c" }));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(seen.map((s) => s.path), ["/c", "/api/analyze-image"]);
  assert.ok(seen.every((s) => s.auth === undefined));
  assert.equal(seen[0].redirect, "manual", "a redirect is not followed");
  assert.equal(seen[1].file.type, "image/jpeg");
  assert.equal(seen[1].file.name, "cover.jpg");
});

test("readThemeColors: an oversized cover is refused by its header and while it streams without one", async () => {
  const declared = await withFetch(async () => new Response("x", { status: 200, headers: { "content-length": String(MAX_IMAGE_BYTES + 1) } }), () =>
    readThemeColors({ kind: "url", url: "https://contents.verse8.io/big.png" }),
  );
  assert.equal(declared.ok, false);
  assert.match(declared.reason, new RegExp(`larger than ${MAX_IMAGE_BYTES} bytes`));
  // No Content-Length: chunks of a quarter of the limit, so the read must stop
  // right after the chunk that passes it (the fifth), plus at most the one
  // the stream had queued ahead.
  const CHUNK = Math.ceil(MAX_IMAGE_BYTES / 4);
  const chunksToPass = Math.floor(MAX_IMAGE_BYTES / CHUNK) + 1;
  let pulled = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(c) {
      pulled++;
      c.enqueue(new Uint8Array(CHUNK));
    },
    cancel() {
      cancelled = true;
    },
  });
  const streamed = await withFetch(async () => new Response(stream, { status: 200 }), () => readThemeColors({ kind: "url", url: "https://contents.verse8.io/endless.png" }));
  assert.equal(streamed.ok, false);
  assert.match(streamed.reason, /larger than/);
  assert.ok(pulled <= chunksToPass + 1, `stopped early (${pulled} chunks)`);
  assert.equal(cancelled, true);
});

test("readThemeColors: only https covers on a verse8 content host are downloaded", async () => {
  let called = 0;
  const handler = async () => {
    called++;
    return new Response("{}", { status: 200 });
  };
  for (const url of [
    "https://cdn.example.com/c.png",
    "https://verse8.io.evil.example/c.png",
    "http://contents.verse8.io/c.png",
    "file:///etc/passwd",
    "https://127.0.0.1/c.png",
    "https://localhost/c.png",
    "https://169.254.169.254/latest",
    "https://[::1]/c.png",
    "https://192.168.0.2/c.png",
  ]) {
    const r = await withFetch(handler, () => readThemeColors({ kind: "url", url }));
    assert.equal(r.ok, false, url);
    assert.match(r.reason, /not on a verse8 content host/, url);
  }
  assert.equal(called, 0);
  assert.equal(isCoverHost("contents.verse8.io"), true);
  assert.equal(isCoverHost("verse8.io"), true);
  assert.equal(isCoverHost("notverse8.io"), false);
  assert.equal(isPrivateHost("contents.verse8.io"), false);
  assert.equal(isPrivateHost("10.1.2.3"), true);
  assert.equal(isPrivateHost("172.20.0.1"), true);
  assert.equal(isPrivateHost("172.32.0.1"), false);
});

// The private-address check is a second guard: every literal address and
// `localhost` already fails the *.verse8.io check above, so it is asserted
// on its own here, branch by branch.
test("isPrivateHost: each local, private, link-local and CGNAT range, IPv4 and IPv6", () => {
  for (const h of ["0.0.0.0", "localhost", "a.localhost", "127.0.0.1", "10.1.2.3", "169.254.1.1", "172.16.0.1", "192.168.1.1", "100.64.0.1", "::", "[::1]", "fd00::1", "fc00::1", "fe80::1", "::ffff:127.0.0.1"]) {
    assert.equal(isPrivateHost(h), true, h);
  }
  for (const h of ["100.128.0.1", "172.32.0.1", "8.8.8.8", "2001:db8::1", "contents.verse8.io"]) assert.equal(isPrivateHost(h), false, h);
});

test("readThemeColors: a cover URL that redirects is refused and said so; a non-JSON list answer is named as such", async () => {
  const redirected = await withFetch(async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/c.png" } }), () =>
    readThemeColors({ kind: "url", url: "https://contents.verse8.io/c.png" }),
  );
  assert.equal(redirected.ok, false);
  assert.match(redirected.reason, /redirects; redirects are not followed/);
  const html = await withFetch(async () => new Response("<html>maintenance</html>", { status: 200 }), () => readReleaseTypeOptions());
  assert.equal(html.fromServer, false);
  assert.match(html.reason, /the answer was not JSON \(HTTP 200\)/);
  const empty = await withFetch(async () => new Response("", { status: 200 }), () => readReleaseTypeOptions());
  assert.match(empty.reason, /empty answer/);
});
