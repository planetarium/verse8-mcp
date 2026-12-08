/**
 * The publish-dialog details the web fills in from the server, filled in the
 * same way by verse8_deploy (all three below), verse8_verse `update` (tags,
 * theme colors) and verse8_verse `release_note_update` (release note types).
 * The candidate lists are returned by the verse8_deploy dryRun and the
 * `missing` answer, and by a refusal of a type or tag.
 *
 *   - release note types: the list the web offers comes from
 *     GET /v1/verse/releaseType (verse8-vibe useReleaseNoteType).
 *   - tags: the web tag picker (GameTagSelect) lists GET /v1/verse-tag/tags
 *     and searches GET /v1/verse-tag/search; a typed tag that matches an
 *     existing one, ignoring letter case, is that existing tag, and a new tag
 *     can only be typed with ≤15 characters of Hangul, Latin letters, digits,
 *     Japanese kana, CJK ideographs and spaces.
 *   - theme colors: the web sends `colors`, the dominant colors of the
 *     image's four quarters from POST /api/analyze-image, when the cover
 *     changes with no video, or a video file is added, or the video is removed
 *     (PublishGameDialog / GameTabContent; see themeColorSource, which also
 *     treats a hosted videoUrl as an added video — an MCP-only case).
 *
 * A list that cannot be read falls back to the built-in rules, reported as a
 * notice (not a warning: it says nothing about the listing itself). A new tag
 * the web's tag picker could not type is still sent (the server takes it),
 * with a notice; only an empty tag or one with a comma is refused. Colors that cannot be read are
 * left out with a warning and never stop a deploy.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getOfficialTags, getReleaseTypes, searchTags, TAG_SEARCH_LIMIT } from "../api/v8MemeApi.js";
import { analyzeImageColors, IMAGE_CONTENT_TYPES, MAX_IMAGE_BYTES, type ThemeColors } from "../api/verse8Web.js";
import { safeHint } from "../util/redact.js";

/**
 * The release note types the server accepts today (g2-sync ReleaseType).
 * The tool schemas list them as an enum, so the host sees the values without
 * a failed call first; each run also checks the given types against
 * GET /v1/verse/releaseType and falls back to this list when it cannot be
 * read. A type the server adds can be sent only after it is added here.
 */
export const RELEASE_NOTE_TYPES = [
  "New",
  "Improvements",
  "Balance",
  "Events",
  "Compatibility",
  "BugFixes",
] as const;

export type ReleaseNoteType = (typeof RELEASE_NOTE_TYPES)[number];

export interface ReleaseTypeOptions {
  /** Always a subset of RELEASE_NOTE_TYPES: the tool schemas accept nothing else. */
  types: ReleaseNoteType[];
  /** false: the server list could not be used and `types` is RELEASE_NOTE_TYPES. */
  fromServer: boolean;
  reason?: string;
}

const isKnownType = (t: string): t is ReleaseNoteType => (RELEASE_NOTE_TYPES as readonly string[]).includes(t);

/**
 * How long a failed read of the release types is remembered, so a short
 * outage does not slow every call.
 */
export const RELEASE_TYPES_FAILURE_TTL_MS = 60_000;
/**
 * How long a good answer is kept. The server returns its fixed enum (g2-sync
 * verse.controller getReleaseTypes), so it rarely changes; it is still read
 * again after this, so a type the server drops is not accepted for the life
 * of a long host session.
 */
export const RELEASE_TYPES_TTL_MS = 10 * 60_000;
let releaseTypesCache: { options: ReleaseTypeOptions; until: number } | null = null;

/** Forget the cached release types (tests). */
export function resetPublishListCache(): void {
  releaseTypesCache = null;
}

/**
 * The types the server offers that the tool schemas also accept. A type the
 * server lists first (it is deployed before the MCP learns it) is left out,
 * so the agent is never told to send a value its schema refuses; when none of
 * the server's values is known (another spelling, a new format), the
 * built-in list is used instead of refusing every type.
 */
export async function readReleaseTypeOptions(now: number = Date.now()): Promise<ReleaseTypeOptions> {
  if (releaseTypesCache && now < releaseTypesCache.until) return releaseTypesCache.options;
  const options = await fetchReleaseTypeOptions();
  releaseTypesCache = { options, until: now + (options.fromServer ? RELEASE_TYPES_TTL_MS : RELEASE_TYPES_FAILURE_TTL_MS) };
  return options;
}

