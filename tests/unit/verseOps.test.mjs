// verse8_verse: read / edit a published verse's listing and release notes.
// fetch is mocked. Changing actions must not call any write route without
// the preview's planId, and an update must always carry the current visibility.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { runVerseOps, verseOpsInputSchema } from "../../dist/tools/verseOps.js";
import { resetPublishListCache } from "../../dist/tools/publishInfo.js";
import { createServer } from "../../dist/server.js";

const VERSE = "0xabcdef0000000000000000000000000000000001-1700000000000";

function project({ withVerse = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verse8-vops-"));
  if (withVerse) fs.writeFileSync(path.join(dir, ".env"), `VITE_AGENT8_ACCOUNT=0xabc\nVITE_AGENT8_VERSE=${VERSE}\n`);
  fs.writeFileSync(path.join(dir, "cover.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));
  return dir;
}

function json(status, body) {
  return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** The publish-dialog lists an update reads (publishInfo), answered as the server does unless a test routes them. */
const PUBLISH_LIST_ROUTES = {
  "GET /v1/verse/releaseType": () => json(200, { releaseType: ["New", "Improvements", "Balance", "Events", "Compatibility", "BugFixes"] }),
  "GET /v1/verse-tag/tags": () => json(200, { total: 1, tags: [{ id: 1, name: "Action", usageCount: 9 }] }),
  "GET /v1/verse-tag/search": () => json(200, { total: 0, tags: [] }),
};

const LIVE = {
  verseId: VERSE,
  verseShortId: "abc1234",
  title: "Old",
  description: "d",
  shortDescription: "",
  imageUrl: "https://contents.verse8.io/verses/x/old.png",
  videoUrl: null,
  tag: ["RPG", "__review_required"],
  visibility: "Private",
  isPublic: false,
  reviewStatus: "PASSED",
  allowRemix: false,
  isMobileSupported: false,
  orientation: null,
  isOwner: true,
  enableAds: true,
  admobRewardedAndroidAdUnitId: "secret-ish",
};

async function withApi(routes, f) {
  resetPublishListCache();
  const saved = { fetch: globalThis.fetch, tok: process.env.VERSE8_ACCESS_TOKEN };
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    let body = init.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        /* keep */
      }
    }
    calls.push({ method, path: u.pathname, query: u.searchParams, body, auth: init.headers?.Authorization });
    const r = routes[`${method} ${u.pathname}`] ?? PUBLISH_LIST_ROUTES[`${method} ${u.pathname}`];
    return r ? r(u, body) : json(599, { message: `unrouted ${method} ${u.pathname}` });
  };
  process.env.VERSE8_ACCESS_TOKEN = "tok";
  try {
    return await f(calls);
  } finally {
    globalThis.fetch = saved.fetch;
    if (saved.tok === undefined) delete process.env.VERSE8_ACCESS_TOKEN;
    else process.env.VERSE8_ACCESS_TOKEN = saved.tok;
  }
}

// Widening the visibility also asks the user after the planId matched
// (userConfirmGate.test.mjs covers that step); here the user says Run.
const USER_RUNS = { canAsk: true, ask: async () => ({ action: "accept", content: { choice: "Run" } }) };
const run = (dir, input) => runVerseOps(verseOpsInputSchema.parse({ projectDir: dir, ...input }), dir, USER_RUNS);
// The theme color read (POST /api/analyze-image) stores nothing: not a write.
// It does send the cover out, so the tests count it on its own.
const writes = (calls) => calls.filter((c) => c.method !== "GET" && c.path !== "/api/analyze-image");
const analyzeCalls = (calls) => calls.filter((c) => c.path === "/api/analyze-image");

// Preview, then run with the planId the preview returned (as a host does
// after the user approved). Without a planId (refusal / no-op) the preview's
// answer is returned.
const planned = (runner) => async (dir, input) => {
  const pre = await runner(dir, input);
  if (!pre.planId) return pre;
  return runner(dir, { ...input, planId: pre.planId });
};
const runP = planned(run);

test("get: owner listing, trimmed (no ad-unit / admin fields)", async () => {
  const dir = project();
  await withApi({ "GET /v1/verse/verseId": () => json(200, LIVE) }, async (calls) => {
    const r = await run(dir, { action: "get" });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.verse.visibility, "Private");
    assert.equal(r.verse.enableAds, undefined);
    assert.equal(r.verse.admobRewardedAndroidAdUnitId, undefined);
    assert.equal(calls[0].query.get("verseId"), VERSE);
    assert.equal(calls[0].auth, "Bearer tok");
  });
});

