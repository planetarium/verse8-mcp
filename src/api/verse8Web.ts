/**
 * Media upload client for the verse8.io web app (verse8-vibe Next.js routes).
 *
 * Verse thumbnails and preview videos live on contents.verse8.io (R2). The
 * web publish dialog uploads them through verse8.io's own API routes, which
 * authenticate the same V8 Bearer token via /v1/auth/verify:
 *   - POST /api/upload                  multipart {file, category} → {publicUrl}
 *   - POST /api/upload/video-presigned  {category, fileSize} → {uploadUrl, publicUrl, contentType}
 *     followed by a PUT of the bytes to the presigned R2 `uploadUrl`.
 *   - POST /api/analyze-image           multipart {image} → {imageQuadrants}
 *     (theme colors; needs no token, so none is sent)
 *
 * Base URL resolves from env `VERSE8_WEB_URL` (default https://verse8.io),
 * restricted to *.verse8.io / loopback because the Bearer token is sent there.
 */

import { parseOverrideHost } from "../util/hostAllowlist.js";
import { redactHead, safeHint } from "../util/redact.js";
import { tolerantJsonParse } from "./agent8Backend.js";

const DEFAULT_WEB_BASE = "https://verse8.io";

/** verse8-vibe upload categories (src/constants/upload.ts). */
export const VERSE_MEDIA_CATEGORY = "verses";
/** Category the web uses for VX Shop item images (verse8-vibe vxShopApi.ts). */
export const VX_SHOP_MEDIA_CATEGORY = "vx-shop";
export type MediaCategory = typeof VERSE_MEDIA_CATEGORY | typeof VX_SHOP_MEDIA_CATEGORY;

/** Mirrors verse8-vibe's server-side limits (src/constants/upload.ts). */
export const MAX_IMAGE_BYTES = 4_000_000;
export const MAX_VIDEO_BYTES = 10 * 1024 * 1024;

export const IMAGE_CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
export const VIDEO_CONTENT_TYPES: Record<string, string> = {
  ".mp4": "video/mp4",
};

function isAllowedWebBase(url: string): boolean {
  const p = parseOverrideHost(url);
  if (!p) return false;
  if (!p.isHttp) return false;
  if (p.isLoopback) return true;
  return p.host === "verse8.io" || p.host.endsWith(".verse8.io");
}

export function getVerse8WebBaseUrl(): string {
  const override = process.env.VERSE8_WEB_URL;
  if (!override || override.length === 0) return DEFAULT_WEB_BASE;
  if (!isAllowedWebBase(override)) {
    console.error(
      `[verse8-web] rejecting VERSE8_WEB_URL=${override} — host not on .verse8.io allow-list. Using default ${DEFAULT_WEB_BASE}.`,
    );
    return DEFAULT_WEB_BASE;
  }
  return override.replace(/\/+$/, "");
}

/**
 * Where a user adds credits: the web settings page, which opens on its Credit
 * section. The only place this link is built, so every "out of credits" hint
 * points at the same environment as the rest of the web calls.
 */
export function creditSettingsUrl(): string {
  return `${getVerse8WebBaseUrl()}/settings`;
}

export type MediaUploadResult =
  | { ok: true; url: string }
  | {
      ok: false;
      error:
        | "unauthorized"
        | "forbidden"
        | "bad_request"
        | "upload_failed"
        | "upload_response_malformed";
      status: number;
      hint: string;
    };

function classify(status: number): "unauthorized" | "forbidden" | "bad_request" | "upload_failed" {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status >= 400 && status < 500) return "bad_request";
  return "upload_failed";
}

function failFromResponse(status: number, raw: string): MediaUploadResult {
  const data = tolerantJsonParse<{ error?: string }>(raw);
  const msg = data && typeof data.error === "string" ? data.error : redactHead(raw, 200);
  return {
    ok: false,
    error: classify(status),
    status,
    hint: safeHint(msg || `HTTP ${status}`),
  };
}

/** POST /api/upload — images (and small mp4) up to the route's size limits. */
export async function uploadVerseImage(input: {
  file: Blob;
  filename: string;
  token: string;
  category?: MediaCategory;
}): Promise<MediaUploadResult> {
  const form = new FormData();
  form.append("file", input.file, input.filename);
  form.append("category", input.category ?? VERSE_MEDIA_CATEGORY);
  let res: Response;
  try {
    res = await fetch(`${getVerse8WebBaseUrl()}/api/upload`, {
      method: "POST",
      headers: { Authorization: `Bearer ${input.token}` },
      body: form,
    });
  } catch (e) {
    return {
      ok: false,
      error: "upload_failed",
      status: 0,
      hint: safeHint(`fetch failed: ${(e as Error).message}`),
    };
  }
  const raw = await res.text();
  if (res.status < 200 || res.status >= 300) return failFromResponse(res.status, raw);
  const data = tolerantJsonParse<{ publicUrl?: string }>(raw);
  if (!data || typeof data.publicUrl !== "string" || data.publicUrl.length === 0) {
    return {
      ok: false,
      error: "upload_response_malformed",
      status: res.status,
      hint: `expected {publicUrl} JSON; got: ${redactHead(raw, 200)}`,
    };
  }
  return { ok: true, url: data.publicUrl };
}

