// publishInfo: the publish-dialog details the web fills in from the server —
// the release note types and tags it lists, the web's new-tag rule, when a
// media change reads the theme colors again, and the color read itself.
// fetch is mocked.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  COVER_DOWNLOAD_TIMEOUT_MS,
  COVER_HOST,
  coverDownloadUrl,
  GENERATED_ASSET_HOST,
  RELEASE_TYPES_FAILURE_TTL_MS,
  RELEASE_TYPES_TTL_MS,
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
import { PUBLISH_LIST_TIMEOUT_MS, TAG_SEARCH_LIMIT } from "../../dist/api/v8MemeApi.js";
import { ANALYZE_IMAGE_TIMEOUT_MS, MAX_IMAGE_BYTES } from "../../dist/api/verse8Web.js";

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

test("readReleaseTypeOptions: a failure is remembered for RELEASE_TYPES_FAILURE_TTL_MS, a good answer for RELEASE_TYPES_TTL_MS, then each is asked again", async () => {
  let calls = 0;
  const answers = [() => json(503, {}), () => json(200, { releaseType: ALL_TYPES }), () => json(200, { releaseType: ["New"] })];
  const handler = async () => {
    calls++;
    return answers[Math.min(calls - 1, answers.length - 1)]();
  };
  const t0 = 1_000_000;
  await withFetch(handler, async () => {
    assert.equal((await readReleaseTypeOptions(t0)).fromServer, false);
    assert.equal((await readReleaseTypeOptions(t0 + RELEASE_TYPES_FAILURE_TTL_MS - 1)).fromServer, false, "still the remembered failure");
    assert.equal(calls, 1);
    const t1 = t0 + RELEASE_TYPES_FAILURE_TTL_MS;
    assert.equal((await readReleaseTypeOptions(t1)).fromServer, true);
    assert.deepEqual((await readReleaseTypeOptions(t1 + RELEASE_TYPES_TTL_MS - 1)).types, ALL_TYPES, "still the remembered answer");
    assert.equal(calls, 2);
    // Past the TTL a type the server dropped is no longer offered.
    assert.deepEqual((await readReleaseTypeOptions(t1 + RELEASE_TYPES_TTL_MS)).types, ["New"]);
    assert.equal(calls, 3);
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

test("newTagProblem: names the characters the web's tag picker refuses", () => {
  for (const [tag, ch] of [["ゲーム", "ー"], ["ヴァン", "ヴ"], ["ぁい", "ぁ"], ["ァイ", "ァ"], ["ヵ所", "ヵ"], ["ヶ月", "ヶ"], ["Café", "é"]]) {
    const why = newTagProblem(tag);
    assert.ok(why.includes(`"${ch}"`), `${tag}: ${why}`);
    assert.match(why, /web's tag picker does not allow/);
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

test("resolveUserTags: a system tag on the game or in the search never matches (the callers refuse `__` tags before)", async () => {
  const handler = answer(200, { total: 1, tags: [{ id: 2, name: "__MSU", usageCount: 1 }] });
  const r = await withFetch(handler, () => resolveUserTags(["__review_required", "__msu"], ["__review_required"], { names: [] }));
  assert.deepEqual(r.matched, [], "not matched to the system tags");
  assert.deepEqual(r.tags, ["__review_required", "__msu"]);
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

test("resolveUserTags: a new tag the web's tag picker could not type is sent as given with a notice; only an empty one is refused", async () => {
  const r = await withFetch(answer(200, { tags: [] }), () => resolveUserTags(["2026-x-mas", "Sci-Fi", "a tag longer than fifteen"], [], { names: [] }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.tags, ["2026-x-mas", "Sci-Fi", "a tag longer than fifteen"]);
  assert.equal(r.notices.length, 1);
  assert.match(r.notices[0], /could not create are sent as given, since the server takes them: "2026-x-mas" .*"-".*"Sci-Fi".*"a tag longer than fifteen" \(longer than 15 characters\)/);
  const empty = await withFetch(answer(200, { tags: [] }), () => resolveUserTags(["RPG", "  "], [], { names: ["RPG"] }));
  assert.equal(empty.ok, false);
  assert.deepEqual(empty.rejected, [{ tag: "  ", reason: "empty" }]);
  assert.match(rejectedTagsHint(empty.rejected, ["RPG"]), /cannot be sent: "  " \(empty\).*one tag per item.*Existing tags: RPG/);
});

test("resolveUserTags: a tag with a comma is refused (the server splits tags on commas), whatever it would match", async () => {
  const r = await withFetch(answer(200, { tags: [{ id: 1, name: "RPG" }] }), () =>
    resolveUserTags(["RPG, Puzzle", "x,__MSU", "Action"], [], { names: ["RPG", "Action"] }),
  );
  assert.equal(r.ok, false);
  assert.deepEqual(r.rejected.map((x) => x.tag), ["RPG, Puzzle", "x,__MSU"]);
  assert.ok(r.rejected.every((x) => /contains a comma.*pass each tag as its own item/.test(x.reason)));
  assert.match(rejectedTagsHint(r.rejected, null), /"RPG, Puzzle" \(contains a comma/);
});

test("resolveUserTags: a full search page with no exact match → the tag is sent as new, and the notice says one may have been missed", async () => {
  const page = Array.from({ length: TAG_SEARCH_LIMIT }, (_, i) => ({ id: i, name: `sci-fi ${i}` }));
  const r = await withFetch(answer(200, { tags: page }), () => resolveUserTags(["Sci-Fi"], [], { names: [] }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.tags, ["Sci-Fi"]);
  assert.match(r.notices.join("\n"), /maximum of 100 results without an exact match for "Sci-Fi"/);
});

// ── theme colors: when ──

test("themeColorSource: the web's rule for when a media change reads the theme colors again", () => {
  const cover = "https://contents.verse8.io/verses/old.png";
  const video = "https://v/a.mp4";
  const cases = [
    // [input, expected]
    [{ newImagePath: "/p/c.png", newVideo: false }, { source: { kind: "file", path: "/p/c.png" }, standsInForVideo: false }],
    [{ newImageUrl: "https://x/c.png", newVideo: false, currentImageUrl: cover }, { source: { kind: "url", url: "https://x/c.png" }, standsInForVideo: false }],
    // A new video: the cover stands in for its frame about 2 s in — the new cover first.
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
  const ok = await withFetch(handler, () => readThemeColors({ kind: "url", url: "https://contents.verse8.net/c" }));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(seen.map((s) => s.path), ["/c", "/api/analyze-image"]);
  assert.ok(seen.every((s) => s.auth === undefined));
  assert.equal(seen[0].redirect, "manual", "a redirect is not followed");
  assert.equal(seen[1].file.type, "image/jpeg");
  assert.equal(seen[1].file.name, "cover.jpg");
});

test("readThemeColors: an oversized cover is refused by its header and while it streams without one", async () => {
  const declared = await withFetch(async () => new Response("x", { status: 200, headers: { "content-length": String(MAX_IMAGE_BYTES + 1) } }), () =>
    readThemeColors({ kind: "url", url: "https://contents.verse8.net/big.png" }),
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
  const streamed = await withFetch(async () => new Response(stream, { status: 200 }), () => readThemeColors({ kind: "url", url: "https://contents.verse8.net/endless.png" }));
  assert.equal(streamed.ok, false);
  assert.match(streamed.reason, /larger than/);
  assert.ok(pulled <= chunksToPass + 1, `stopped early (${pulled} chunks)`);
  assert.equal(cancelled, true);
});

// The real CDN (checked 2026-12-08): https://contents.verse8.net/<path> answers
// 200 with the image; https://contents.verse8.io/<path> answers 301 to the
// same path on .net. The handler below answers like that.
function cdnLike(seen) {
  return async (url, init = {}) => {
    const u = new URL(url);
    seen.push(`${u.host}${u.pathname}`);
    if (u.host === "contents.verse8.io") return new Response(null, { status: 301, headers: { location: `https://contents.verse8.net${u.pathname}` } });
    if (u.host === "contents.verse8.net") return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/jpeg" } });
    return new Response(JSON.stringify({ imageQuadrants: QUADS }), { status: 200 });
  };
}

test("readThemeColors: a contents.verse8.net cover is downloaded as is", async () => {
  const seen = [];
  const r = await withFetch(cdnLike(seen), () => readThemeColors({ kind: "url", url: "https://contents.verse8.net/verses/a/c.jpg" }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(seen, ["contents.verse8.net/verses/a/c.jpg", "verse8.io/api/analyze-image"]);
});

test("readThemeColors: a contents.verse8.io cover is read from contents.verse8.net (its 301 target) without asking .io", async () => {
  const seen = [];
  const r = await withFetch(cdnLike(seen), () => readThemeColors({ kind: "url", url: "https://contents.verse8.io/verses/a/c.jpg?v=1" }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(seen, ["contents.verse8.net/verses/a/c.jpg", "verse8.io/api/analyze-image"]);
  assert.equal(coverDownloadUrl("https://contents.verse8.io/x.png?v=1").href, "https://contents.verse8.net/x.png?v=1");
  assert.equal(COVER_HOST, "contents.verse8.net");
});

test("readThemeColors: a generated asset on agent8-games.verse8.io (image_asset_generate / verse8_upload_asset) is downloaded as is", async () => {
  const seen = [];
  const handler = async (url) => {
    const u = new URL(url);
    seen.push(`${u.host}${u.pathname}`);
    if (u.host === "agent8-games.verse8.io") return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } });
    return new Response(JSON.stringify({ imageQuadrants: QUADS }), { status: 200 });
  };
  const url = "https://agent8-games.verse8.io/0xabc-1700000000000/mcp-uploads/static-assets/cover-1710000000000.png";
  const r = await withFetch(handler, () => readThemeColors({ kind: "url", url }));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(seen, ["agent8-games.verse8.io/0xabc-1700000000000/mcp-uploads/static-assets/cover-1710000000000.png", "verse8.io/api/analyze-image"]);
  assert.equal(coverDownloadUrl(url).href, url);
  assert.equal(GENERATED_ASSET_HOST, "agent8-games.verse8.io");
});

test("readThemeColors: no other host, scheme, port or credentials is downloaded from", async () => {
  let called = 0;
  const handler = async () => {
    called++;
    return new Response("{}", { status: 200 });
  };
  for (const url of [
    "https://cdn.example.com/c.png",
    "https://verse8.io/c.png",
    "https://gitlab.verse8.io/c.png",
    "https://v8-meme-api.verse8.io/c.png",
    "https://contents.verse8.net.evil.example/c.png",
    "http://contents.verse8.net/c.png",
    "https://contents.verse8.net:8443/c.png",
    "https://user:pw@contents.verse8.net/c.png",
    "file:///etc/passwd",
    "https://127.0.0.1/c.png",
    "https://localhost/c.png",
    "not a url",
  ]) {
    const r = await withFetch(handler, () => readThemeColors({ kind: "url", url }));
    assert.equal(r.ok, false, url);
    assert.match(r.reason, /not on the verse8 content CDN \(https:\/\/contents\.verse8\.net\)/, url);
    assert.equal(coverDownloadUrl(url), null, url);
  }
  assert.equal(called, 0);
});

test("readThemeColors: a cover URL that redirects is refused and said so; a non-JSON list answer is named as such", async () => {
  const redirected = await withFetch(async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/c.png" } }), () =>
    readThemeColors({ kind: "url", url: "https://contents.verse8.net/c.png" }),
  );
  assert.equal(redirected.ok, false);
  assert.match(redirected.reason, /redirects; redirects are not followed/);
  const html = await withFetch(async () => new Response("<html>maintenance</html>", { status: 200 }), () => readReleaseTypeOptions());
  assert.equal(html.fromServer, false);
  assert.match(html.reason, /the answer was not JSON \(HTTP 200\)/);
  const empty = await withFetch(async () => new Response("", { status: 200 }), () => readReleaseTypeOptions());
  assert.match(empty.reason, /empty answer/);
});

// ── time limits: a list or color read that never answers is cut off ──

/** A fetch that never answers; it rejects only when its signal aborts. */
const hangingFetch = () => (_url, init = {}) =>
  new Promise((_resolve, reject) => {
    const fail = () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" }));
    if (init.signal?.aborted) return fail();
    init.signal?.addEventListener("abort", fail);
  });
/** A fetch that answers 200 at once, then never finishes the body until its signal aborts. */
const stallingBodyFetch = () => async (_url, init = {}) => {
  const stream = new ReadableStream({
    start(c) {
      init.signal?.addEventListener("abort", () => c.error(new Error("aborted")));
    },
  });
  return new Response(stream, { status: 200 });
};
const settle = () => new Promise((r) => setImmediate(r));

test("time limits: the release-type list gives up after PUBLISH_LIST_TIMEOUT_MS, also while its body is read, and falls back", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const fetcher of [hangingFetch(), stallingBodyFetch()]) {
    const r = await withFetch(fetcher, async () => {
      const p = readReleaseTypeOptions();
      await settle();
      t.mock.timers.tick(PUBLISH_LIST_TIMEOUT_MS);
      return p;
    });
    assert.equal(r.fromServer, false);
    assert.deepEqual(r.types, ALL_TYPES);
    assert.match(r.reason, new RegExp(`no answer within ${PUBLISH_LIST_TIMEOUT_MS / 1000} s`));
  }
});

test("time limits: a cover download gives up after COVER_DOWNLOAD_TIMEOUT_MS", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const r = await withFetch(hangingFetch(), async () => {
    const p = readThemeColors({ kind: "url", url: "https://contents.verse8.net/c.png" });
    await settle();
    t.mock.timers.tick(COVER_DOWNLOAD_TIMEOUT_MS);
    return p;
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, new RegExp(`download: no answer within ${COVER_DOWNLOAD_TIMEOUT_MS / 1000} s`));
});

test("time limits: the color analysis gives up after ANALYZE_IMAGE_TIMEOUT_MS", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const r = await withFetch(hangingFetch(), async () => {
    const p = readThemeColors({ kind: "file", path: "/p/c.png" }, new Uint8Array([1, 2, 3]));
    await settle();
    t.mock.timers.tick(ANALYZE_IMAGE_TIMEOUT_MS);
    return p;
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, new RegExp(`no answer within ${ANALYZE_IMAGE_TIMEOUT_MS / 1000} s`));
});
