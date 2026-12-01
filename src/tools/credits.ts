import { createHash } from "node:crypto";
import { z } from "zod";
import {
  formatCreditUsd,
  getToolUsageEvents,
  getUserCredit,
  isFailureStatus,
  requestJamTopup,
  type CreditEvent,
  type CreditReadOptions,
} from "../api/credit.js";
import { creditSettingsUrl } from "../api/verse8Web.js";
import { resolveJamProject } from "../context/msuProject.js";
import { rejectedTokenHint, resolveTokenForCall } from "../context/token.js";
import { detectVerseProject } from "../context/verseProject.js";
import { LOGIN_HINT } from "../util/hints.js";
import { safeErrorHint } from "../util/redact.js";
import { isSafeAbsPath } from "../util/safePath.js";
import { projectDirField } from "./verseContext.js";

/**
 * `verse8_credits` — the account's credit balance and what the asset tools
 * actually charged, from the same endpoints as the web settings page. Prices
 * are not hard-coded here: the web's price table is a static list on its own
 * page, while the usage events carry the amount that was really billed.
 * Buying credits is a browser checkout, so the tool only points at it.
 */

export const creditsInputSchema = z
  .object({
    page: z.number().int().min(1).max(1000).optional().describe("Tool-usage page, 1-based (default 1)."),
    limit: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe("Tool-usage events per page (default 20, the web page size)."),
    projectDir: projectDirField.optional(),
  })
  .strict();

export type CreditsInput = z.infer<typeof creditsInputSchema>;

export interface ToolCharge {
  tool: string | null;
  usageCount: number | null;
  /** Unsigned USD, as the web lists it. */
  amountUsd: string;
  at: string | null;
}

/** Same amount the web shows for an event (verse8-vibe `getEventAmountUsd`). */
export function toolCharge(event: CreditEvent): ToolCharge {
  const fromRaw = formatCreditUsd(event.creditAmount);
  const amount =
    fromRaw !== null ? fromRaw.replace(/^-/, "") : (event.creditAmountUsd ?? "0.00").replace("-", "");
  const usage = event.toolUsageEvent ?? null;
  return {
    tool: usage?.actualToolName ?? usage?.requestedToolName ?? null,
    usageCount: typeof usage?.usageCount === "number" ? usage.usageCount : null,
    amountUsd: amount,
    at: event.createdAt ?? null,
  };
}

/**
 * How long these credit calls wait on v8-meme-api (`readMs` for
 * verse8_credits, the rest for the asset-tool hooks). Mutable so tests can
 * shorten them; nothing else writes it.
 */
export const CREDIT_HOOK_TIMEOUTS = { readMs: 15_000, topupMs: 10_000, balanceMs: 5_000 };

/**
 * Runs `f` with a signal that aborts after `ms`, when `outer` aborts, and
 * once `f` has settled — so a request still open when another one failed
 * does not outlive the call. A plain timer rather than AbortSignal.timeout,
 * which does not keep the process alive.
 */
async function withTimeout<T>(ms: number, f: (signal: AbortSignal) => Promise<T>, outer?: AbortSignal): Promise<T> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  const onOuterAbort = (): void => ac.abort();
  if (outer?.aborted) ac.abort();
  else outer?.addEventListener("abort", onOuterAbort, { once: true });
  try {
    return await f(ac.signal);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", onOuterAbort);
    ac.abort();
  }
}

type ApiFailure = { ok: false; status: number; body: string };

type Which = "first" | "second";

/**
 * Run two credit reads side by side. The first thing that goes wrong decides
 * the result (the rule for what "wrong" is lives in `getCredit`):
 *  - a failing status, the moment its headers arrive — the body is still
 *    read for detail, the other read is cancelled at once;
 *  - a 2xx whose body is not a valid answer (e.g. no `credits`);
 *  - a read that throws (network, cancel, time limit), which is rethrown.
 * Each read has its own cancel switch, so cancelling the other read never
 * cuts the deciding read's own body. Whatever the cancelled read does after
 * that is ignored: a 2xx our cancel cut off is not an error answer, and its
 * AbortError does not replace the real cause. A 2xx cut off by the caller's
 * cancel or time limit counts as that abort.
 */
