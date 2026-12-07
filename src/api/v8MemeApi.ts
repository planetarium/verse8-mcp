/**
 * Thin fetch wrappers for the v8-meme-api backend.
 *
 * Base URL resolves from env `VERSE8_API_URL` (default https://v8-meme-api.verse8.io).
 *
 * These helpers return parsed JSON on success or a typed error shape so the
 * MCP tools can translate to structured LLM-facing error envelopes.
 */

export interface DeviceAuthorizeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval: number;
}

export interface DeviceTokenSuccess {
  access_token: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
}

export interface DeviceTokenPending {
  error:
    | "authorization_pending"
    | "slow_down"
    | "expired_token"
    | "access_denied"
    | string;
  error_description?: string;
}

export interface VerifyResponse {
  userUid?: number | string;
  handle?: string;
  displayName?: string;
  email?: string;
  walletAddress?: string;
  tier?: string;
  totalPoints?: number;
  role?: string;
  isActivated?: boolean;
  exp?: number;
  [k: string]: unknown;
}

import { parseOverrideHost } from "../util/hostAllowlist.js";
import { safeHint } from "../util/redact.js";

const DEFAULT_API_BASE = "https://v8-meme-api.verse8.io";

/**
 * Host allow-list for VERSE8_API_URL. Bearer tokens are sent to this base
 * on every auth-related call; a malicious env override could redirect the
 * token anywhere. Accept only *.verse8.io hosts plus localhost loopback.
 *
 * Policy is enumerated explicitly here (not delegated to the proxy registry)
 * so the auth-base allow-set can drift independently from the proxy
 * services if requirements ever diverge.
 */
function isAllowedApiBase(url: string): boolean {
  const p = parseOverrideHost(url);
  if (!p) return false;
  if (!p.isHttp) return true;
  if (p.isLoopback) return true;
  return p.host === "verse8.io" || p.host.endsWith(".verse8.io");
}

function getBaseUrl(): string {
  const override = process.env.VERSE8_API_URL;
  if (!override || override.length === 0) return DEFAULT_API_BASE;
  if (!isAllowedApiBase(override)) {
    console.error(
      `[verse8-api] rejecting VERSE8_API_URL=${override} — host not on .verse8.io allow-list. Using default ${DEFAULT_API_BASE}.`,
    );
    return DEFAULT_API_BASE;
  }
  return override;
}

async function postJson<T>(url: string, body: unknown, token?: string): Promise<{ status: number; data: T | null; raw: string }> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await res.text();
  let data: T | null = null;
  if (raw.length > 0) {
    try {
      data = JSON.parse(raw) as T;
    } catch {
      data = null;
    }
  }
  return { status: res.status, data, raw };
}

async function getJson<T>(url: string, token?: string, signal?: AbortSignal): Promise<{ status: number; data: T | null; raw: string }> {
  const headers: Record<string, string> = {};
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch(url, { method: "GET", headers, ...(signal ? { signal } : {}) });
  const raw = await res.text();
  let data: T | null = null;
  if (raw.length > 0) {
    try {
      data = JSON.parse(raw) as T;
    } catch {
      data = null;
    }
  }
  return { status: res.status, data, raw };
}

export async function deviceAuthorize(): Promise<DeviceAuthorizeResponse> {
  const { status, data, raw } = await postJson<DeviceAuthorizeResponse>(
    `${getBaseUrl()}/v1/auth/device/authorize`,
    {},
  );
  if (status >= 200 && status < 300 && data) return data;
  throw new Error(`device/authorize failed: HTTP ${status} ${safeHint(raw)}`);
}