test("get: not the owner → forbidden", async () => {
  const dir = project();
  await withApi({ "GET /v1/verse/verseId": () => json(200, { ...LIVE, isOwner: false }) }, async () => {
    assert.equal((await run(dir, { action: "get" })).error, "forbidden");
  });
});

test("mine: works without a verse in .env; asks for review info", async () => {
  const dir = project({ withVerse: false });
  await withApi(
    { "GET /v1/verse/my": () => json(200, { total: 1, page: 1, limit: 20, items: [{ ...LIVE, latestReleaseNote: { buildVersion: 2, reviewStatus: "APPROVED", reviewerNote: null, createdAt: "t" } }] }) },
    async (calls) => {
      const r = await run(dir, { action: "mine" });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.items[0].latestReleaseNote.reviewStatus, "APPROVED");
      assert.equal(calls[0].query.get("includeReview"), "true");
    },
  );
});

test("mine: works while .agent8.lock and .env name two games", async () => {
  const dir = project();
  fs.writeFileSync(path.join(dir, ".agent8.lock"), "VITE_AGENT8_VERSE=0xother-1\n");
  await withApi({ "GET /v1/verse/my": () => json(200, { total: 0, page: 1, limit: 20, items: [] }) }, async () => {
    assert.equal((await run(dir, { action: "get" })).error, "verse_identity_mismatch");
    assert.equal((await run(dir, { action: "mine" })).ok, true);
  });
});

test("update without planId: preview only — changes listed, current visibility kept, no write call", async () => {
  const dir = project();
  await withApi({ "GET /v1/verse/verseId": () => json(200, LIVE) }, async (calls) => {
    const r = await run(dir, { action: "update", title: "New title", tags: ["RPG", "Puzzle"], orientation: "auto", thumbnailPath: "cover.png" });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.dryRun, true);
    assert.deepEqual(
      r.changes.map((c) => c.field).sort(),
      ["imageUrl", "tag", "title"].sort(),
      "orientation auto == current null → no change",
    );
    assert.equal(r.publishBody.visibility, "Private");
    assert.equal(r.publishBody.sendNotificationToFollowers, false);
    assert.deepEqual(r.publishBody.tag, ["RPG", "Puzzle"]);
    assert.equal(r.publishBody.playUrl, undefined);
    assert.match(r.next, /planId/);
    assert.match(r.planId, /^v1\./);
    // A new cover reads the theme colors again when it runs; the preview
    // says from where instead of warning that they stay.
    assert.match(r.publishBody.colors, /^<analyze:.*cover\.png>$/);
    assert.ok(!r.warnings.some((w) => /theme colors/.test(w)), JSON.stringify(r.warnings));
    assert.deepEqual(writes(calls), []);
    assert.deepEqual(analyzeCalls(calls), [], "a preview sends the cover nowhere");
  });
});