async function firstFailureOrBoth<A extends { ok: true }, B extends { ok: true }>(
  outer: AbortSignal,
  first: (opts: CreditReadOptions) => Promise<A | ApiFailure>,
  second: (opts: CreditReadOptions) => Promise<B | ApiFailure>,
): Promise<{ ok: true; results: [A, B] } | { ok: false; which: Which; failure: ApiFailure }> {
  const controllers: Record<Which, AbortController> = { first: new AbortController(), second: new AbortController() };
  const other = (w: Which): Which => (w === "first" ? "second" : "first");
  const onOuterAbort = (): void => {
    controllers.first.abort(outer.reason);
    controllers.second.abort(outer.reason);
  };
  if (outer.aborted) onOuterAbort();
  else outer.addEventListener("abort", onOuterAbort, { once: true });

  type Decision = { kind: "answer"; which: Which } | { kind: "thrown"; error: unknown };
  let decision: Decision | undefined;
  const statusSeen: Partial<Record<Which, number>> = {};
  const decide = (d: Decision, cancel: Which | "both"): void => {
    if (decision) return; // the first thing that went wrong wins
    decision = d;
    if (cancel === "both") onOuterAbort();
    else controllers[cancel].abort();
  };
  const run = <T>(which: Which, read: (opts: CreditReadOptions) => Promise<T | ApiFailure>): Promise<T | ApiFailure> =>
    read({
      signal: controllers[which].signal,
      onStatus: (status) => {
        statusSeen[which] = status;
        if (isFailureStatus(status)) decide({ kind: "answer", which }, other(which));
      },
    }).then(
      (r) => {
        const failure = r as ApiFailure;
        if (failure.ok === false && !isFailureStatus(failure.status)) {
          // A 2xx that is not a valid answer: an error answer unless a
          // cancel cut its body off (ours: ignored; the caller's: that abort).
          if (!controllers[which].signal.aborted) decide({ kind: "answer", which }, other(which));
          else if (outer.aborted) decide({ kind: "thrown", error: outer.reason }, "both");
        }
        return r;
      },
      (e) => {
        decide({ kind: "thrown", error: e }, other(which));
        throw e;
      },
    );
  try {
    const settled = await Promise.allSettled([run("first", first), run("second", second)]);
    const d = decision as Decision | undefined;
    if (d?.kind === "thrown") throw d.error;
    if (d?.kind === "answer") {
      const s = settled[d.which === "first" ? 0 : 1];
      const failure =
        s.status === "fulfilled" && (s.value as ApiFailure).ok === false
          ? (s.value as ApiFailure)
          : { ok: false as const, status: statusSeen[d.which] ?? 0, body: "the answer could not be read" };
      return { ok: false, which: d.which, failure };
    }
    return { ok: true, results: [(settled[0] as PromiseFulfilledResult<A>).value, (settled[1] as PromiseFulfilledResult<B>).value] };
  } finally {
    outer.removeEventListener("abort", onOuterAbort);
  }
}

export type CreditsResult =
  | {
      ok: true;
      balanceUsd: string;
      toolUsage: { total: number; page: number; limit: number; events: ToolCharge[] };
      settingsUrl: string;
      hint: string;
    }
  | { ok: false; error: "not_logged_in" | "upstream_error" | "upstream_unreachable"; hint: string; status?: number };

export async function runCredits(
  input: CreditsInput,
  serverCwd: string = process.cwd(),
  signal?: AbortSignal,
): Promise<CreditsResult> {
  const { token, ...tokenWhere } = resolveTokenForCall(input.projectDir, serverCwd);
  if (!token) return { ok: false, error: "not_logged_in", hint: LOGIN_HINT };
  const rejected = (status: number): string => (status === 401 ? ` ${rejectedTokenHint(tokenWhere)}` : "");
  const page = input.page ?? 1;
  const limit = input.limit ?? 20;
  const settingsUrl = creditSettingsUrl();
  try {
    // The two reads run side by side. The first one that answers with an
    // error decides the result at once: the other read is cancelled, so a
    // 401 already received is not lost to the other read hanging until the
    // time limit.
    const reads = await withTimeout(
      CREDIT_HOOK_TIMEOUTS.readMs,
      (s) => firstFailureOrBoth(s, (o) => getUserCredit(token, o), (o) => getToolUsageEvents(token, page, limit, o)),
      signal,
    );
    if (!reads.ok) {
      const route = reads.which === "first" ? "/v1/credit/user" : "/v1/credit/user/events";
      const { status, body } = reads.failure;
      return {
        ok: false,
        error: "upstream_error",
        status,
        hint: `GET ${route} failed: HTTP ${status} ${body.slice(0, 200)}${rejected(status)}`,
      };
    }
    const [balance, events] = reads.results;
    const list = Array.isArray(events.data.events) ? events.data.events : [];
    return {
      ok: true,
      // getUserCredit only returns ok with an integer `credits`.
      balanceUsd: formatCreditUsd(balance.data.credits) as string,
      toolUsage: {
        total: typeof events.data.total === "number" ? events.data.total : list.length,
        page: typeof events.data.page === "number" ? events.data.page : page,
        limit: typeof events.data.limit === "number" ? events.data.limit : limit,
        events: list.map(toolCharge),
      },
      settingsUrl,
      hint: `Amounts are USD. Credits are bought in the browser at ${settingsUrl} — this tool cannot buy them.`,
    };
  } catch (e) {
    return { ok: false, error: "upstream_unreachable", hint: safeErrorHint(e) };
  }
}

// ── Asset-tool hooks (called by the proxy branch in server.ts) ─────────────

/** Proxied tools that spend credits: every upstream `*_generate` tool. */
export function isAssetGenerationTool(name: string): boolean {
  return name.endsWith("_generate");
}