async function fetchReleaseTypeOptions(): Promise<ReleaseTypeOptions> {
  const r = await getReleaseTypes();
  if (!r.ok) return { types: [...RELEASE_NOTE_TYPES], fromServer: false, reason: r.reason };
  const types = r.types.filter(isKnownType);
  if (types.length === 0) {
    return { types: [...RELEASE_NOTE_TYPES], fromServer: false, reason: `GET /v1/verse/releaseType listed none of the known types (${r.types.slice(0, 6).join(", ")})` };
  }
  return { types, fromServer: true };
}

/** A notice (not a warning) when the built-in list stood in for the server's. */
export function releaseTypeFallbackNotice(o: ReleaseTypeOptions): string | null {
  return o.fromServer
    ? null
    : `The server's release note types could not be used (${o.reason}); releaseNoteTypes were checked against the built-in list (${RELEASE_NOTE_TYPES.join(", ")}).`;
}

/** The given types the server does not offer. */
export function unknownReleaseTypes(given: readonly string[] | undefined, options: readonly string[]): string[] {
  return (given ?? []).filter((t) => !options.includes(t));
}

/** Longest new tag the web lets a creator type (GameTagSelect). */
export const NEW_TAG_MAX = 15;
/**
 * Characters the web lets a creator type into a new tag, from verse8-vibe
 * GameTagSelect (develop 3fd95339): Latin letters, Hangul syllables and jamo,
 * digits, hiragana U+3042–U+3093, katakana U+30A2–U+30F3 and CJK ideographs.
 * Only U+3042–U+3093 and U+30A2–U+30F3 count as kana; everything else is
 * refused by the web too: ぁ, ゔ, ゕ, ゖ, ァ, ヴ, ヵ, ヶ, ヷ–ヺ, "・", "ー", the
 * small katakana extensions ㇰ–ㇿ, and every accented Latin letter. The web's `\s` would also let a line break in; only a space, a tab
 * and the ideographic space U+3000 are allowed here.
 */
const NEW_TAG_CHAR = /[a-zA-Z가-힣ㄱ-ㅎㅏ-ㅣ0-9あ-んア-ン一-鿿 \t　]/u;
/** How many official tags a dryRun lists as candidates (most used first). */
export const TAG_OPTIONS_SHOWN = 40;

/** A tag as it is compared, checked and sent: NFC, surrounding spaces gone. */
export function normalizeTag(tag: string): string {
  return tag.normalize("NFC").trim();
}

/**
 * Why the web's tag picker could not create this tag, or null when it could.
 * Only an empty tag (or one with a comma) is refused (matchTags); any other answer is a notice —
 * the server takes such a tag, the web just could not type it.
 */
export function newTagProblem(tag: string): string | null {
  const t = normalizeTag(tag);
  if (t.length === 0) return "empty";
  if (t.length > NEW_TAG_MAX) return `longer than ${NEW_TAG_MAX} characters`;
  const bad = [...new Set([...t].filter((c) => !NEW_TAG_CHAR.test(c)))];
  if (bad.length > 0) {
    const shown = bad.map((c) => (/\s/u.test(c) ? JSON.stringify(c) : `"${c}"`)).join(", ");
    return `the web's tag picker does not allow ${shown} in a new tag (only letters — Hangul, Latin without accents, kana, CJK — digits and spaces)`;
  }
  return null;
}

export interface OfficialTags {
  /** Official tag names, most used first; null when the list could not be read. */
  names: string[] | null;
  reason?: string;
}

export async function readOfficialTags(): Promise<OfficialTags> {
  const r = await getOfficialTags();
  if (!r.ok) return { names: null, reason: r.reason };
  // System tags (`__…`) are left out like in the other two sources: the
  // server leaves them out of this list today, and one must never be sent
  // or offered as a user tag.
  const sorted = r.tags.filter((t) => !t.name.trim().startsWith("__")).sort((a, b) => (b.usageCount ?? 0) - (a.usageCount ?? 0));
  return { names: sorted.map((t) => t.name) };
}