test("update with the preview's planId: uploads the cover, then POSTs only changed fields + current visibility (never playUrl / isPublic)", async () => {
  const dir = project();
  await withApi(
    {
      "GET /v1/verse/verseId": () => json(200, LIVE),
      "POST /api/upload": () => json(200, { publicUrl: "https://contents.verse8.io/verses/x/new.png" }),
      "POST /api/analyze-image": () => json(200, { imageQuadrants: ["#010203", "#040506", "#070809", "#0a0b0c"] }),
      [`POST /v1/verse/update/${VERSE}`]: (_u, body) => json(201, { ...LIVE, ...body, reviewStatus: "PASSED" }),
    },
    async (calls) => {
      const r = await runP(dir, { action: "update", title: "New title", thumbnailPath: "cover.png", allowRemix: true });
      assert.equal(r.ok, true, JSON.stringify(r));
      const post = calls.find((c) => c.path === `/v1/verse/update/${VERSE}`);
      assert.deepEqual(post.body, {
        visibility: "Private",
        sendNotificationToFollowers: false,
        title: "New title",
        imageUrl: "https://contents.verse8.io/verses/x/new.png",
        allowRemix: true,
        // The new cover's theme colors, as the web editor's Save sends them.
        colors: { primary: "#010203", secondary: "#040506", tertiary: "#070809", quaternary: "#0a0b0c" },
      });
      const analyze = calls.find((c) => c.path === "/api/analyze-image");
      assert.equal(analyze.auth, undefined, "no token goes to the color route");
      assert.equal((await analyze.body.get("image").arrayBuffer()).byteLength, 8, "the cover file's bytes are analyzed");
      // The result says which colors were saved.
      assert.deepEqual(r.themeColors, post.body.colors);
      assert.equal(r.visibility, "Private");
      assert.ok(calls.findIndex((c) => c.path === "/api/upload") < calls.indexOf(post));
    },
  );
});

test("update: clearVideo sends videoUrl null; input checks run before any network call", async () => {
  const dir = project();
  await withApi({ "GET /v1/verse/verseId": () => json(200, { ...LIVE, videoUrl: "https://v/old.mp4" }) }, async (calls) => {
    const r = await run(dir, { action: "update", clearVideo: true });
    assert.deepEqual(r.changes, [{ field: "videoUrl", from: "https://v/old.mp4", to: null }]);
    const n = calls.length;
    assert.equal((await run(dir, { action: "update", tags: ["__MSU"] })).error, "invalid_input");
    assert.equal((await run(dir, { action: "update", thumbnailPath: "cover.png", imageUrl: "https://x/y.png" })).error, "invalid_input");
    assert.equal((await run(dir, { action: "update", videoPath: "nope.mp4" })).error, "file_not_found");
    assert.equal(calls.length, n);
  });
});

test("update tags: an existing tag in another letter case is sent with its spelling; a tag the web could not create is previewed with a notice; an empty one is refused before any write", async () => {
  const dir = project();
  await withApi({ "GET /v1/verse/verseId": () => json(200, LIVE) }, async (calls) => {
    const r = await run(dir, { action: "update", tags: ["action", " RPG  ", "rpg"] });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.publishBody.tag, ["Action", "RPG"], "official spelling, trimmed, case-insensitive duplicates dropped");
    const odd = await run(dir, { action: "update", tags: ["Sixteen chars xx", "2026-x-mas"] });
    assert.equal(odd.ok, true, JSON.stringify(odd));
    assert.deepEqual(odd.publishBody.tag, ["Sixteen chars xx", "2026-x-mas"]);
    assert.match(odd.notices.join("\n"), /could not create are sent as given/);
    const bad = await run(dir, { action: "update", tags: ["RPG", " "] });
    assert.equal(bad.error, "invalid_input");
    assert.deepEqual(bad.rejectedTags.map((t) => t.tag), [" "]);
    assert.deepEqual(bad.tagOptions, ["Action"]);
    assert.deepEqual(writes(calls), []);
  });
});

