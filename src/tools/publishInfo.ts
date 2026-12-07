/**
 * The publish-dialog details the web fills in from the server, filled in the
 * same way for verse8_deploy and verse8_verse `update`:
 *
 *   - release note types: the list the web offers comes from
 *     GET /v1/verse/releaseType (verse8-vibe useReleaseNoteType).
 *   - tags: the web tag picker (GameTagSelect) lists GET /v1/verse-tag/tags
 *     and searches GET /v1/verse-tag/search; a typed tag that matches an
 *     existing one, ignoring letter case, is that existing tag, and a new tag
 *     can only be typed with ≤15 characters of Hangul, Latin letters, digits,
 *     Japanese kana, CJK ideographs and spaces.
 *   - theme colors: the web sends `colors`, the dominant colors of the
 *     cover's four quarters from POST /api/analyze-image, whenever the image
 *     the listing shows changes (PublishGameDialog / GameTabContent).
 *
 * A list that cannot be read falls back to the built-in rules with a warning;
 * colors that cannot be read are left out with a warning. Neither stops a
 * deploy: the server checks neither the tag spelling nor the colors.
 */

import * as fs from "node:fs";
import { getOfficialTags, getReleaseTypes, searchTags } from "../api/v8MemeApi.js";
import { analyzeImageColors, MAX_IMAGE_BYTES, type ThemeColors } from "../api/verse8Web.js";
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

export interface ReleaseTypeOptions {
  types: string[];
  /** false: the server list could not be read and `types` is RELEASE_NOTE_TYPES. */
  fromServer: boolean;
  reason?: string;
}

export async function readReleaseTypeOptions(): Promise<ReleaseTypeOptions> {
  const r = await getReleaseTypes();
  if (r.ok) return { types: r.types, fromServer: true };
  return { types: [...RELEASE_NOTE_TYPES], fromServer: false, reason: r.reason };
}

export function releaseTypeFallbackWarning(o: ReleaseTypeOptions): string | null {
  return o.fromServer
    ? null
    : `The server's release note types could not be read (${o.reason}); releaseNoteTypes were checked against the built-in list (${RELEASE_NOTE_TYPES.join(", ")}).`;
}

/** The given types the server does not offer. */
export function unknownReleaseTypes(given: readonly string[] | undefined, options: readonly string[]): string[] {
  return (given ?? []).filter((t) => !options.includes(t));
}

/** Longest new tag the web lets a creator type (GameTagSelect). */
export const NEW_TAG_MAX = 15;
/** Characters the web lets a creator type into a new tag (GameTagSelect). */
const NEW_TAG_CHARS = /^[a-zA-Z가-힣ㄱ-ㅎㅏ-ㅣ0-9あ-んア-ン一-鿿\s]*$/;
/** How many official tags a dryRun lists as candidates (most used first). */
export const TAG_OPTIONS_SHOWN = 40;

/** Why the web could not create this tag, or null when it could. */
export function newTagProblem(tag: string): string | null {
  const t = tag.trim();
  if (t.length === 0) return "empty";
  if (t.length > NEW_TAG_MAX) return `longer than ${NEW_TAG_MAX} characters`;
  if (!NEW_TAG_CHARS.test(t)) return "only letters (Hangul, Latin, kana, CJK), digits and spaces are allowed";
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
  const sorted = [...r.tags].sort((a, b) => (b.usageCount ?? 0) - (a.usageCount ?? 0));
  return { names: sorted.map((t) => t.name) };
}

/** The candidates a dryRun shows: the most used official tags. */
export function tagOptionsOf(official: OfficialTags): string[] | null {
  return official.names ? official.names.slice(0, TAG_OPTIONS_SHOWN) : null;
}

export type TagResolution =
  | {
      ok: true;
      /** The tags to send, in the given order, existing spellings applied, duplicates dropped. */
      tags: string[];
      /** Given tags replaced by the spelling of an existing tag. */
      matched: Array<{ from: string; to: string }>;
      warnings: string[];
    }
  | { ok: false; rejected: Array<{ tag: string; reason: string }>; warnings: string[] };

/**
 * The user tags as the web would send them. Each given tag is matched,
 * ignoring letter case and surrounding spaces, against the official tags,
 * then the tags already on the game, then the server's search for it (the
 * places the web picker shows); a match is sent with the existing spelling.
 * A tag with no match is a new tag and must follow the web's new-tag rule.
 */