/** The candidates a dryRun shows: the most used official tags. */
export function tagOptionsOf(official: OfficialTags): string[] | null {
  return official.names ? official.names.slice(0, TAG_OPTIONS_SHOWN) : null;
}

/** A notice when the official list (the candidates) could not be read. */
export function officialTagsNotice(official: OfficialTags): string | null {
  return official.names === null ? `The server's tag list could not be read (${official.reason}), so tagOptions is null; existing tags could not be offered.` : null;
}

export type TagResolution =
  | {
      ok: true;
      /** The tags to send, in the given order, existing spellings applied, duplicates dropped. */
      tags: string[];
      /** Given tags replaced by the spelling of an existing tag. */
      matched: Array<{ from: string; to: string }>;
      /** List-read failures and search limits: what was not checked. */
      notices: string[];
    }
  /** Only an empty tag (after trimming) or one with a comma is refused. */
  | { ok: false; rejected: Array<{ tag: string; reason: string }>; notices: string[] };

/**
 * The user tags as the web would send them. Each given tag is matched,
 * ignoring letter case and surrounding spaces (after NFC), against the
 * official tags, then the tags already on the game, then the server's search
 * for it (the places the web picker shows); a match is sent with the existing
 * spelling. A tag with no match is a new tag. One the web's tag picker could
 * not type (too long, other characters) is still sent — the server takes it —
 * with a notice saying so; only an empty tag or one with a comma is refused.
 */
export async function resolveUserTags(given: readonly string[], onGame: readonly string[], official: OfficialTags): Promise<TagResolution> {
  return matchTags(given, onGame, await lookUpTags(given, official, onGame));
}

/** What the server's tag lists said about the given tags (the network part of resolveUserTags). */
export interface TagLookup {
  official: OfficialTags;
  /** Per given tag: the search's exact match, if any. */
  searched: Array<string | undefined>;
  /** Per given tag: the search came back as a full page without an exact match. */
  searchFull: boolean[];
  searchFailed: string | null;
}

const lowerTag = (s: string) => normalizeTag(s).toLowerCase();
const findTag = (names: readonly string[] | null | undefined, t: string) => names?.find((n) => lowerTag(n) === lowerTag(t));
const userTagsOf = (names: readonly string[]) =>
  names.map((n) => n.normalize("NFC")).filter((n) => n.trim().length > 0 && !n.trim().startsWith("__"));

/**
 * The requests resolveUserTags needs: the server search for every given tag
 * the official list (and `onGame`, when already known) does not match, ≥2
 * characters, as the web searches. Split out so a caller can make them before
 * it reads the game, and match the game's own tags afterwards in memory
 * (matchTags) — the game read then stays the last request before a write.
 */
export async function lookUpTags(given: readonly string[], official: OfficialTags, onGame: readonly string[] = []): Promise<TagLookup> {
  const gameTags = userTagsOf(onGame);
  let searchFailed: string | null = null;
  const searchFull = given.map(() => false);
  const searched = await Promise.all(
    given.map(async (t, i) => {
      if (findTag(official.names, t) !== undefined || findTag(gameTags, t) !== undefined || normalizeTag(t).length < 2) return undefined;
      const r = await searchTags(normalizeTag(t));
      if (!r.ok) {
        searchFailed ??= r.reason;
        return undefined;
      }
      const hit = findTag(r.tags.map((x) => x.name).filter((n) => !n.trim().startsWith("__")), t);
      // A full page with no exact match: the match may be past the page.
      if (hit === undefined && r.tags.length >= TAG_SEARCH_LIMIT) searchFull[i] = true;
      return hit;
    }),
  );
  return { official, searched, searchFull, searchFailed };
}