test("update: the color read fails during the run (500) → the update goes out without colors (no placeholder), with a warning", async () => {
  const dir = project();
  await withApi(
    {
      "GET /v1/verse/verseId": () => json(200, LIVE),
      "POST /api/upload": () => json(200, { publicUrl: "https://contents.verse8.io/verses/x/new.png" }),
      "POST /api/analyze-image": () => json(500, { error: "Invalid image" }),
      [`POST /v1/verse/update/${VERSE}`]: (_u, body) => json(201, { ...LIVE, ...body }),
    },
    async (calls) => {
      const r = await runP(dir, { action: "update", title: "New title", thumbnailPath: "cover.png" });
      assert.equal(r.ok, true, JSON.stringify(r));
      const post = calls.find((c) => c.path === `/v1/verse/update/${VERSE}`);
      assert.deepEqual(post.body, {
        visibility: "Private",
        sendNotificationToFollowers: false,
        title: "New title",
        imageUrl: "https://contents.verse8.io/verses/x/new.png",
      });
      assert.ok(r.warnings.some((w) => /theme colors could not be read .*HTTP 500/.test(w)), JSON.stringify(r.warnings));
      assert.equal("themeColors" in r, false, "no colors were saved");
    },
  );
});

test("update: a planId that does not match the preview → refused, and the cover is sent nowhere", async () => {
  const dir = project();
  await withApi({ "GET /v1/verse/verseId": () => json(200, LIVE) }, async (calls) => {
    const r = await run(dir, { action: "update", title: "New title", thumbnailPath: "cover.png", planId: "v1.0000000000000000" });
    assert.equal(r.ok, false);
    assert.deepEqual(writes(calls), []);
    assert.deepEqual(analyzeCalls(calls), []);
  });
});

test("update: the host cancels the call during the color read → no write, and the refusal says nothing was uploaded", async () => {
  const dir = project();
  let cancelled = false;
  const host = { canAsk: true, ask: async () => ({ action: "accept", content: { choice: "Run" } }), isCancelled: () => cancelled };
  await withApi(
    {
      "GET /v1/verse/verseId": () => json(200, LIVE),
      "GET /verses/x/hosted.png": () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } }),
      "POST /api/analyze-image": () => {
        cancelled = true; // the host's tool timeout passes while the colors are read
        return json(200, { imageQuadrants: ["#010203", "#040506", "#070809", "#0a0b0c"] });
      },
      [`POST /v1/verse/update/${VERSE}`]: (_u, body) => json(201, { ...LIVE, ...body }),
    },
    async (calls) => {
      const input = { action: "update", imageUrl: "https://contents.verse8.net/verses/x/hosted.png" };
      const pre = await run(dir, input);
      const r = await runVerseOps(verseOpsInputSchema.parse({ projectDir: dir, ...input, planId: pre.planId }), dir, host);
      assert.equal(r.ok, false, JSON.stringify(r));
      assert.equal(r.error, "confirm_unavailable");
      assert.match(r.hint, /^Nothing was changed: the host cancelled this tool call/);
      assert.doesNotMatch(r.hint, /already uploaded/);
      assert.deepEqual(writes(calls), []);
    },
  );
});

test("update: the game changes on the web while the colors are read (nothing uploaded) → the refusal does not claim an upload", async () => {
  const dir = project();
  let analyzed = false;
  await withApi(
    {
      "GET /v1/verse/verseId": () => json(200, analyzed ? { ...LIVE, visibility: "Unlisted" } : LIVE),
      "GET /verses/x/hosted.png": () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } }),
      "POST /api/analyze-image": () => {
        analyzed = true;
        return json(200, { imageQuadrants: ["#010203", "#040506", "#070809", "#0a0b0c"] });
      },
      [`POST /v1/verse/update/${VERSE}`]: (_u, body) => json(201, { ...LIVE, ...body }),
    },
    async (calls) => {
      const r = await runP(dir, { action: "update", imageUrl: "https://contents.verse8.net/verses/x/hosted.png" });
      assert.equal(r.error, "plan_mismatch", JSON.stringify(r));
      assert.match(r.hint, /^Nothing was changed: it changed while the theme colors were read/);
      assert.doesNotMatch(r.hint, /already uploaded/);
      assert.equal(r.afterUpload, false);
      assert.deepEqual(writes(calls), []);
    },
  );
});

