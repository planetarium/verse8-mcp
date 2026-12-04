import { createHash } from "node:crypto";
import { resolveMcpServices, parseProxyTimeout, type ResolvedService } from "./registry.js";
import { redactHead } from "../util/redact.js";

/**
 * Stateless HTTP proxy to Verse8 MCP services (JSON-RPC 2.0).
 *
 * Discovers tools from all enabled services via initialize/tools/list,
 * caches per-service session IDs, and retries once on session expiry.
 * First-discovery-wins on tool-name collisions across services.
 * (M1b-4 — canonical home; back-compat shim lives in imageMcp.ts.)
 */

export interface UpstreamTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

/** Tool entry enriched with its owning service (for routing call()s). */
export interface ProxiedTool extends UpstreamTool {
  serviceKey: string;
  serviceLabel: string;
  serviceUrl: string;
}

interface ServiceCacheEntry {
  tools: UpstreamTool[];
  sessionId: string | null;
  url: string;
  serviceKey: string;
  timeoutMs: number;
}

/**
 * Everything known about one asset service's tool list, keyed by resolved URL
 * (so env overrides are honored). This is the single source for the listing
 * cache, the tokens it refused and the listings in flight; only
 * `applyListing` (and the explicit evict / reset) changes it. An evict or
 * reset drops the record and the next listing starts a new one; a listing
 * keeps writing to the record it started on, so one that was already under
 * way can no longer reach the new record.
 */
interface ServiceState {
  /** The last good listing: set only from a real tool array, never cleared by a failure. */
  cache: ServiceCacheEntry | null;
  /** Tokens (sha256) whose latest listing here was refused with HTTP 401 while `cache` is empty. */
  refused: Set<string>;
  /** Listings in flight, per token: a call never takes over another token's listing. */
  inFlight: Map<string, Promise<UpstreamTool[]>>;
}
const services: Map<string, ServiceState> = new Map();
const stateOf = (url: string): ServiceState => {
  let s = services.get(url);
  if (!s) services.set(url, (s = { cache: null, refused: new Set(), inFlight: new Map() }));
  return s;
};
const cachedEntry = (url: string): ServiceCacheEntry | undefined => services.get(url)?.cache ?? undefined;
// Tool-name → owning service URL, populated as services discover.
const toolOwner: Map<string, string> = new Map();