/** resolveUserTags without requests: the lookup's answers plus the game's own tags. */
export function matchTags(given: readonly string[], onGame: readonly string[], lookup: TagLookup): TagResolution {
  const notices: string[] = [];
  const { official, searchFailed } = lookup;
  const lower = lowerTag;
  const gameTags = userTagsOf(onGame);
  const known = given.map((t) => findTag(official.names, t) ?? findTag(gameTags, t));
  const searched = given.map((_t, i) => (known[i] === undefined ? lookup.searched[i] : undefined));
  const searchFull = given.filter((_t, i) => known[i] === undefined && lookup.searchFull[i]).map((t) => normalizeTag(t));
  // Each failure says what was still matched, so the reader knows which
  // spellings were checked.
  if (official.names === null) {
    notices.push(
      `The server's official tag list could not be read (${official.reason}); tags were matched only against the tags already on the game${searchFailed === null ? " and the server's tag search" : ""}.`,
    );
  }
  if (searchFailed !== null) {
    notices.push(
      `The server's tag search could not be read (${searchFailed}); tags were matched only against ${official.names === null ? "" : "the official tag list and "}the tags already on the game, and the rest were sent as new tags.`,
    );
  }
  if (searchFull.length > 0) {
    notices.push(
      `The tag search returned its maximum of ${TAG_SEARCH_LIMIT} results without an exact match for ${searchFull.map((t) => `"${t}"`).join(", ")}, so an existing tag with that name may have been missed; those tags were treated as new tags.`,
    );
  }
  const rejected: Array<{ tag: string; reason: string }> = [];
  const matched: Array<{ from: string; to: string }> = [];
  const webCannotType: Array<{ tag: string; reason: string }> = [];
  const out: string[] = [];
  given.forEach((t, i) => {
    // The server stores tags as a comma-separated list (g2-sync simple-array),
    // so "RPG, Puzzle" would come back as two tags (one with a leading space,
    // and past the 5-tag limit) and "x,__MSU" is refused only after the game
    // files are uploaded. Refused up front, like an empty tag.
    if (normalizeTag(t).includes(",")) {
      rejected.push({ tag: t, reason: COMMA_REASON });
      return;
    }
    const existing = known[i] ?? searched[i];
    let tag: string;
    if (existing !== undefined) {
      // The existing spelling, normalized the same way as a new tag
      // (a server name with surrounding spaces is sent without them).
      tag = normalizeTag(existing);
      if (tag !== t) matched.push({ from: t, to: tag });
    } else {
      const problem = newTagProblem(t);
      if (problem === "empty") {
        rejected.push({ tag: t, reason: problem });
        return;
      }
      tag = normalizeTag(t);
      if (problem) webCannotType.push({ tag, reason: problem });
    }
    if (!out.some((o) => lower(o) === lower(tag))) out.push(tag);
  });
  if (webCannotType.length > 0) {
    notices.push(
      `New tags the web's tag picker could not create are sent as given, since the server takes them: ${webCannotType.map((w) => `"${w.tag}" (${w.reason})`).join(", ")}. If one of them was meant to be an existing tag, pass that tag's spelling instead.`,
    );
  }
  if (rejected.length > 0) return { ok: false, rejected, notices };
  return { ok: true, tags: out, matched, notices };
}

const COMMA_REASON = "contains a comma; the server splits tags on commas, so pass each tag as its own item";

/** The refusal text: a tag is refused only when empty or when it contains a comma. */
export function rejectedTagsHint(rejected: Array<{ tag: string; reason: string }>, options: string[] | null): string {
  const listed = rejected.map((r) => `"${r.tag}" (${r.reason})`).join(", ");
  return `These tags cannot be sent: ${listed}. Pass 1–5 tags, one tag per item, each with text and no comma; an existing tag can be used in any letter case.${options ? ` Existing tags: ${options.join(", ")}.` : ""}`;
}

/** A given tag that is a system tag once its surrounding spaces go. */
export function reservedTags(given: readonly string[] | undefined): string[] {
  return (given ?? []).filter((t) => normalizeTag(t).startsWith("__"));
}

/** Where the theme colors are read from. */
export type ThemeColorSource = { kind: "file"; path: string } | { kind: "url"; url: string };

/**
 * Whether a change of the listing's media recomputes the theme colors, and
 * from which image — the web's rule (PublishGameDialog / GameTabContent):
 *   - a new video: the web reads the frame about 2 s in (verse8-vibe
 *     makeImage.ts captureImageFromVideoFile, timeSec = 2). The MCP cannot
 *     read video frames, so the cover (the new one, else the current one)
 *     stands in.
 *   - a new cover and no video after the change: the new cover.
 *   - the video removed: the cover (the new one, else the current one).
 *   - a new cover while a video stays: nothing — the colors stay with the video.
 * A hosted `videoUrl` counts as a new video like a picked video file. The web
 * can only take a file, so that case is the MCP's own choice, not the web's.
 * null when nothing the listing shows changes, or when the rule calls for the
 * cover and there is none.
 */