/** The listing's theme colors, as the web publish dialog sends them (`colors`). */
export interface ThemeColors {
  primary: string;
  secondary: string;
  tertiary: string;
  quaternary: string;
}

/** How long the theme color read may take before the publish goes on without it. */
export const ANALYZE_IMAGE_TIMEOUT_MS = 20_000;

/**
 * POST /api/analyze-image multipart {image} → {imageQuadrants: [4 hex]} —
 * the dominant color of each quarter of the image as "#rrggbb", in the
 * order top-left, top-right, bottom-left, bottom-right (verse8-vibe develop
 * 3fd95339 `src/app/(main)/api/analyze-image/route.ts` gridDominants, 2×2,
 * left to right then top to bottom), mapped to primary…quaternary in that
 * order as `src/hooks/useAnalyzeImage.ts` does (imageQuadrants[0]…[3]). The route needs no login and stores nothing, so no
 * token is sent. It answers 500 for bytes it cannot read as an image.
 * Never throws: a failure is a reason for a warning, not for a failed deploy.
 */
export async function analyzeImageColors(image: Blob, filename = "cover.png"): Promise<{ ok: true; colors: ThemeColors } | { ok: false; reason: string }> {
  const form = new FormData();
  // Like the web's useAnalyzeImage: the field `image`, a typed image file.
  form.append("image", image, filename);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ANALYZE_IMAGE_TIMEOUT_MS);
  try {
    const res = await fetch(`${getVerse8WebBaseUrl()}/api/analyze-image`, { method: "POST", body: form, signal: ac.signal });
    const raw = await res.text();
    if (res.status < 200 || res.status >= 300) {
      const data = tolerantJsonParse<{ error?: string }>(raw);
      return { ok: false, reason: safeHint(`HTTP ${res.status}${data && typeof data.error === "string" ? ` (${data.error})` : ""}`) };
    }
    const q = tolerantJsonParse<{ imageQuadrants?: unknown }>(raw)?.imageQuadrants;
    if (!Array.isArray(q) || q.length < 4 || !q.slice(0, 4).every((c) => typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c))) {
      return { ok: false, reason: `unexpected answer: ${redactHead(raw, 120)}` };
    }
    const [primary, secondary, tertiary, quaternary] = q as string[];
    return { ok: true, colors: { primary, secondary, tertiary, quaternary } };
  } catch (e) {
    return { ok: false, reason: ac.signal.aborted ? `no answer within ${ANALYZE_IMAGE_TIMEOUT_MS / 1000} s` : safeHint(`fetch failed: ${(e as Error).message}`) };
  } finally {
    clearTimeout(timer);
  }
}

/** Presigned two-step upload for mp4 videos (what the web dialog uses). */
export async function uploadVerseVideo(input: {
  file: Blob;
  token: string;
}): Promise<MediaUploadResult> {
  let res: Response;
  try {
    res = await fetch(`${getVerse8WebBaseUrl()}/api/upload/video-presigned`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ category: VERSE_MEDIA_CATEGORY, fileSize: input.file.size }),
    });
  } catch (e) {
    return {
      ok: false,
      error: "upload_failed",
      status: 0,
      hint: safeHint(`fetch failed: ${(e as Error).message}`),
    };
  }
  const raw = await res.text();
  if (res.status < 200 || res.status >= 300) return failFromResponse(res.status, raw);
  const data = tolerantJsonParse<{ uploadUrl?: string; publicUrl?: string; contentType?: string }>(raw);
  if (
    !data ||
    typeof data.uploadUrl !== "string" ||
    typeof data.publicUrl !== "string" ||
    data.uploadUrl.length === 0 ||
    data.publicUrl.length === 0
  ) {
    return {
      ok: false,
      error: "upload_response_malformed",
      status: res.status,
      hint: `expected {uploadUrl, publicUrl} JSON; got: ${redactHead(raw, 200)}`,
    };
  }
  // The presigned URL is signed for Content-Type + Content-Length; no token is sent.
  let put: Response;
  try {
    put = await fetch(data.uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": data.contentType ?? "video/mp4" },
      body: input.file,
    });
  } catch (e) {
    return {
      ok: false,
      error: "upload_failed",
      status: 0,
      hint: safeHint(`presigned PUT failed: ${(e as Error).message}`),
    };
  }
  if (put.status < 200 || put.status >= 300) {
    const putRaw = await put.text();
    return {
      ok: false,
      error: "upload_failed",
      status: put.status,
      hint: `presigned PUT HTTP ${put.status}: ${redactHead(putRaw, 200)}`,
    };
  }
  return { ok: true, url: data.publicUrl };
}