test("update: the color read happens before the last re-read, so the write follows the check right away", async () => {
  const dir = project();
  await withApi(
    {
      "GET /v1/verse/verseId": () => json(200, LIVE),
      "GET /verses/x/hosted.png": () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } }),
      "POST /api/analyze-image": () => json(200, { imageQuadrants: ["#010203", "#040506", "#070809", "#0a0b0c"] }),
      [`POST /v1/verse/update/${VERSE}`]: (_u, body) => json(201, { ...LIVE, ...body }),
    },
    async (calls) => {
      // A hosted cover: no upload, so before this change nothing re-read the game after the color read.
      const r = await runP(dir, { action: "update", imageUrl: "https://contents.verse8.io/verses/x/hosted.png" });
      assert.equal(r.ok, true, JSON.stringify(r));
      const paths = calls.map((c) => `${c.method} ${c.path}`);
      const analyze = paths.indexOf("POST /api/analyze-image");
      const lastRead = paths.lastIndexOf("GET /v1/verse/verseId");
      const write = paths.indexOf(`POST /v1/verse/update/${VERSE}`);
      assert.ok(analyze < lastRead && lastRead < write, paths.join("\n"));
    },
  );
});

test("update: an imageUrl equal to the current cover reads no colors; a new videoUrl reads them from the cover standing in for it", async () => {
  const dir = project();
  await withApi({ "GET /v1/verse/verseId": () => json(200, LIVE) }, async () => {
    const same = await run(dir, { action: "update", title: "x title", imageUrl: LIVE.imageUrl });
    assert.equal(same.ok, true, JSON.stringify(same));
    assert.equal("colors" in same.publishBody, false);
    const video = await run(dir, { action: "update", videoUrl: "https://contents.verse8.io/verses/x/v.mp4" });
    assert.equal(video.publishBody.colors, `<analyze:${LIVE.imageUrl} (cover, standing in for the video)>`);
  });
});

test("update tags: the re-read after the user's Run reuses the call's tag lookup — a list that fails then neither changes the plan nor is asked again", async () => {
  const dir = project();
  let listReads = 0;
  await withApi(
    {
      "GET /v1/verse/verseId": () => json(200, LIVE),
      // The preview call and the run's own first lookup succeed; any later read fails.
      "GET /v1/verse-tag/tags": () => (++listReads <= 2 ? json(200, { total: 1, tags: [{ id: 1, name: "Action", usageCount: 9 }] }) : json(503, {})),
      [`POST /v1/verse/update/${VERSE}`]: (_u, body) => json(201, { ...LIVE, ...body }),
    },
    async (calls) => {
      // Private → Public widens: the user is asked, and the game is read again after their Run.
      const r = await runP(dir, { action: "update", tags: ["action"], visibility: "Public" });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(listReads, 2, "one lookup per tool call");
      const post = calls.find((c) => c.path === `/v1/verse/update/${VERSE}`);
      assert.deepEqual(post.body.tag, ["Action"]);
      assert.deepEqual(r.tagsMatched, [{ from: "action", to: "Action" }]);
      // The game read is the last request before the write.
      const i = calls.indexOf(post);
      assert.equal(`${calls[i - 1].method} ${calls[i - 1].path}`, "GET /v1/verse/verseId", calls.map((c) => c.path).join("\n"));
    },
  );
});