export function themeColorSource(a: {
  newImagePath?: string;
  newImageUrl?: string;
  newVideo: boolean;
  clearVideo?: boolean;
  currentImageUrl?: string | null;
  currentVideoUrl?: string | null;
}): { source: ThemeColorSource; standsInForVideo: boolean } | null {
  const newImage: ThemeColorSource | null = a.newImagePath
    ? { kind: "file", path: a.newImagePath }
    : a.newImageUrl
      ? { kind: "url", url: a.newImageUrl }
      : null;
  const cover = newImage ?? (a.currentImageUrl ? ({ kind: "url", url: a.currentImageUrl } as const) : null);
  if (a.newVideo) return cover ? { source: cover, standsInForVideo: true } : null;
  if (a.clearVideo && a.currentVideoUrl) return cover ? { source: cover, standsInForVideo: false } : null;
  if (newImage && (a.clearVideo || !a.currentVideoUrl)) return { source: newImage, standsInForVideo: false };
  return null;
}

/** The placeholder a preview shows in place of the colors it will read. */
export function themeColorPlaceholder(s: { source: ThemeColorSource; standsInForVideo: boolean }): string {
  const from = s.source.kind === "file" ? s.source.path : s.source.url;
  return `<analyze:${from}${s.standsInForVideo ? " (cover, standing in for the video)" : ""}>`;
}

/** How long downloading a hosted cover for the color read may take. */
export const COVER_DOWNLOAD_TIMEOUT_MS = 15_000;

/**
 * The content CDN covers are served from. `contents.verse8.io` is the legacy
 * name uploads still return by default (verse8-vibe `buildPublicUrl`,
 * CONTENTS_BASE_URL); it answers every path with a 301 to the same path on
 * `contents.verse8.net` (verse8-vibe src/lib/colorSample.ts; seen live
 * 2026-12-08). Public listings carry `.net` URLs almost always.
 */
export const COVER_HOST = "contents.verse8.net";
const LEGACY_COVER_HOST = "contents.verse8.io";
/**
 * Where image_asset_generate and verse8_upload_asset put their files
 * (mcp-agent8 develop fbb0d748 packages/server/src/tools/asset-generate/
 * common/constants.ts GAME_SERVER_ASSET_ORIGIN:
 * `https://agent8-games.verse8.io/<verse>/mcp-uploads/static-assets/<file>`).
 * The deploy hint tells the agent to pass such a result as imageUrl; the host
 * answers directly, without a redirect.
 */
export const GENERATED_ASSET_HOST = "agent8-games.verse8.io";

/**
 * The URL a hosted cover is downloaded from, or null when it is on neither
 * host covers come from. Only `https://contents.verse8.net` (the content
 * CDN) and `https://agent8-games.verse8.io` (generated and uploaded assets)
 * are read; a `contents.verse8.io` URL is rewritten to `.net` before the
 * request (instead of following its redirect, which is never followed). The
 * URL comes from the agent or a stored listing and the bytes go on to
 * verse8.io, so no other host is read; a cover elsewhere gets no new theme
 * colors.
 */
export function coverDownloadUrl(url: string): URL | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.port !== "" || u.username !== "" || u.password !== "") return null;
  const host = u.hostname.toLowerCase();
  if (host === LEGACY_COVER_HOST) u.hostname = COVER_HOST;
  else if (host !== COVER_HOST && host !== GENERATED_ASSET_HOST) return null;
  return u;
}

/** The image content type of a file name or a response header, or "" when it is not one the upload accepts. */
function imageTypeOf(name: string, header?: string | null): string {
  const fromHeader = (header ?? "").split(";")[0].trim().toLowerCase();
  if (Object.values(IMAGE_CONTENT_TYPES).includes(fromHeader)) return fromHeader;
  return IMAGE_CONTENT_TYPES[path.extname(name).toLowerCase()] ?? "";
}

function imageFileName(type: string): string {
  const ext = Object.entries(IMAGE_CONTENT_TYPES).find(([, t]) => t === type)?.[0] ?? ".png";
  return `cover${ext}`;
}

