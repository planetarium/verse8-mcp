import { createHash } from "node:crypto";
import { resolveMcpServices, parseProxyTimeout, type ResolvedService } from "./registry.js";
import { redactHead } from "../util/redact.js";
import { LOGIN_HINT } from "../util/hints.js";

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
  /** `tokenKey` (sha256) of the token whose listing filled this entry — a comparison key, never the token. */
  filledBy: string;
}

/**
 * Everything known about one asset service's tool list, keyed by resolved URL
 * (so env overrides are honored). This is the single source for the listing
 * cache and the listings in flight; only
 * `applyListing` (and the explicit evict / reset) changes it. An evict or
 * reset drops the record and the next listing starts a new one; a listing
 * keeps writing to the record it started on, so one that was already under
 * way can no longer reach the new record.
 */
interface ServiceState {
  /** The last good listing: set only from a real tool array, never cleared by a failure. */
  cache: ServiceCacheEntry | null;
  /** Listings in flight, per token: a call never takes over another token's listing. */
  inFlight: Map<string, Promise<ListingOutcome["kind"]>>;
}
const services: Map<string, ServiceState> = new Map();
const stateOf = (url: string): ServiceState => {
  let s = services.get(url);
  if (!s) services.set(url, (s = { cache: null, inFlight: new Map() }));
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

/** A timeout and the caller's cancellation as one signal (`AbortSignal.any`: Node ≥18.17, as `engines` requires). */
function requestSignal(timeoutMs?: number, cancel?: AbortSignal): AbortSignal | undefined {
  const timeout = timeoutMs && timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  if (!cancel) return timeout;
  if (!timeout) return cancel;
  return AbortSignal.any([timeout, cancel]);
}

async function postRpc(
  url: string,
  body: unknown,
  token: string,
  sessionId?: string | null,
  timeoutMs?: number,
  cancel?: AbortSignal,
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
  const signal = requestSignal(timeoutMs, cancel);
  if (signal) init.signal = signal;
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
 *  4. Refusals are not stored: a listing reports its own outcome to its
 *     caller (`listProxiedTools`, `probeProxiedTools`), so a 401 can neither
 *     outlive the listing nor land on another record.
 *  5. The outcome goes to `state`, the record the listing started on — never
 *     to a record an evict or reset made after it started, so an older
 *     listing cannot fill the newer record ahead of the listing started for
 *     it. A record that was dropped meanwhile still answers its own caller,
 *     but it never fills `toolOwner`; `callProxiedTool` looks up a name left
 *     without an owner itself.
 * Listings made without knowing whose `projectDir` they serve go through
 * `probeProxiedTools`, which reaches this function only when the caller
 * commits.
 */
function applyListing(state: ServiceState, service: ResolvedService, token: string, outcome: ListingOutcome): void {
  if (outcome.kind !== "tools" || state.cache) return;
  state.cache = {
    tools: outcome.tools,
    sessionId: outcome.sessionId,
    url: service.url,
    serviceKey: service.key,
    timeoutMs: service.timeout,
    filledBy: tokenKey(token),
  };
  if (services.get(service.url) === state) {
    for (const t of outcome.tools) {
      if (!toolOwner.has(t.name)) toolOwner.set(t.name, service.url);
    }
  }
}

/**
 * One listing attempt (initialize → initialized → tools/list); touches no
 * state. `cancel`, when given, bounds the whole attempt (one deadline and the
 * host's cancellation, see `privateListingSignal`) and ends it as a failure;
 * without it there is no limit, as before.
 */
async function listService(service: ResolvedService, token: string, cancel?: AbortSignal): Promise<ListingOutcome> {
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
        undefined,
        cancel,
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
        undefined,
        cancel,
      );
      const list = await postRpc(
        service.url,
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
        token,
        sessionId,
        undefined,
        cancel,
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
 * record, which an evict or reset may have replaced meanwhile — with how
 * this token's listing there ended (`null` when the cache answered).
 */
async function discoverServiceRecord(
  service: ResolvedService,
  token: string,
): Promise<{ state: ServiceState; outcome: ListingOutcome["kind"] | null }> {
  const state = stateOf(service.url);
  if (state.cache) return { state, outcome: null };
  const key = tokenKey(token);
  const inFlight = state.inFlight.get(key);
  if (inFlight) return { state, outcome: await inFlight };
  const task = listService(service, token)
    .then((outcome) => {
      applyListing(state, service, token, outcome);
      return outcome.kind;
    })
    .finally(() => {
      // Only this attempt's own entry (an evict may have replaced the map's content).
      if (state.inFlight.get(key) === task) state.inFlight.delete(key);
    });
  state.inFlight.set(key, task);
  return { state, outcome: await task };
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
 * List the asset tools with `token` WITHOUT changing any shared state (the
 * cache): for a listing whose purpose depends on whose `projectDir` it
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
  // Rule 3 on the record each listing started on (rule 5), then this probe's
  // own answer; only if both are empty does the current record's cache answer
  // (as in `listProxiedTools`).
  const tools = annotate(
    outcomes.map(({ service, state, outcome }) => ({
      service,
      tools:
        state.cache?.tools ?? (outcome?.kind === "tools" ? outcome.tools : undefined) ?? sameTokenCache(service.url, token)?.tools ?? [],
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
 * back to the correct upstream, and whether this token's listing of a
 * service still without tools was refused (HTTP 401) or failed (any other
 * failure) — a refusal its listing got, even on a record an evict or reset
 * dropped meanwhile, still counts for this caller.
 */
export async function listProxiedTools(
  token: string | null,
  projectDir?: string,
): Promise<{ tools: ProxiedTool[]; refused: boolean; failed: boolean }> {
  if (!token) return { tools: [], refused: false, failed: false };
  const { services } = resolveMcpServices(projectDir);
  const enabled = services.filter((s) => s.enabled);

  const results = await Promise.all(
    enabled.map(async (service) => ({ service, ...(await discoverServiceRecord(service, token)) })),
  );
  // Rule 3 after the wait: the record each listing started on answers first
  // (another call may have filled it while this one waited for a slower
  // service; a record dropped meanwhile still answers this caller). If that
  // record has no tools — this listing failed — the current record's cache
  // answers instead, but only if the same token filled it: a listing that
  // failed on a dropped record does not hide tools a newer listing with this
  // token already found, and never borrows another login's cache (after a
  // re-login the old token must not find tools and go on to a top-up).
  // (Reading only, so rule 5 holds; the call is still checked against its
  // token before anything is sent.)
  const listed = results.map((r) => ({ ...r, tools: (r.state.cache ?? sameTokenCache(r.service.url, token))?.tools }));
  return {
    tools: annotate(listed.map(({ service, tools }) => ({ service, tools: tools ?? [] }))),
    // A refusal is this listing's own answer: tools found through the
    // fallback must not hide it (the caller may retry with another token).
    refused: results.some(({ state, outcome }) => !state.cache && outcome === "refused"),
    failed: listed.some(({ tools, outcome }) => !tools && outcome === "failed"),
  };
}

/** The current record's cache, only when `token` filled it (compared by `tokenKey`). */
function sameTokenCache(url: string, token: string): ServiceCacheEntry | undefined {
  const cache = cachedEntry(url);
  return cache && cache.filledBy === tokenKey(token) ? cache : undefined;
}

/** `listProxiedTools` without the refusal and failure flags. */
export async function discoverAllProxiedTools(token: string | null, projectDir?: string): Promise<ProxiedTool[]> {
  return (await listProxiedTools(token, projectDir)).tools;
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

/** What the caller knows about a proxied call beyond its name, arguments and token. */
export interface ProxiedCallOptions {
  /** The service the caller's own listing matched the name to (`ProxiedTool.serviceUrl`). */
  serviceUrl?: string;
  /** The host's cancellation of this call: nothing more is sent once it fires. */
  signal?: AbortSignal;
  /**
   * Resolves the call's token again now. Checked before every tools/call
   * (and before listing for the call): a login, logout or token file change
   * while the call waited means it is not sent.
   */
  currentToken?: () => string | null | undefined;
}

/** One deadline (the service's timeout) for all requests of a listing made for one call, plus the caller's cancellation. */
function privateListingSignal(service: ResolvedService, cancel?: AbortSignal): AbortSignal | undefined {
  return requestSignal(service.timeout, cancel);
}

/** `p`, or null as soon as `signal` fires (the work behind `p` goes on for whoever else waits on it). */
function untilCancelled<T>(p: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return p;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise<T | null>((resolve, reject) => {
    const onAbort = () => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** Why a call picked for `token` must not be sent now, or null when its token is still the one that resolves. */
function tokenNoLongerCurrent(token: string, opts: ProxiedCallOptions): { ok: false; error: string; hint: string } | null {
  return opts.currentToken ? staleTokenError(token, opts.currentToken()) : null;
}

/**
 * The result for a call picked for `token` when its token now resolves to
 * `now` (re-login, logout, a token file change), or null when it is the same.
 * Shared with the server's check before the jam top-up.
 */
export function staleTokenError(
  token: string,
  now: string | null | undefined,
): { ok: false; error: string; hint: string } | null {
  if (now === token) return null;
  return now
    ? {
        ok: false,
        error: "token_changed",
        hint: "The Verse8 token for this call changed while it was waiting (a new login or token file), so it was not sent. Call the tool again.",
      }
    : { ok: false, error: "not_logged_in", hint: `No Verse8 login any more, so this call was not sent: ${LOGIN_HINT}; then call the tool again.` };
}

/**
 * Find `name` for a call whose tool has no owner — an evict or reset while
 * the caller waited (e.g. for a jam top-up) can drop the owner its own
 * listing saw. Only the service that listing matched is looked at. If it is
 * cached, its cache answers and nothing is sent. Otherwise it is listed once
 * with `token`, all three requests under one deadline of the service's
 * timeout and under the caller's cancellation. Either way the call never
 * evicts or fills the shared record, because `token` was picked before the
 * reset: a session it lists serves this call only, and a cached session it
 * uses is left for the record's own callers to evict.
 */
async function findToolPrivately(
  name: string,
  token: string,
  opts: ProxiedCallOptions,
): Promise<{ entry?: ServiceCacheEntry; refused?: boolean; failed?: boolean }> {
  const service = resolveMcpServices().services.find((s) => s.enabled && s.url === opts.serviceUrl);
  if (!service) return {};
  const cache = cachedEntry(service.url);
  if (cache) return cache.tools.some((t) => t.name === name) ? { entry: { ...cache } } : {};
  console.error(`[verse8-proxy:${service.key}] '${name}' lost its owner while the call waited; listing for this call only`);
  const outcome = await listService(service, token, privateListingSignal(service, opts.signal));
  if (outcome.kind !== "tools") return outcome.kind === "refused" ? { refused: true } : { failed: true };
  if (!outcome.tools.some((t) => t.name === name)) return {};
  return {
    entry: {
      tools: outcome.tools,
      sessionId: outcome.sessionId,
      url: service.url,
      serviceKey: service.key,
      timeoutMs: service.timeout,
      filledBy: tokenKey(token),
    },
  };
}

const CALL_CANCELLED = {
  ok: false as const,
  error: "call_cancelled",
  hint: "The call was cancelled; no tools/call was sent after the cancellation.",
};

/**
 * Forward a `tools/call` to whichever service owns `name`. Returns the raw
 * JSON-RPC result envelope.
 *
 * Before every tools/call (first and retry) the call is dropped if the host
 * cancelled it (`call_cancelled`) or its token no longer resolves the same
 * (`token_changed`, or `not_logged_in` after a logout).
 *
 * A name without an owner (an evict or reset while the caller waited) is
 * looked up once more on the service the caller's listing matched
 * (`findToolPrivately`). If that listing is refused it returns
 * `upstream_http_401`, if it fails `upstream_unreachable`, and if the
 * service does not list the name `unknown_tool`.
 *
 * Retries ONCE on an "expired session" signal (INV-10): evicts the shared
 * record (unless the name had lost its owner), lists the service again for
 * a fresh mcp-session-id (initialize → notifications/initialized →
 * tools/list), and re-issues the tools/call only with a fresh session — a
 * non-empty mcp-session-id other than the one that expired; without one the
 * first response surfaces. Cancellation and the token are checked before the
 * evict and again after the listing. A failed retry surfaces as it came.
 */
export async function callProxiedTool(
  name: string,
  args: unknown,
  token: string,
  opts: ProxiedCallOptions = {},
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
  // Set when the owner was gone: the entry the lookup found. Such a call
  // never evicts or fills the shared record (see `findToolPrivately`).
  let own: ServiceCacheEntry | undefined;
  if (!url) {
    // A reset may mean another login: never list with a token that no longer resolves.
    const stale = tokenNoLongerCurrent(token, opts);
    if (stale) return stale;
    if (opts.signal?.aborted) return CALL_CANCELLED;
    const lookup = await findToolPrivately(name, token, opts);
    if (!lookup.entry) {
      // Cancellation and a token change while the lookup ran come first: they
      // explain a failed listing better than the listing's own answer.
      if (opts.signal?.aborted) return CALL_CANCELLED;
      const staleNow = tokenNoLongerCurrent(token, opts);
      if (staleNow) return staleNow;
      if (lookup.refused) {
        return { ok: false, error: "upstream_http_401", hint: "The asset service refused the token while listing its tools (HTTP 401)." };
      }
      if (lookup.failed) {
        return { ok: false, error: "upstream_unreachable", hint: "The asset service could not be listed just now; calling again may work." };
      }
      return {
        ok: false,
        error: "unknown_tool",
        hint: opts.serviceUrl
          ? `tool '${name}' is not listed by the service it was matched to`
          : `tool '${name}' was not discovered from any enabled proxy service`,
      };
    }
    own = lookup.entry;
    url = own.url;
  }
  const callUrl = url;
  let cacheEntry = own ?? cachedEntry(callUrl);
  let serviceKey = cacheEntry?.serviceKey;
  let sessionId = cacheEntry?.sessionId ?? null;
  let timeoutMs = cacheEntry?.timeoutMs ?? parseProxyTimeout();

  const runCall = async () => {
    // Checked right before every send, first and retry (it may be paid): a
    // cancelled call, or one whose token changed while it waited — even if a
    // listing with the new token has refilled the owner meanwhile — is not sent.
    if (opts.signal?.aborted) return CALL_CANCELLED;
    const stale = tokenNoLongerCurrent(token, opts);
    if (stale) return stale;
    try {
      return { ok: true as const, resp: await postToolsCall(callUrl, name, args, token, sessionId, timeoutMs) };
    } catch (e) {
      // A call whose tool had lost its owner leaves the shared record alone.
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

  // Session-expiry retry: evict the shared record unless the name had lost
  // its owner, list again for a fresh session, and resend once — only with a
  // fresh session (non-empty and not the one that expired).
  // INV-10: MCP proxy session retry is single-shot
  if (isSessionExpiredResponse(resp)) {
    const expiredSession = sessionId;
    // Before anything is evicted or listed: a call cancelled while its first
    // tools/call was out stops here, and a token that no longer resolves is
    // never used to list (it would refill the shared record).
    if (opts.signal?.aborted) return { ...CALL_CANCELLED, serviceKey };
    const stale = tokenNoLongerCurrent(token, opts);
    if (stale) return { ...stale, serviceKey };
    if (!own) evictServiceCache(callUrl);
    const { services } = resolveMcpServices();
    const match = services.find((s) => s.url === callUrl && s.enabled);
    if (match) {
      if (own) {
        // Renewed for this call only: nothing shared is written.
        const outcome = await listService(match, token, privateListingSignal(match, opts.signal));
        cacheEntry = outcome.kind === "tools" ? { ...own, sessionId: outcome.sessionId } : undefined;
      } else {
        // The session from the record this retry's own listing wrote to (rule
        // 5): another call's evict or a reset may have replaced the map's
        // record meanwhile, and that one can still be empty. Other calls may
        // wait on the same listing, so a cancellation only stops this wait.
        const record = await untilCancelled(discoverServiceRecord(match, token), opts.signal);
        cacheEntry = record?.state.cache ?? undefined;
      }
      // A cancellation or a token change during the renewal ends the call as
      // such, not as the session error or the renewal's own failure.
      if (opts.signal?.aborted) return { ...CALL_CANCELLED, serviceKey };
      const staleNow = tokenNoLongerCurrent(token, opts);
      if (staleNow) return { ...staleNow, serviceKey };
      // No fresh session, no retry: resending without one, or with the one
      // that just expired, could only repeat the session error.
      const fresh = cacheEntry?.sessionId;
      if (cacheEntry && fresh && fresh !== expiredSession) {
        sessionId = fresh;
        serviceKey = cacheEntry.serviceKey ?? serviceKey;
        const second = await runCall();
        if (!second.ok) {
          return { ok: false, error: second.error, hint: second.hint, serviceKey };
        }
        resp = second.resp;
      }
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
  opts: ProxiedCallOptions = {},
): Promise<
  | { ok: true; result: unknown }
  | { ok: false; error: string; hint?: string; upstream?: unknown }
> {
  const r = await callProxiedTool(name, args, token, opts);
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
  // record (cache, listings in flight) so the next call lists anew.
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