test("update tags only, visibility not widened (no re-read after Run): the game read is still the request right before the write", async () => {
  const dir = project();
  await withApi(
    {
      "GET /v1/verse/verseId": () => json(200, LIVE),
      "GET /v1/verse-tag/tags": () => json(200, { total: 1, tags: [{ id: 1, name: "Action", usageCount: 9 }] }),
      [`POST /v1/verse/update/${VERSE}`]: (_u, body) => json(201, { ...LIVE, ...body }),
    },
    async (calls) => {
      // "brand new" is searched for; "action" matches the official list.
      const r = await runP(dir, { action: "update", tags: ["action", "brand new"] });
      assert.equal(r.ok, true, JSON.stringify(r));
      const paths = calls.map((c) => `${c.method} ${c.path}`);
      const write = paths.indexOf(`POST /v1/verse/update/${VERSE}`);
      assert.equal(paths[write - 1], "GET /v1/verse/verseId", paths.join("\n"));
      // The tag lists of the run were asked before its game read.
      const runStart = paths.lastIndexOf("GET /v1/verse-tag/tags");
      assert.ok(runStart < paths.lastIndexOf("GET /v1/verse/verseId"), paths.join("\n"));
      assert.ok(paths.lastIndexOf("GET /v1/verse-tag/search") < write - 1, paths.join("\n"));
      assert.deepEqual(calls[write].body.tag, ["Action", "brand new"]);
      assert.equal(calls[write].body.visibility, "Private");
    },
  );
});

test("update tags: the preview carries tagsMatched like verse8_deploy", async () => {
  const dir = project();
  await withApi({ "GET /v1/verse/verseId": () => json(200, LIVE) }, async () => {
    const r = await run(dir, { action: "update", tags: ["ACTION"] });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.tagsMatched, [{ from: "ACTION", to: "Action" }]);
  });
});

test("update tags: a stored system tag with a leading space is still a system tag, not a user tag that changes", async () => {
  const dir = project();
  await withApi({ "GET /v1/verse/verseId": () => json(200, { ...LIVE, tag: ["RPG", " __x"] }) }, async () => {
    const r = await run(dir, { action: "update", tags: ["RPG"] });
    assert.equal(r.error, "invalid_input");
    assert.match(r.hint, /Nothing to change/);
  });
});

test("update tags: a tag with a comma is refused before any write (the server splits tags on commas)", async () => {
  const dir = project();
  await withApi({ "GET /v1/verse/verseId": () => json(200, LIVE) }, async (calls) => {
    const r = await run(dir, { action: "update", tags: ["RPG, Puzzle"] });
    assert.equal(r.error, "invalid_input");
    assert.deepEqual(r.rejectedTags.map((t) => t.tag), ["RPG, Puzzle"]);
    assert.match(r.hint, /contains a comma.*pass each tag as its own item/);
    assert.deepEqual(writes(calls), []);
  });
});

test("release_note_update: the host cancelled the call before the write → nothing is written", async () => {
  const dir = project();
  const host = { canAsk: true, ask: async () => ({ action: "accept", content: { choice: "Run" } }), isCancelled: () => true };
  await withApi(
    {
      [`GET /v1/verse/${VERSE}/release-notes/version/3`]: () => json(200, NOTE),
      "GET /v1/auth/verify": () => json(200, { userUid: 100012, walletAddress: "0xabc" }),
      "PUT /v1/release-notes/92": (_u, body) => json(200, { ...NOTE, ...body }),
    },
    async (calls) => {
      const input = { action: "release_note_update", buildVersion: 3, releaseNoteTitle: "v3.1" };
      const pre = await run(dir, input);
      const r = await runVerseOps(verseOpsInputSchema.parse({ projectDir: dir, ...input, planId: pre.planId }), dir, host);
      assert.equal(r.ok, false, JSON.stringify(r));
      assert.equal(r.error, "confirm_unavailable");
      assert.match(r.hint, /^Nothing was changed: the host cancelled this tool call/);
      assert.deepEqual(writes(calls), []);
    },
  );
});

test("update tags: the same tags in another case are no change", async () => {
  const dir = project();
  await withApi({ "GET /v1/verse/verseId": () => json(200, LIVE) }, async (calls) => {
    const r = await run(dir, { action: "update", tags: ["rpg"] });
    assert.equal(r.error, "invalid_input");
    assert.match(r.hint, /Nothing to change/);
    assert.deepEqual(writes(calls), []);
  });
});