/** `p`, or null as soon as `signal` aborts (the work behind `p` goes on). */
function untilAborted<T>(p: Promise<T | null>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return p;
  if (signal.aborted) return Promise.resolve(null);
  let onAbort = (): void => {};
  const aborted = new Promise<null>((resolve) => {
    onAbort = () => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([p, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

/**
 * One top-up in flight per jam and account. The server reads the balance and
 * grants without a lock, so parallel *_generate calls that each POSTed could
 * each be granted up to the cap; they wait on the same request instead.
 */
const topupsInFlight = new Map<string, Promise<string | null>>();

/** Tests: forget top-ups still in flight, so one test's pending request cannot join the next test's. */
export function _resetCreditStateForTests(): void {
  topupsInFlight.clear();
}

async function postTopup(jam: "MSU" | "9C", token: string): Promise<string | null> {
  try {
    const r = await withTimeout(CREDIT_HOOK_TIMEOUTS.topupMs, (signal) => requestJamTopup(jam, token, signal));
    if (!r.ok || r.data.toppedUp !== true) return null;
    const added = formatCreditUsd(r.data.delta);
    const after = formatCreditUsd(r.data.balanceAfter);
    const jamName = jam === "MSU" ? "MapleStory Universe" : "Nine Chronicles";
    return `Topped up ${jamName} jam credits${added ? ` by $${added}` : ""}${after ? ` (balance now $${after})` : ""}.`;
  } catch {
    return null;
  }
}

/**
 * The web container calls the jam top-up around every prompt (agent8
 * apps/container-agent/src/credit/jam-topup.ts). Locally only asset
 * generation spends credits, so this runs right before it. Only a Verse8
 * project is scanned — the scan walks the whole folder, and the server's cwd
 * may be anything. Never throws: a refusal (no phone verification / agreement,
 * balance above $5), a timeout or a network error just returns null. Returns
 * one line for the tool result when credit was actually added, since nobody
 * is looking at a balance screen locally; only the call that sent the request
 * gets it. Returns null at once when `signal` aborts, so a cancelled call can
 * skip the generation; the caller checks the signal.
 */
export async function topupJamCreditBeforeGeneration(
  projectDir: string,
  token: string,
  signal?: AbortSignal,
): Promise<string | null> {
  // Already cancelled (for example during tool discovery): ask nothing.
  if (signal?.aborted) return null;
  try {
    // projectDir comes straight from the proxied call's arguments here, not
    // through a schema, so it gets the same check every local tool applies.
    if (!isSafeAbsPath(projectDir) || !detectVerseProject(projectDir).isVerse) return null;
    const jam = resolveJamProject(projectDir);
    if (!jam) return null;
    const key = `${jam}:${createHash("sha256").update(token).digest("hex")}`;
    let pending = topupsInFlight.get(key);
    const sent = !pending;
    if (!pending) {
      const own: Promise<string | null> = postTopup(jam, token).finally(() => {
        // Only our own entry: after a reset, a newer top-up may hold the key.
        if (topupsInFlight.get(key) === own) topupsInFlight.delete(key);
      });
      pending = own;
      topupsInFlight.set(key, pending);
    }
    const line = await untilAborted(pending, signal);
    return sent ? line : null;
  } catch {
    return null;
  }
}

/**
 * A proxied tool failed for lack of Verse8 credits: HTTP 402, or a
 * credit-specific code or phrase. Narrower than the backend check used for
 * project creation — upstream text such as "insufficient funds for gas" or an
 * echoed "recharge" is about something else.
 */
export function isProxiedCreditShortfall(status: number, failureText: string): boolean {
  if (status === 402) return true;
  return /insufficient[\s_-]*credits?\b|not[\s_-]+enough[\s_-]+credits?\b|out[\s_-]+of[\s_-]+credits?\b|credits?[\s_-]+(?:balance[\s_-]+)?(?:is[\s_-]+|are[\s_-]+)?insufficient/i.test(
    failureText,
  );
}

/**
 * When a proxied call failed for lack of credits, the line to add: current
 * balance (if it can be read in time) and where to buy more. Null when the
 * failure is about something else.
 */
export async function creditShortfallNote(
  status: number,
  failureText: string,
  token: string,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!isProxiedCreditShortfall(status, failureText)) return null;
  const url = creditSettingsUrl();
  let balance: string | null = null;
  try {
    const r = await withTimeout(CREDIT_HOOK_TIMEOUTS.balanceMs, (s) => getUserCredit(token, { signal: s }), signal);
    // Same rule as verse8_credits: no valid `credits`, no balance (never $0.00).
    if (r.ok) balance = formatCreditUsd(r.data.credits);
  } catch {
    balance = null;
  }
  return `Not enough Verse8 credits${balance !== null ? ` (balance $${balance})` : ""}. Add credits in the browser at ${url}, then retry. verse8_credits lists what recent tool calls cost.`;
}