async function downloadImage(url: string): Promise<{ ok: true; blob: Blob; filename: string } | { ok: false; reason: string }> {
  const u = coverDownloadUrl(url);
  if (!u) {
    let where = "not a URL";
    try {
      const p = new URL(url);
      where = `${p.protocol}//${p.host}`;
    } catch {
      /* keep "not a URL" */
    }
    return {
      ok: false,
      reason: `the cover is not on the verse8 content CDN (https://${COVER_HOST}) or the generated-asset host (https://${GENERATED_ASSET_HOST}), so it was not downloaded: ${where}`,
    };
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), COVER_DOWNLOAD_TIMEOUT_MS);
  const tooLarge = { ok: false as const, reason: `image larger than ${MAX_IMAGE_BYTES} bytes` };
  try {
    // A plain GET: no token or cookie goes to the image host. A redirect is
    // not followed: it could lead to a host the check above refuses. It is
    // reported as such (with `redirect: "error"` it would read "fetch failed").
    const res = await fetch(u, { signal: ac.signal, redirect: "manual" });
    if ((res.status >= 300 && res.status < 400) || res.type === "opaqueredirect") {
      await res.body?.cancel().catch(() => undefined);
      return { ok: false, reason: "the cover URL redirects; redirects are not followed" };
    }
    if (!res.ok) return { ok: false, reason: `download HTTP ${res.status}` };
    if (Number(res.headers.get("content-length") ?? "0") > MAX_IMAGE_BYTES) return tooLarge;
    // Read chunk by chunk and stop past the limit: without a Content-Length
    // the size is known only while reading.
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = res.body?.getReader();
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_IMAGE_BYTES) {
          await reader.cancel().catch(() => undefined);
          return tooLarge;
        }
        chunks.push(value);
      }
    }
    const type = imageTypeOf(u.pathname, res.headers.get("content-type"));
    return { ok: true, blob: new Blob(chunks as BlobPart[], type ? { type } : {}), filename: imageFileName(type) };
  } catch (e) {
    return { ok: false, reason: ac.signal.aborted ? `download: no answer within ${COVER_DOWNLOAD_TIMEOUT_MS / 1000} s` : safeHint(`download failed: ${(e as Error).message}`) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The theme colors of `source`. `bytes` are the file's bytes when the caller
 * already holds them (the ones it uploads), so both read the same image. The
 * image goes out typed and with an extension, as a file the web picks would;
 * when its type cannot be told (no accepted content type, no known
 * extension), it goes out untyped as `cover.png` and the route decides.
 */
export async function readThemeColors(
  source: ThemeColorSource,
  bytes?: Uint8Array<ArrayBuffer>,
): Promise<{ ok: true; colors: ThemeColors } | { ok: false; reason: string }> {
  let image: Blob;
  let filename: string;
  if (source.kind === "file") {
    try {
      const type = imageTypeOf(source.path);
      image = new Blob([bytes ?? fs.readFileSync(source.path)], type ? { type } : {});
      filename = imageFileName(type);
    } catch (e) {
      return { ok: false, reason: safeHint(`could not read ${source.path}: ${(e as Error).message}`) };
    }
  } else {
    const got = await downloadImage(source.url);
    if (!got.ok) return got;
    image = got.blob;
    filename = got.filename;
  }
  return analyzeImageColors(image, filename);
}

/** Read in a result that succeeded: the listing was saved without new colors. */
export function themeColorFailedWarning(reason: string): string {
  return `The theme colors could not be read from the cover (${reason}), so the listing was saved without new theme colors; the current ones (if any) stay.`;
}

/**
 * Read in a result that succeeded, when a new video came with it: the web
 * takes the colors from the video's frame about 2 s in (makeImage.ts
 * captureImageFromVideoFile), which the MCP cannot read.
 * The web recomputes them from the video only when a video file is picked and
 * saved (verse8-vibe develop f8c8a6c GameTabContent handleSave, the
 * `video instanceof File` branch), so that is the step named.
 */
export function themeColorStandInWarning(creatorPageUrl: string): string {
  return `The theme colors were read from the cover, not from a frame of the new video (about 2 s in) as the web does (the MCP cannot read video frames). To take them from the video: on the game's creator page, General tab (${creatorPageUrl}), pick the video file again under "Preview Video" and press "Save Changes".`;
}