test("update tags: the tag list cannot be read → the preview goes on and says so", async () => {
  const dir = project();
  await withApi(
    { "GET /v1/verse/verseId": () => json(200, LIVE), "GET /v1/verse-tag/tags": () => json(503, {}) },
    async () => {
      const r = await run(dir, { action: "update", tags: ["Brand new"] });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.ok(r.notices.some((w) => /official tag list could not be read/.test(w)), JSON.stringify(r));
      assert.deepEqual(r.warnings, []);
    },
  );
});

test("release_note_update: the release types cannot be read → the built-in list, and the notice reaches the result", async () => {
  const dir = project();
  await withApi(
    {
      "GET /v1/verse/releaseType": () => json(503, {}),
      [`GET /v1/verse/${VERSE}/release-notes/version/3`]: () => json(200, NOTE),
      "GET /v1/auth/verify": () => json(200, { userUid: 100012, walletAddress: "0xabc" }),
    },
    async () => {
      const r = await run(dir, { action: "release_note_update", buildVersion: 3, releaseNoteTypes: ["BugFixes"] });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.ok(r.notices.some((w) => /release note types could not be used/.test(w)), JSON.stringify(r));
      assert.ok(!r.warnings.some((w) => /release note types/.test(w)));
    },
  );
});

test("update: a new cover while a preview video stays does not read the theme colors (they stay with the video, as on the web)", async () => {
  const dir = project();
  await withApi({ "GET /v1/verse/verseId": () => json(200, { ...LIVE, videoUrl: "https://v/old.mp4" }) }, async () => {
    const r = await run(dir, { action: "update", imageUrl: "https://contents.verse8.io/verses/x/other.png" });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal("colors" in r.publishBody, false);
    const cleared = await run(dir, { action: "update", clearVideo: true });
    assert.match(cleared.publishBody.colors, /^<analyze:https:\/\/contents\.verse8\.io\/.*>$/, "removing the video reads them from the cover");
  });
});

test("release_note_update: a type the server no longer offers is refused before the note is read", async () => {
  const dir = project();
  await withApi({ "GET /v1/verse/releaseType": () => json(200, { releaseType: ["New", "BugFixes"] }) }, async (calls) => {
    const r = await run(dir, { action: "release_note_update", buildVersion: 1, releaseNoteTypes: ["Events"] });
    assert.equal(r.error, "invalid_input");
    assert.deepEqual(r.releaseNoteTypeOptions, ["New", "BugFixes"]);
    assert.deepEqual(calls.map((c) => c.path), ["/v1/verse/releaseType"]);
  });
});

test("update: nothing actually changes → invalid_input", async () => {
  const dir = project();
  await withApi({ "GET /v1/verse/verseId": () => json(200, LIVE) }, async () => {
    assert.equal((await run(dir, { action: "update", allowRemix: false })).error, "invalid_input");
  });
});

test("update: a 400 from the API surfaces its message", async () => {
  const dir = project();
  await withApi(
    {
      "GET /v1/verse/verseId": () => json(200, LIVE),
      [`POST /v1/verse/update/${VERSE}`]: () => json(400, { message: ["tag must be an array"] }),
    },
    async () => {
      const r = await runP(dir, { action: "update", title: "New title" });
      assert.equal(r.error, "bad_request");
      assert.match(r.hint, /tag must be an array/);
    },
  );
});

test("release_notes: paged list passes through", async () => {
  const dir = project();
  await withApi(
    { [`GET /v1/verse/${VERSE}/release-notes`]: () => json(200, { releaseNotes: [{ id: 7, buildVersion: 3 }], total: 1, page: 1, limit: 10 }) },
    async (calls) => {
      const r = await run(dir, { action: "release_notes" });
      assert.equal(r.releaseNotes[0].id, 7);
      assert.equal(calls[0].query.get("limit"), "10");
    },
  );
});

const NOTE = { id: 92, buildVersion: 3, title: "v3", releaseTypes: ["New"], description: "first", imageUrl: "https://i/x.png", userUid: "100012", createdAt: "t" };