export async function resolveUserTags(given: readonly string[], onGame: readonly string[], official: OfficialTags): Promise<TagResolution> {
  const warnings: string[] = [];
  const lower = (s: string) => s.trim().toLowerCase();
  const find = (names: readonly string[] | null | undefined, t: string) => names?.find((n) => lower(n) === lower(t));
  const known = given.map((t) => find(official.names, t) ?? find(onGame.filter((n) => !n.startsWith("__")), t));
  // Search only for what is still unknown, as the web does (≥2 characters).
  let searchFailed: string | null = null;
  const searched = await Promise.all(
    given.map(async (t, i) => {
      if (known[i] !== undefined || t.trim().length < 2) return undefined;
      const r = await searchTags(t.trim());
      if (!r.ok) {
        searchFailed ??= r.reason;
        return undefined;
      }
      return find(r.tags.map((x) => x.name).filter((n) => !n.startsWith("__")), t);
    }),
  );
  if (official.names === null || searchFailed !== null) {
    warnings.push(
      `The server's tag list could not be read (${official.reason ?? searchFailed}); tags not already on the game were checked against the web's new-tag rule only, without matching existing spellings.`,
    );
  }
  const rejected: Array<{ tag: string; reason: string }> = [];
  const matched: Array<{ from: string; to: string }> = [];
  const out: string[] = [];
  given.forEach((t, i) => {
    const existing = known[i] ?? searched[i];
    let tag: string;
    if (existing !== undefined) {
      tag = existing;
      if (existing !== t) matched.push({ from: t, to: existing });
    } else {
      const problem = newTagProblem(t);
      if (problem) {
        rejected.push({ tag: t, reason: problem });
        return;
      }
      tag = t.trim();
    }
    if (!out.some((o) => lower(o) === lower(tag))) out.push(tag);
  });
  if (rejected.length > 0) return { ok: false, rejected, warnings };
  return { ok: true, tags: out, matched, warnings };
}

export function rejectedTagsHint(rejected: Array<{ tag: string; reason: string }>, options: string[] | null): string {
  const listed = rejected.map((r) => `"${r.tag}" (${r.reason})`).join(", ");
  return `The web could not create these tags: ${listed}. A new tag is at most ${NEW_TAG_MAX} characters of letters, digits and spaces; an existing tag can be used in any letter case.${options ? ` Existing tags: ${options.join(", ")}.` : ""}`;
}

/** Where the theme colors are read from. */
export type ThemeColorSource = { kind: "file"; path: string } | { kind: "url"; url: string };

/**
 * Whether a change of the listing's media recomputes the theme colors, and
 * from which image — the web's rule (PublishGameDialog / GameTabContent):
 *   - a new video: the web reads its first frame. The MCP cannot read video
 *     frames, so the cover (the new one, else the current one) stands in.
 *   - a new cover and no video after the change: the new cover.
 *   - the video removed: the cover (the new one, else the current one).
 *   - a new cover while a video stays: nothing — the colors stay with the video.
 * null when nothing the listing shows changes.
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

async function downloadImage(url: string): Promise<{ ok: true; blob: Blob } | { ok: false; reason: string }> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { ok: false, reason: "not a URL" };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { ok: false, reason: `unsupported scheme ${u.protocol}` };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), COVER_DOWNLOAD_TIMEOUT_MS);
  try {
    // A plain GET: no token or cookie goes to the image host.
    const res = await fetch(u, { signal: ac.signal });
    if (!res.ok) return { ok: false, reason: `download HTTP ${res.status}` };
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > MAX_IMAGE_BYTES) return { ok: false, reason: `image larger than ${MAX_IMAGE_BYTES} bytes` };
    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_IMAGE_BYTES) return { ok: false, reason: `image larger than ${MAX_IMAGE_BYTES} bytes` };
    return { ok: true, blob: new Blob([buf]) };
  } catch (e) {
    return { ok: false, reason: ac.signal.aborted ? `download: no answer within ${COVER_DOWNLOAD_TIMEOUT_MS / 1000} s` : safeHint(`download failed: ${(e as Error).message}`) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The theme colors of `source`. `bytes` are the file's bytes when the caller
 * already holds them (the ones it uploads), so both read the same image.
 */
export async function readThemeColors(
  source: ThemeColorSource,
  bytes?: Uint8Array<ArrayBuffer>,
): Promise<{ ok: true; colors: ThemeColors } | { ok: false; reason: string }> {
  let image: Blob;
  if (source.kind === "file") {
    try {
      image = new Blob([bytes ?? fs.readFileSync(source.path)]);
    } catch (e) {
      return { ok: false, reason: safeHint(`could not read ${source.path}: ${(e as Error).message}`) };
    }
  } else {
    const got = await downloadImage(source.url);
    if (!got.ok) return got;
    image = got.blob;
  }
  return analyzeImageColors(image);
}

export function themeColorFailedWarning(reason: string, published: boolean): string {
  return `The theme colors could not be read from the cover (${reason}), so ${published ? "the listing was saved without new theme colors" : "the listing will be saved without new theme colors"}; the current ones (if any) stay.`;
}
