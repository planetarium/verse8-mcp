import { parseOverrideHost } from "./hostAllowlist.js";

export class IpAssetError extends Error {
  constructor(readonly code: string, readonly dispatched = false) { super(code); }
}
export const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

// INV-3: Both IP asset endpoints carry credentials and require an approved HTTPS host.
function isAllowedIpAssetEndpoint(raw: string): boolean {
  const parsed = parseOverrideHost(raw);
  if (!parsed || parsed.protocol !== "https:") return false;
  return parsed.isLoopback || parsed.host === "verse8.io" || parsed.host.endsWith(".verse8.io") ||
    parsed.host === "vicoop-router.fly.dev";
}

/** Both endpoints are operator configuration. Tool inputs cannot override them. */
export function configuredEndpoint(setting: "VERSE8_TOKEN_EXCHANGE_URL" | "VERSE8_A2A_BASE_URL"): string {
  try {
    const raw = process.env[setting] ?? "";
    if (!isAllowedIpAssetEndpoint(raw)) throw new Error();
    const url = new URL(raw);
    if (url.username || url.password || /[?#]/.test(url.href)) throw new Error();
    return url.href;
  } catch {
    throw new IpAssetError(setting === "VERSE8_TOKEN_EXCHANGE_URL" ? "token_exchange_not_configured" : "a2a_not_configured");
  }
}

export const DOWNLOAD_ORIGINS_SETTING = "VERSE8_IP_ASSET_DOWNLOAD_ORIGINS";

/**
 * INV-18: File URLs are fetched only from operator-listed origins.
 * Returns the exact HTTPS origins files may be downloaded from: an empty set
 * when the setting is unset or blank (URL delivery stays off), `null` when
 * any entry is malformed (nothing is allowed). Storage needs no credential,
 * so unlike the two endpoints the host is not limited to Verse8 domains.
 */
export function configuredDownloadOrigins(): Set<string> | null {
  const origins = new Set<string>();
  for (const entry of (process.env[DOWNLOAD_ORIGINS_SETTING] ?? "").split(",")) {
    const raw = entry.trim();
    if (!raw) continue;
    let url: URL;
    try { url = new URL(raw); } catch { return null; }
    // An entry is an origin and nothing else; one trailing slash is tolerated.
    if (url.protocol !== "https:" || url.username || url.password ||
        (raw.toLowerCase() !== url.origin && raw.toLowerCase() !== `${url.origin}/`)) return null;
    origins.add(url.origin);
  }
  return origins;
}

/** The parsed URL when it is credential-free HTTPS on a listed origin, else `null`. */
export function allowedDownloadUrl(raw: string, origins: Set<string>): URL | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || !origins.has(url.origin)) return null;
  return url;
}

export async function readBody(response: Response, limit: number, phase: "a2a" | "token_exchange"): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new IpAssetError(`${phase}_invalid_response`);
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new IpAssetError(`${phase}_response_too_large`);
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  return Buffer.concat(chunks).toString("utf8");
}