test("release_note_update preview → run: PUT only the changed fields; clear image sends null", async () => {
  const dir = project();
  await withApi(
    {
      [`GET /v1/verse/${VERSE}/release-notes/version/3`]: () => json(200, NOTE),
      "GET /v1/auth/verify": () => json(200, { userUid: 100012, walletAddress: "0xabc" }),
      "PUT /v1/release-notes/92": (_u, body) => json(200, { ...NOTE, ...body }),
    },
    async (calls) => {
      const pre = await run(dir, { action: "release_note_update", buildVersion: 3, releaseNoteTitle: "v3.1", clearReleaseNoteImage: true });
      assert.equal(pre.dryRun, true);
      assert.deepEqual(pre.warnings, []);
      assert.deepEqual(writes(calls), []);
      const done = await runP(dir, { action: "release_note_update", buildVersion: 3, releaseNoteTitle: "v3.1", clearReleaseNoteImage: true });
      assert.equal(done.ok, true, JSON.stringify(done));
      const put = writes(calls);
      assert.equal(put.length, 1);
      assert.deepEqual(put[0].body, { title: "v3.1", imageUrl: null });
    },
  );
});

test("release_note_update: a note by another account → warning in the preview; by id looks it up in the list", async () => {
  const dir = project();
  await withApi(
    {
      [`GET /v1/verse/${VERSE}/release-notes`]: () => json(200, { releaseNotes: [NOTE] }),
      "GET /v1/auth/verify": () => json(200, { userUid: "999", walletAddress: "0xabc" }),
    },
    async () => {
      const r = await run(dir, { action: "release_note_update", releaseNoteId: 92, releaseNoteDescription: "second" });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.match(r.warnings[0], /only its author/);
      assert.equal((await run(dir, { action: "release_note_update", releaseNoteId: 1, releaseNoteDescription: "x" })).error, "not_found");
      assert.equal((await run(dir, { action: "release_note_update", releaseNoteDescription: "x" })).error, "invalid_input");
    },
  );
});

test("schema: 1–3 release note types, title 4–50, tags ≤5", () => {
  assert.throws(() => verseOpsInputSchema.parse({ action: "release_note_update", releaseNoteTypes: [] }));
  assert.throws(() => verseOpsInputSchema.parse({ action: "release_note_update", releaseNoteTypes: ["New", "Events", "Balance", "BugFixes"] }));
  assert.throws(() => verseOpsInputSchema.parse({ action: "update", title: "abc" }));
  assert.throws(() => verseOpsInputSchema.parse({ action: "update", tags: ["a", "b", "c", "d", "e", "f"] }));
  assert.equal(verseOpsInputSchema.parse({ action: "get" }).planId, undefined);
  assert.throws(() => verseOpsInputSchema.parse({ action: "update", title: "abcd", confirm: true }), /confirm/);
});

test("tools/list: verse8_verse listed, description ≤ 2,048 chars and states the planId gate", async () => {
  const saved = { tok: process.env.VERSE8_ACCESS_TOKEN, fetch: globalThis.fetch };
  process.env.VERSE8_ACCESS_TOKEN = "tok";
  globalThis.fetch = async () => json(503, {});
  try {
    const { tools } = await createServer()._requestHandlers.get("tools/list")({ method: "tools/list", params: {} }, {});
    const t = tools.find((x) => x.name === "verse8_verse");
    assert.ok(t);
    assert.ok(t.description.length <= 2048, String(t.description.length));
    assert.match(t.description, /planId/);
    assert.equal(t.inputSchema.properties.confirm, undefined);
    assert.equal(t.inputSchema.properties.planId.type, "string");
  } finally {
    globalThis.fetch = saved.fetch;
    if (saved.tok === undefined) delete process.env.VERSE8_ACCESS_TOKEN;
    else process.env.VERSE8_ACCESS_TOKEN = saved.tok;
  }
});
