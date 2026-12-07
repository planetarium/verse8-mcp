// publishInfo: the publish-dialog details the web fills in from the server —
// the web's new-tag rule, when a media change reads the theme colors again,
// and the color read itself. fetch is mocked.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  newTagProblem,
  readThemeColors,
  resolveUserTags,
  themeColorSource,
} from "../../dist/tools/publishInfo.js";

function withFetch(handler, fn) {
  const saved = globalThis.fetch;
  globalThis.fetch = handler;
  return Promise.resolve(fn()).finally(() => {
    globalThis.fetch = saved;
  });
}

test("newTagProblem: the web's rule — ≤15 characters of Hangul, Latin, digits, kana, CJK and spaces", () => {
  for (const ok of ["Action", "퍼즐 게임", "ぱずる", "カタカナ", "冒険", "Top 10", "x".repeat(15), "  padded  "]) {
    assert.equal(newTagProblem(ok), null, ok);
  }
  assert.match(newTagProblem("x".repeat(16)), /longer than 15/);
  for (const bad of ["sci-fi", "C++", "🎮 game", "under_score", "a.b"]) assert.match(newTagProblem(bad), /only letters/, bad);
  assert.equal(newTagProblem("   "), "empty");
});

test("resolveUserTags: official tags, then the game's own tags, then the server search; a matched tag skips the new-tag rule", async () => {
  const searched = [];
  const handler = async (url) => {
    const u = new URL(url);
    searched.push(u.searchParams.get("tag"));
    return new Response(JSON.stringify({ total: 1, tags: [{ id: 1, name: "Hack-and-Slash", usageCount: 3 }, { id: 2, name: "__MSU", usageCount: 1 }] }), { status: 200 });
  };
  const r = await withFetch(handler, () => resolveUserTags(["sci-fi", "MY TAG", "hack-and-slash", "__msu"], ["My Tag", "__review_required"], { names: ["Sci-Fi"] }));
  // "__msu" would be refused by the callers before; here it must not match a system tag.
  assert.equal(r.ok, false);
  assert.deepEqual(r.rejected.map((x) => x.tag), ["__msu"]);
  const ok = await withFetch(handler, () => resolveUserTags(["sci-fi", "MY TAG", "hack-and-slash"], ["My Tag"], { names: ["Sci-Fi"] }));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(ok.tags, ["Sci-Fi", "My Tag", "Hack-and-Slash"]);
  assert.deepEqual(ok.matched, [
    { from: "sci-fi", to: "Sci-Fi" },
    { from: "MY TAG", to: "My Tag" },
    { from: "hack-and-slash", to: "Hack-and-Slash" },
  ]);
  assert.ok(!searched.includes("sci-fi") && !searched.includes("MY TAG"), "known tags are not searched for");
  assert.deepEqual(ok.warnings, []);
});

test("themeColorSource: the web's rule for when a media change reads the theme colors again", () => {
  const cover = "https://contents.verse8.io/verses/old.png";
  // First deploy / no video: the new cover.
  assert.deepEqual(themeColorSource({ newImagePath: "/p/c.png", newVideo: false }), { source: { kind: "file", path: "/p/c.png" }, standsInForVideo: false });
  assert.deepEqual(themeColorSource({ newImageUrl: "https://x/c.png", newVideo: false, currentImageUrl: cover }), { source: { kind: "url", url: "https://x/c.png" }, standsInForVideo: false });
  // A new video: the web reads its frame; the cover stands in.
  assert.deepEqual(themeColorSource({ newVideo: true, currentImageUrl: cover }), { source: { kind: "url", url: cover }, standsInForVideo: true });
  // The video removed: from the cover.
  assert.deepEqual(themeColorSource({ newVideo: false, clearVideo: true, currentImageUrl: cover, currentVideoUrl: "https://v/a.mp4" }), { source: { kind: "url", url: cover }, standsInForVideo: false });
  // A new cover while the video stays: nothing.
  assert.equal(themeColorSource({ newImageUrl: "https://x/c.png", newVideo: false, currentImageUrl: cover, currentVideoUrl: "https://v/a.mp4" }), null);
  // Nothing the listing shows changes.
  assert.equal(themeColorSource({ newVideo: false, currentImageUrl: cover }), null);
});

test("readThemeColors: maps the four quarters to primary…quaternary; a 500 or an odd answer is a reason, not a throw", async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const answer = (status, body) => async () => new Response(JSON.stringify(body), { status });
  const ok = await withFetch(answer(200, { imageQuadrants: ["#000000", "#111111", "#222222", "#333333"] }), () => readThemeColors({ kind: "file", path: "/unused" }, bytes));
  assert.deepEqual(ok, { ok: true, colors: { primary: "#000000", secondary: "#111111", tertiary: "#222222", quaternary: "#333333" } });
  const bad = await withFetch(answer(500, { error: "Input buffer contains unsupported image format" }), () => readThemeColors({ kind: "file", path: "/unused" }, bytes));
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /HTTP 500/);
  const odd = await withFetch(answer(200, { imageQuadrants: ["red"] }), () => readThemeColors({ kind: "file", path: "/unused" }, bytes));
  assert.equal(odd.ok, false);
  const thrown = await withFetch(async () => { throw new Error("ECONNRESET"); }, () => readThemeColors({ kind: "file", path: "/unused" }, bytes));
  assert.equal(thrown.ok, false);
  assert.match(thrown.reason, /ECONNRESET/);
});

test("readThemeColors: a hosted cover is downloaded without credentials; non-http schemes and oversized images are not read", async () => {
  const seen = [];
  const handler = async (url, init = {}) => {
    const u = new URL(url);
    seen.push({ path: u.pathname, auth: init.headers?.Authorization });
    if (u.pathname === "/big.png") return new Response("x", { status: 200, headers: { "content-length": String(5_000_000) } });
    if (u.pathname === "/c.png") return new Response(new Uint8Array([9, 9]), { status: 200 });
    return new Response(JSON.stringify({ imageQuadrants: ["#000000", "#111111", "#222222", "#333333"] }), { status: 200 });
  };
  const ok = await withFetch(handler, () => readThemeColors({ kind: "url", url: "https://cdn.example.com/c.png" }));
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(seen.map((s) => s.path), ["/c.png", "/api/analyze-image"]);
  assert.ok(seen.every((s) => s.auth === undefined));
  const big = await withFetch(handler, () => readThemeColors({ kind: "url", url: "https://cdn.example.com/big.png" }));
  assert.equal(big.ok, false);
  assert.match(big.reason, /larger than/);
  const file = await withFetch(handler, () => readThemeColors({ kind: "url", url: "file:///etc/passwd" }));
  assert.equal(file.ok, false);
  assert.match(file.reason, /unsupported scheme/);
});