export async function deviceToken(
  deviceCode: string,
): Promise<{ ok: true; token: DeviceTokenSuccess } | { ok: false; error: DeviceTokenPending; status: number }> {
  const { status, data, raw } = await postJson<DeviceTokenSuccess | DeviceTokenPending>(
    `${getBaseUrl()}/v1/auth/device/token`,
    { device_code: deviceCode },
  );

  if ((status === 200 || status === 201) && data && "access_token" in data && typeof data.access_token === "string") {
    return { ok: true, token: data as DeviceTokenSuccess };
  }

  // INV-13: backend text either way — redact the description.
  const err = (
    data && "error" in data
      ? {
          ...data,
          ...(typeof data.error_description === "string" ? { error_description: safeHint(data.error_description) } : {}),
        }
      : { error: `http_${status}`, error_description: safeHint(raw) }
  ) as DeviceTokenPending;
  return { ok: false, error: err, status };
}

export async function verifyToken(token: string): Promise<{ ok: true; profile: VerifyResponse } | { ok: false; status: number; body: string }> {
  const { status, data, raw } = await getJson<VerifyResponse>(
    `${getBaseUrl()}/v1/auth/verify`,
    token,
  );
  if (status === 200 && data) return { ok: true, profile: data };
  return { ok: false, status, body: safeHint(raw) };
}

/**
 * Verse record as returned by GET /v1/verse/verseId. Only the fields the
 * deploy tool reads are typed; the backend returns many more.
 */
export interface VerseInfo {
  verseId: string;
  title?: string;
  description?: string;
  shortDescription?: string;
  imageUrl?: string;
  videoUrl?: string;
  playUrl?: string;
  category?: string;
  tag?: string[];
  isPublic?: boolean;
  visibility?: "Public" | "Unlisted" | "Private";
  allowRemix?: boolean;
  isMobileSupported?: boolean;
  isOwner?: boolean;
  [k: string]: unknown;
}

export type VerseApiResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; body: string };

function toVerseResult<T>(r: { status: number; data: T | null; raw: string }): VerseApiResult<T> {
  if (r.status >= 200 && r.status < 300 && r.data) {
    return { ok: true, status: r.status, data: r.data };
  }
  return { ok: false, status: r.status, body: safeHint(r.raw) };
}

/**
 * GET /v1/verse/verseId?verseId= — 404 means the verse has never been
 * published (first deploy); 200 means update. Sends the token so the
 * response carries `isOwner`.
 */
export async function getVerse(verseId: string, token: string, signal?: AbortSignal): Promise<VerseApiResult<VerseInfo>> {
  const qs = new URLSearchParams({ verseId });
  return toVerseResult(await getJson<VerseInfo>(`${getBaseUrl()}/v1/verse/verseId?${qs.toString()}`, token, signal));
}

/** GET /v1/verse/id-available — `reason` is deleted | invalid | blocked when unavailable. */
export async function checkVerseIdAvailable(
  verseId: string,
  token: string,
): Promise<VerseApiResult<{ verseId: string; available: boolean; reason?: string }>> {
  const qs = new URLSearchParams({ verseId });
  return toVerseResult(await getJson(`${getBaseUrl()}/v1/verse/id-available?${qs.toString()}`, token));
}

/**
 * POST /v1/verse/create — first deploy. Production guards this route with
 * a Cloudflare Turnstile / App Check bot check; a headless call without
 * `x-turnstile-token` is rejected with 403.
 */
export async function createVerse(body: Record<string, unknown>, token: string): Promise<VerseApiResult<VerseInfo>> {
  return toVerseResult(await postJson<VerseInfo>(`${getBaseUrl()}/v1/verse/create`, body, token));
}

/** POST /v1/verse/update/:verseId — update deploy (owner only, no bot check). */
export async function updateVerse(
  verseId: string,
  body: Record<string, unknown>,
  token: string,
): Promise<VerseApiResult<VerseInfo>> {
  return toVerseResult(
    await postJson<VerseInfo>(`${getBaseUrl()}/v1/verse/update/${encodeURIComponent(verseId)}`, body, token),
  );
}

/**
 * How long one of the publish-dialog lists below may take. They decide only
 * which values are offered and accepted; a list that does not come in time
 * falls back to the built-in rules instead of holding the deploy back.
 */