function jsonRpcHeaders(
  token: string,
  sessionId?: string | null,
): Record<string, string> {
  const h: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${token}`,
  };
  if (sessionId) h["mcp-session-id"] = sessionId;
  return h;
}

async function postRpc(
  url: string,
  body: unknown,
  token: string,
  sessionId?: string | null,
  timeoutMs?: number,
): Promise<{
  status: number;
  json: any;
  sessionId: string | null;
  raw: string;
}> {
  const init: RequestInit = {
    method: "POST",
    headers: jsonRpcHeaders(token, sessionId),
    body: JSON.stringify(body),
  };
  if (timeoutMs && timeoutMs > 0) {
    init.signal = AbortSignal.timeout(timeoutMs);
  }
  const res = await fetch(url, init);
  const raw = await res.text();
  let json: any = null;
  if (raw.length > 0) {
    try {
      json = JSON.parse(raw);
    } catch {
      // Could be an SSE envelope — extract `data:` line payloads.
      for (const line of raw.split(/\r?\n/)) {
        if (line.startsWith("data:")) {
          try {
            json = JSON.parse(line.slice(5).trim());
            break;
          } catch {
            /* keep looking */
          }
        }
      }
    }
  }
  const sid = res.headers.get("mcp-session-id");
  return { status: res.status, json, sessionId: sid, raw };
}

const tokenKey = (token: string): string => createHash("sha256").update(token).digest("hex");

/** What one listing attempt at one service gave, before any state is touched. */
type ListingOutcome =
  | { kind: "tools"; tools: UpstreamTool[]; sessionId: string | null }
  /** HTTP 401 on initialize or tools/list. */
  | { kind: "refused" }
  /** Any other status, a 2xx without a tool array (e.g. a JSON-RPC error), a network error. */
  | { kind: "failed" };

/**
 * The only writer of a service's listing state. Rules (tests pin each one):
 *  1. Only a real tool array fills the cache, and a cache that is already
 *     there is kept (a later listing never replaces it).
 *  2. A failure or a 2xx without tools never replaces or clears a good cache.
 *  3. The caller gets the cached tools whenever there are any, whatever its
 *     own listing gave — a call whose listing failed after another token
 *     filled the cache still finds its tool.
 *  4. Refusals: a 401 records this token while the cache is empty; filling
 *     the cache drops them all (the tools are known again); any other failure
 *     drops this token's (its latest answer is no longer "refused").
 *  5. The outcome goes to `state`, the record the listing started on — never
 *     to a record an evict or reset made after it started, so an older
 *     listing cannot fill (or record a refusal on) the newer record ahead of
 *     the listing started for it. A record that was dropped meanwhile still
 *     answers its own caller, but it never fills `toolOwner`;
 *     `callProxiedTool` looks up a name left without an owner privately.
 * Listings made without knowing whose `projectDir` they serve go through
 * `probeProxiedTools`, which reaches this function only when the caller
 * commits.
 */
function applyListing(
  state: ServiceState,
  service: ResolvedService,
  token: string,
  outcome: ListingOutcome,
): UpstreamTool[] {
  const key = tokenKey(token);
  if (outcome.kind === "tools") {
    if (!state.cache) {
      state.cache = {
        tools: outcome.tools,
        sessionId: outcome.sessionId,
        url: service.url,
        serviceKey: service.key,
        timeoutMs: service.timeout,
      };
      if (services.get(service.url) === state) {
        for (const t of outcome.tools) {
          if (!toolOwner.has(t.name)) toolOwner.set(t.name, service.url);
        }
      }
    }
    state.refused.clear();
  } else if (outcome.kind === "refused") {
    if (!state.cache) state.refused.add(key);
  } else {
    state.refused.delete(key);
  }
  return state.cache?.tools ?? [];
}

/**
 * One listing attempt (initialize → initialized → tools/list); touches no
 * state. `timeoutMs` bounds each request (none by default, as before).
 */
async function listService(service: ResolvedService, token: string, timeoutMs?: number): Promise<ListingOutcome> {
  try {
    const init = await postRpc(
        service.url,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "verse8-mcp-proxy", version: "0.1.0" },
          },
        },
        token,
        null,
        timeoutMs,
      );
      if (init.status < 200 || init.status >= 300) {
        console.error(
          `[verse8-proxy:${service.key}] initialize failed: HTTP ${init.status}`,
        );
        return init.status === 401 ? { kind: "refused" } : { kind: "failed" };
      }
      const sessionId = init.sessionId;
      await postRpc(
        service.url,
        { jsonrpc: "2.0", method: "notifications/initialized" },
        token,
        sessionId,
        timeoutMs,
      );
      const list = await postRpc(
        service.url,
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        token,
        sessionId,
        timeoutMs,
      );
      if (list.status < 200 || list.status >= 300) {
        console.error(
          `[verse8-proxy:${service.key}] tools/list failed: HTTP ${list.status}`,
        );
        return list.status === 401 ? { kind: "refused" } : { kind: "failed" };
      }
      const tools = list.json?.result?.tools;
      const named = (t: unknown): boolean =>
        !!t && typeof t === "object" && typeof (t as { name?: unknown }).name === "string";
      if (!Array.isArray(tools) || !tools.every(named)) {
        // e.g. a 200 carrying a JSON-RPC error, or an item without a name: not a listing.
        console.error(`[verse8-proxy:${service.key}] tools/list answered without a tool list`);
        return { kind: "failed" };
      }
      return { kind: "tools", tools: tools as UpstreamTool[], sessionId };
  } catch (e) {
    console.error(
      `[verse8-proxy:${service.key}] discovery error: ${(e as Error).message}`,
    );
    return { kind: "failed" };
  }
}

/**
 * List one service with `token` through `applyListing` and return the record
 * the listing started on (rule 5) — read its cache, not the map's current
 * record, which an evict or reset may have replaced meanwhile.
 */
async function discoverServiceRecord(service: ResolvedService, token: string): Promise<ServiceState> {
  const state = stateOf(service.url);
  if (state.cache) return state;
  const key = tokenKey(token);
  const inFlight = state.inFlight.get(key);
  if (inFlight) {
    await inFlight;
    return state;
  }
  const task = listService(service, token)
    .then((outcome) => applyListing(state, service, token, outcome))
    .finally(() => {
      // Only this attempt's own entry (an evict may have replaced the map's content).
      if (state.inFlight.get(key) === task) state.inFlight.delete(key);
    });
  state.inFlight.set(key, task);
  await task;
  return state;
}

/** This token's view of one service's tools, through `applyListing`. */
async function discoverServiceTools(service: ResolvedService, token: string): Promise<UpstreamTool[]> {
  return (await discoverServiceRecord(service, token)).cache?.tools ?? [];
}

/**
 * Did a service whose tools are still unknown refuse this token (HTTP 401)
 * while listing them? (Refusals only exist while that service has no cache.)
 */
export function discoveryRejectedToken(token: string): boolean {
  const key = tokenKey(token);
  for (const state of services.values()) {
    if (!state.cache && state.refused.has(key)) return true;
  }
  return false;
}

/**
 * The cached listing of a proxied tool, without sending anything. Lets the
 * caller read the tool's schema before it picks a token.
 */
export function cachedProxiedTool(name: string): UpstreamTool | undefined {
  const url = toolOwner.get(name);
  return url ? cachedEntry(url)?.tools.find((t) => t.name === name) : undefined;
}

function annotate(results: Array<{ service: ResolvedService; tools: UpstreamTool[] }>): ProxiedTool[] {
  const seen = new Set<string>();
  const combined: ProxiedTool[] = [];
  for (const { service, tools } of results) {
    for (const t of tools) {
      if (seen.has(t.name)) continue;
      seen.add(t.name);
      combined.push({ ...t, serviceKey: service.key, serviceLabel: service.label, serviceUrl: service.url });
    }
  }
  return combined;
}

/**
 * List the asset tools with `token` WITHOUT changing any shared state (cache,
 * refusals): for a listing whose purpose depends on whose `projectDir` it
 * serves, which only its result can tell. Cached services answer from the
 * cache. `commit()` hands the outcomes to `applyListing` — call it only once
 * the listing is known to be the caller's own; otherwise drop the result.
 * Like any listing, a committed outcome goes to the record its listing
 * started on (rule 5).
 */
export async function probeProxiedTools(
  token: string,
): Promise<{ tools: ProxiedTool[]; refused: boolean; commit: () => void }> {
  const enabled = resolveMcpServices().services.filter((s) => s.enabled);
  const outcomes = await Promise.all(
    enabled.map(async (service) => {
      // The record this listing starts on (an empty record reads the same as none).
      const state = stateOf(service.url);
      if (state.cache) return { service, state, outcome: null };
      return { service, state, outcome: await listService(service, token) };
    }),
  );
  const tools = annotate(
    outcomes.map(({ service, outcome }) => ({
      service,
      tools: cachedEntry(service.url)?.tools ?? (outcome?.kind === "tools" ? outcome.tools : []),
    })),
  );
  return {
    tools,
    refused: outcomes.some(({ outcome }) => outcome?.kind === "refused"),
    commit: () => {
      for (const { service, state, outcome } of outcomes) if (outcome) applyListing(state, service, token, outcome);
    },
  };
}

/**
 * Discover tools from ALL enabled services, deduplicating by tool name.
 * First-discovery-wins on name collisions (e.g. `asset_wait`). Returns an
 * array annotated with each tool's owning service so callers can route
 * back to the correct upstream.
 */
export async function discoverAllProxiedTools(
  token: string | null,
  projectDir?: string,
): Promise<ProxiedTool[]> {
  if (!token) return [];
  const { services } = resolveMcpServices(projectDir);
  const enabled = services.filter((s) => s.enabled);

  const perServiceResults = await Promise.all(
    enabled.map(async (s) => ({ service: s, tools: await discoverServiceTools(s, token) })),
  );
  // Rule 3 again after the wait: another call may have filled a service's
  // cache while this one was still waiting for a slower service.
  return annotate(perServiceResults.map(({ service, tools }) => ({ service, tools: cachedEntry(service.url)?.tools ?? tools })));
}

/**
 * Back-compat alias: prior versions proxied only the image service.
 * New callers should use discoverAllProxiedTools() directly.
 */
export async function discoverImageTools(
  token: string | null,
): Promise<UpstreamTool[]> {
  return discoverAllProxiedTools(token);
}

/**
 * Does the upstream response indicate "the session-id you echoed is no
 * longer valid, please reinit"? Checks both the HTTP status (4xx) and the
 * JSON-RPC error body. Signals we recognize:
 *   - message contains "session" (case-insensitive) anywhere — covers
 *     "No valid session ID provided", "session expired", "invalid session"
 *   - upstream returned 400/401/404 with a body mentioning session
 */
function isSessionExpiredResponse(resp: {
  status: number;
  json: any;
  raw: string;
}): boolean {
  const bodyMentionsSession =
    typeof resp.raw === "string" && /session/i.test(resp.raw);
  const jsonMessage =
    typeof resp.json?.error?.message === "string"
      ? resp.json.error.message
      : "";
  if (/session/i.test(jsonMessage)) return true;
  if (
    (resp.status === 400 || resp.status === 401 || resp.status === 404) &&
    bodyMentionsSession
  ) {
    return true;
  }
  return false;
}

async function postToolsCall(
  url: string,
  name: string,
  args: unknown,
  token: string,
  sessionId: string | null,
  timeoutMs?: number,
): Promise<{ status: number; json: any; sessionId: string | null; raw: string }> {
  return postRpc(
    url,
    {
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name, arguments: args ?? {} },
    },
    token,
    sessionId,
    timeoutMs,
  );
}

/**
 * Find `name` for a call whose tool has no owner — an evict or reset while
 * the caller waited (e.g. for a jam top-up) can drop the owner its own
 * listing saw. Enabled services are tried in order and the first that lists
 * the name wins: a cached service answers from its cache and sends nothing;
 * one without a cache is listed with `token` under its own timeout, and that
 * listing answers this call only. It writes no shared state, because `token`
 * was picked before the reset and may belong to the previous account.
 */
async function findToolPrivately(
  name: string,
  token: string,
): Promise<{ entry?: ServiceCacheEntry; private?: boolean; refused: boolean }> {
  let refused = false;
  for (const service of resolveMcpServices().services.filter((s) => s.enabled)) {
    const cache = cachedEntry(service.url);
    if (cache) {
      if (cache.tools.some((t) => t.name === name)) return { entry: cache, refused };
      continue;
    }
    console.error(`[verse8-proxy:${service.key}] '${name}' has no owner: listing again for this call only`);
    const outcome = await listService(service, token, service.timeout);
    if (outcome.kind === "refused") refused = true;
    if (outcome.kind === "tools" && outcome.tools.some((t) => t.name === name)) {
      const entry = { tools: outcome.tools, sessionId: outcome.sessionId, url: service.url, serviceKey: service.key, timeoutMs: service.timeout };
      return { entry, private: true, refused };
    }
  }
  return { refused };
}

/**
 * Forward a `tools/call` to whichever service owns `name`. Returns the raw
 * JSON-RPC result envelope. A name without an owner is looked up once more
 * (`findToolPrivately`); if no enabled service lists it then, returns an
 * `unknown_tool` error.
 *
 * Retries ONCE on an "expired session" signal: evicts the cached session,
 * re-runs discovery (initialize → notifications/initialized → tools/list)
 * to obtain a fresh mcp-session-id, then re-issues the tools/call. Two
 * consecutive session-error replies surface verbatim.
 */
export async function callProxiedTool(
  name: string,
  args: unknown,
  token: string,
): Promise<
  | { ok: true; result: unknown; serviceKey: string }
  | {
      ok: false;
      error: string;
      hint?: string;
      upstream?: unknown;
      serviceKey?: string;
    }
> {
  let url: string | undefined = toolOwner.get(name);
  // Set when the session comes from this call's own private listing (below).
  let own: ServiceCacheEntry | undefined;
  // The entry the lookup found, kept rather than read again after its awaits.
  let found: ServiceCacheEntry | undefined;
  if (!url) {
    const lookup = await findToolPrivately(name, token);
    if (!lookup.entry) {
      return {
        ok: false,
        error: "unknown_tool",
        hint:
          `tool '${name}' was not discovered from any enabled proxy service` +
          (lookup.refused ? " (a service refused the token while listing its tools: HTTP 401)" : ""),
      };
    }
    found = lookup.entry;
    url = found.url;
    if (lookup.private) own = found;
  }
  const callUrl = url;
  let cacheEntry = found ?? cachedEntry(callUrl);
  let serviceKey = cacheEntry?.serviceKey;
  let sessionId = cacheEntry?.sessionId ?? null;
  let timeoutMs = cacheEntry?.timeoutMs ?? parseProxyTimeout();

  const runCall = async () => {
    try {
      return { ok: true as const, resp: await postToolsCall(callUrl, name, args, token, sessionId, timeoutMs) };
    } catch (e) {
      // A private session belongs to no record: the shared one is left alone.
      if (!own) evictServiceCache(callUrl);
      return {
        ok: false as const,
        error: "upstream_unreachable",
        hint: (e as Error).message,
      };
    }
  };

  let first = await runCall();
  if (!first.ok) {
    return { ok: false, error: first.error, hint: first.hint, serviceKey };
  }
  let resp = first.resp;

  // Session-expiry retry: evict cache, rediscover to get a fresh session,
  // then re-issue the same tools/call exactly once.
  // INV-10: MCP proxy session retry is single-shot
  if (isSessionExpiredResponse(resp)) {
    if (!own) evictServiceCache(callUrl);
    const { services } = resolveMcpServices();
    const match = services.find((s) => s.url === callUrl && s.enabled);
    if (match) {
      if (own) {
        // A private session is renewed privately too: still nothing shared is written.
        const outcome = await listService(match, token, match.timeout);
        cacheEntry = outcome.kind === "tools" ? { ...own, sessionId: outcome.sessionId } : undefined;
      } else {
        // The session from the record this retry's own listing wrote to (rule
        // 5): another call's evict or a reset may have replaced the map's
        // record meanwhile, and that one can still be empty.
        cacheEntry = (await discoverServiceRecord(match, token)).cache ?? undefined;
      }
      sessionId = cacheEntry?.sessionId ?? null;
      serviceKey = cacheEntry?.serviceKey ?? serviceKey;
      const second = await runCall();
      if (!second.ok) {
        return { ok: false, error: second.error, hint: second.hint, serviceKey };
      }
      resp = second.resp;
    }
    // If the service no longer resolves (e.g. disabled mid-session) or
    // rediscovery failed, fall through and let the first response surface
    // as-is — the caller sees the original upstream message.
  }

  if (resp.status < 200 || resp.status >= 300) {
    return {
      ok: false,
      error: `upstream_http_${resp.status}`,
      // Trim and redact via the central registry. The previous inline
      // regex only covered the Bearer header; safeHint catches PATs,
      // oauth2 URLs, and JSON token fields too. (US-M0-6.)
      hint: redactHead(resp.raw, 500),
      serviceKey,
    };
  }

  if (resp.json && resp.json.error) {
    return {
      ok: false,
      error: "upstream_error",
      hint: resp.json.error.message || "upstream returned JSON-RPC error",
      upstream: resp.json.error,
      serviceKey,
    };
  }

  return { ok: true, result: resp.json?.result, serviceKey: serviceKey ?? "?" };
}

/** Back-compat alias used by server.ts before the multi-service refactor. */
export async function callImageTool(
  name: string,
  args: unknown,
  token: string,
): Promise<
  | { ok: true; result: unknown }
  | { ok: false; error: string; hint?: string; upstream?: unknown }
> {
  const r = await callProxiedTool(name, args, token);
  if (r.ok) return { ok: true, result: r.result };
  return {
    ok: false,
    error: r.error,
    hint: r.hint,
    upstream: (r as { upstream?: unknown }).upstream,
  };
}

/**
 * Drop all cached state for a single upstream URL (used when a service goes
 * unreachable mid-session so the next tools/list re-attempts discovery).
 */
function evictServiceCache(url: string): void {
  // Deliberate: an expired session or an unreachable service drops the whole
  // record (cache, refusals, listings in flight) so the next call lists anew.
  services.delete(url);
  for (const [toolName, owner] of toolOwner) {
    if (owner === url) toolOwner.delete(toolName);
  }
}

/**
 * Clear all per-service discovery caches and tool ownership. Public API —
 * call after a token change (re-login) so stale session IDs and tool schemas
 * tied to the previous account are discarded.
 */
export function resetProxyCaches(): void {
  services.clear();
  toolOwner.clear();
}

/** Test-only alias — kept for back-compat with the smoke suite. */
export function _resetImageProxyCacheForTests(): void {
  resetProxyCaches();
}