export const PUBLISH_LIST_TIMEOUT_MS = 10_000;

async function getPublicList<T>(pathname: string, query?: Record<string, string | number>): Promise<{ ok: true; data: T } | { ok: false; reason: string }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), PUBLISH_LIST_TIMEOUT_MS);
  try {
    // No token: the web reads these lists signed out (`auth: false`).
    const r = await v8Request<T>("GET", pathname, { query, signal: ac.signal });
    if (r.ok && r.data !== null) return { ok: true, data: r.data };
    // The limit can fire while the body is read: v8Request then answers
    // not-ok with the status that arrived (200), which is a timeout too.
    if (ac.signal.aborted) return { ok: false, reason: `GET ${pathname}: no answer within ${PUBLISH_LIST_TIMEOUT_MS / 1000} s` };
    if (r.ok) return { ok: false, reason: `GET ${pathname}: ${r.notJson ? "the answer was not JSON" : "empty answer"} (HTTP ${r.status})` };
    return { ok: false, reason: `GET ${pathname}: HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, reason: ac.signal.aborted ? `GET ${pathname}: no answer within ${PUBLISH_LIST_TIMEOUT_MS / 1000} s` : safeHint(`GET ${pathname}: ${(e as Error).message}`) };
  } finally {
    clearTimeout(timer);
  }
}

/** GET /v1/verse/releaseType — the release note types the web publish dialog offers. */
export async function getReleaseTypes(): Promise<{ ok: true; types: string[] } | { ok: false; reason: string }> {
  const r = await getPublicList<{ releaseType?: unknown }>("/v1/verse/releaseType");
  if (!r.ok) return r;
  const list = r.data.releaseType;
  if (!Array.isArray(list) || list.length === 0 || !list.every((t) => typeof t === "string" && t.length > 0)) {
    return { ok: false, reason: "GET /v1/verse/releaseType: unexpected answer" };
  }
  return { ok: true, types: list as string[] };
}

export interface VerseTagEntry {
  name: string;
  usageCount?: number;
}

function readTagList(r: { ok: true; data: { tags?: unknown } } | { ok: false; reason: string }, pathname: string): { ok: true; tags: VerseTagEntry[] } | { ok: false; reason: string } {
  if (!r.ok) return r;
  const list = r.data.tags;
  if (!Array.isArray(list)) return { ok: false, reason: `GET ${pathname}: unexpected answer` };
  // Names are NFC-normalized (so "가" typed as two jamo matches "가") and
  // entries whose name is empty or only spaces are dropped.
  const tags = list
    .filter((t): t is { name: string; usageCount?: unknown } => !!t && typeof (t as { name?: unknown }).name === "string")
    .map((t) => ({ name: t.name.normalize("NFC"), ...(typeof t.usageCount === "number" ? { usageCount: t.usageCount } : {}) }))
    .filter((t) => t.name.trim().length > 0);
  return { ok: true, tags };
}

/** The most results g2-sync's tag search returns (verseTag.service searchTags caps `limit` at 100). */
export const TAG_SEARCH_LIMIT = 100;

/** GET /v1/verse-tag/tags — the official tags the web tag picker lists (system tags left out by the server). */
export async function getOfficialTags(): Promise<{ ok: true; tags: VerseTagEntry[] } | { ok: false; reason: string }> {
  return readTagList(await getPublicList<{ tags?: unknown }>("/v1/verse-tag/tags"), "/v1/verse-tag/tags");
}

/**
 * GET /v1/verse-tag/search?tag=&limit= — existing tags whose name contains
 * `tag` (≥2 chars, `LIKE %tag%`), official ones first, then by usage; system
 * tags left out (g2-sync develop 105302d verseTag.service searchTags).
 */
export async function searchTags(tag: string, limit = TAG_SEARCH_LIMIT): Promise<{ ok: true; tags: VerseTagEntry[] } | { ok: false; reason: string }> {
  return readTagList(await getPublicList<{ tags?: unknown }>("/v1/verse-tag/search", { tag, limit }), "/v1/verse-tag/search");
}

/**
 * POST /v1/activity/upload-asset `{count}` — the upload activity record of
 * planetarium/agent8 apps/frontend/src/lib/api/verse8.ts
 * `sendActivityUploadAsset`. The web panel sends it once after a batch with
 * `count` = files that uploaded, and verse8_assets does the same once per
 * call (also when the call was cancelled midway). Like the web, a failure is
 * reported, never thrown.
 */
export async function recordUploadAssetActivity(
  count: number,
  token: string,
  timeoutMs: number = UPLOAD_ACTIVITY_TIMEOUT_MS,
): Promise<{ ok: true } | { ok: false; status: number; body: string }> {
  // The record comes after the manifest was written: a server that never
  // answers must not keep the tool result from returning. A plain timer,
  // not AbortSignal.timeout: that one does not keep the process alive, so a
  // caller awaiting only this request could exit before it settles.
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await v8Request("POST", "/v1/activity/upload-asset", { token, body: { count }, signal: ac.signal });
    // A 2xx is the record, even if its answer could not be read after it.
    return r.ok || (r.status >= 200 && r.status < 300) ? { ok: true } : r;
  } catch (e) {
    if (ac.signal.aborted) return { ok: false, status: 0, body: `no answer within ${timeoutMs} ms` };
    return { ok: false, status: 0, body: safeHint(`fetch failed: ${(e as Error).message}`) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * How long the upload activity record may take. Reads on staging all
 * answered within 1.4 s (2026-11-27); this leaves room for a slow day.
 */
export const UPLOAD_ACTIVITY_TIMEOUT_MS = 5_000;

export type V8Method = "GET" | "POST" | "PUT" | "DELETE";

/**
 * Generic JSON call to v8-meme-api for the creator tools. A 2xx whose body
 * was read is `ok`, including 204 with an empty body (`data: null`) — unlike
 * `toVerseResult`. A body that cannot be read (connection dropped, request
 * aborted) is not `ok`, with the status that arrived kept: a caller that
 * only needs the status (recordUploadAssetActivity) can still use it.
 * `query` values that are undefined / "" are left out.
 */
export async function v8Request<T>(
  method: V8Method,
  pathname: string,
  opts: {
    token?: string;
    query?: Record<string, string | number | boolean | undefined>;
    body?: unknown;
    /** Aborts the request and the read of its body. */
    signal?: AbortSignal;
    /** Called with the status as soon as the response headers arrive, before the body is read. */
    onStatus?: (status: number) => void;
  } = {},
): Promise<{ ok: true; status: number; data: T | null; notJson?: true } | { ok: false; status: number; body: string }> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined && v !== "") qs.set(k, String(v));
  }
  const url = `${getBaseUrl()}${pathname}${qs.toString() ? `?${qs.toString()}` : ""}`;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (opts.token) headers["Authorization"] = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(url, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: opts.signal,
  });
  opts.onStatus?.(res.status);
  // Keep the status when the body cannot be read: a 401 must stay a 401.
  let raw: string;
  try {
    raw = await res.text();
  } catch (e) {
    return { ok: false, status: res.status, body: safeHint(`the answer could not be read (${(e as Error).message})`) };
  }
  if (res.status >= 200 && res.status < 300) {
    let data: T | null = null;
    let notJson = false;
    if (raw.length > 0) {
      try {
        data = JSON.parse(raw) as T;
      } catch {
        data = null;
        notJson = true;
      }
    }
    // `notJson`: a body came but was not JSON (an HTML proxy page, say) —
    // told apart from an empty body for callers that report the cause.
    return { ok: true, status: res.status, data, ...(notJson ? { notJson } : {}) };
  }
  // INV-13: redact the whole body here: callers cut it for a hint, and a JSON
  // shape cut before its closing quote no longer matches.
  return { ok: false, status: res.status, body: safeHint(raw) };
}
