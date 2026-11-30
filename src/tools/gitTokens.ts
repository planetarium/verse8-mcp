import * as path from "node:path";
import { z } from "zod";
import { resolveToken, type TokenResolution } from "../context/token.js";
import {
  getProjectAccessToken,
  revokeAllProjectAccessTokens,
  revokeProjectAccessToken,
  type ApiResult,
} from "../api/agent8Backend.js";
import { safeErrorHint } from "../util/redact.js";
import { LOGIN_HINT } from "../util/hints.js";
import {
  apiFail,
  checkPlan,
  GIT_TOKENS_AUTOMATION,
  GIT_TOKENS_RECLONE,
  isApproved,
  isCancelledNow,
  opFail,
  planGate,
  planIdField,
  PROBED,
  rereadWith,
  withRejectedTokenHint,
  type ConfirmHost,
  type OpFail,
  type Plan,
  type PlanProbe,
} from "./creatorOps.js";
import { resolveProjectRef } from "./openProject.js";
import { buildWebEditorLink, deriveProjectPathFromOrigin } from "./preview.js";
import { projectDirField } from "./verseContext.js";

/**
 * `verse8_git_tokens` — the project Git access tokens that verse8_open_project
 * and verse8_new_project_confirm grant (one per call), as the web editor's
 * Git Clone menu shows them: list them, revoke one, or revoke them all.
 * The same agent8-backend routes as that menu:
 *   GET    /api/gitlab/project-access-token?projectPath=…
 *   DELETE /api/gitlab/project-access-token {projectPath, tokenId}  one
 *   DELETE /api/gitlab/project-access-token {projectPath}           ALL
 *
 * The backend allows a few active tokens per project and keeps each for 30
 * days; this tool frees a slot when that limit stops a clone.
 *
 * The list never carries a token value: each entry is rebuilt from the
 * fields named below, whatever else the backend sends.
 *
 * Revoking one token is a preview action (creatorOps plan gate). Revoking
 * all of them cuts every other machine's clone off at once and the backend
 * does it when the request has no tokenId, so it is a separate action that
 * also needs the user's own confirmation (RUN_RULES), and the one-token
 * path can never send a request without an id (agent8Backend).
 */

const ACTIONS = ["list", "revoke", "revoke_all"] as const;

export const gitTokensInputSchema = z
  .object({
    action: z
      .enum(ACTIONS)
      .describe(
        "list: the project's active Git access tokens (id, name, created, expires; never the token value). revoke: revoke ONE token by tokenId (preview unless planId). revoke_all: revoke EVERY token of the project (preview unless planId; then the user confirms in the host's prompt).",
      ),
    project: z
      .string()
      .min(1)
      .max(500)
      .optional()
      .describe(
        "The project: a path like `owner/game-slug`, the web editor URL, or a gitlab.verse8.io URL. Omitted = the gitlab.verse8.io origin of projectDir.",
      ),
    projectDir: projectDirField,
    tokenId: z.number().int().min(1).optional().describe("revoke only: the token's id (from list). Refused with list and revoke_all."),
    planId: planIdField,
  })
  .strict();

export type GitTokensInput = z.infer<typeof gitTokensInputSchema>;
export type GitTokensResult = { ok: true; action: GitTokensInput["action"]; [k: string]: unknown } | OpFail;

/**
 * One active token as this tool shows it. No other field of the backend's
 * entry is passed on. `name` is null when the backend sent none — never a
 * made-up one, which would read as the token's real name.
 */
export interface GitTokenInfo {
  tokenId: number;
  name: string | null;
  createdAt: string | null;
  expiresAt: string | null;
  daysLeft: number | null;
}
/** An active token the backend listed without a usable id: it cannot be revoked alone, but revoke_all revokes it. */
export type UnidentifiedToken = Omit<GitTokenInfo, "tokenId">;

/**
 * Every active token the backend listed — the set its revoke-all acts on
 * (agent8 revokeAllProjectAccessTokens filters with the same test as the
 * list). Whatever this tool shows or counts is taken from both arrays, so
 * what the user sees is what a revoke-all revokes.
 */
export interface TokenSet {
  tokens: GitTokenInfo[];
  unidentified: UnidentifiedToken[];
}
export const activeCount = (s: TokenSet): number => s.tokens.length + s.unidentified.length;

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const text = (v: unknown, max: number): string | null => (typeof v === "string" && v.length > 0 ? v.slice(0, max) : null);

/**
 * The token list of a GET answer (`{success, data: {tokens}}`, or `tokens`
 * at the top), each entry rebuilt from id / name / created_at / expires_at /
 * daysLeft only. Null when the answer holds no list. An entry without a
 * usable id goes to `unidentified`, not away: it is still active, and
 * revoke_all revokes it.
 */
export function presentTokens(body: unknown): TokenSet | null {
  const top = rec(body);
  const list = Array.isArray(top.tokens) ? top.tokens : Array.isArray(rec(top.data).tokens) ? (rec(top.data).tokens as unknown[]) : null;
  if (list === null) return null;
  const out: TokenSet = { tokens: [], unidentified: [] };
  for (const raw of list) {
    const e = rec(raw);
    const shown: UnidentifiedToken = {
      name: text(e.name, 100),
      createdAt: text(e.created_at ?? e.createdAt, 40),
      expiresAt: text(e.expires_at ?? e.expiresAt, 40),
      daysLeft: typeof e.daysLeft === "number" && Number.isFinite(e.daysLeft) ? e.daysLeft : null,
    };
    const id = e.id;
    if (typeof id === "number" && Number.isSafeInteger(id) && id >= 1) out.tokens.push({ tokenId: id, ...shown });
    else out.unidentified.push(shown);
  }
  return out;
}

/** The plan state of a token set: what the user is shown, without daysLeft (it changes at midnight). */
export function tokenSetState(s: TokenSet): { tokens: unknown[]; unidentified: unknown[] } {
  return {
    tokens: s.tokens.map(({ tokenId, name, createdAt, expiresAt }) => ({ tokenId, name, createdAt, expiresAt })),
    unidentified: s.unidentified.map(({ name, createdAt, expiresAt }) => ({ name, createdAt, expiresAt })),
  };
}

/** A failed backend answer as an error envelope; a network failure (status 0) is upstream_unreachable. */
function backendFail(what: string, r: Extract<ApiResult<unknown>, { ok: false }>): OpFail {
  if (r.status === 0) return opFail("upstream_unreachable", `${what}: ${r.body}`);
  return apiFail(what, r);
}

const LIST_ROUTE = "GET /api/gitlab/project-access-token";

async function readTokens(projectPath: string, token: string): Promise<({ ok: true } & TokenSet) | OpFail> {
  const r = await getProjectAccessToken(projectPath, token);
  if (!r.ok) return backendFail(LIST_ROUTE, r);
  const p = presentTokens(r.data);
  if (p === null) {
    return opFail("upstream_error", `${LIST_ROUTE}: the answer carries no token list (top-level keys: ${Object.keys(rec(r.data)).sort().join(", ") || "none"}).`);
  }
  return { ok: true, ...p };
}

/**
 * What a revoked token breaks — said with every revoke preview, one token or
 * all, and with the list. A token chosen from the list may be one made by
 * hand for CI, so automation is named for one token too, not only for all.
 */
const CUTS_OFF = `Every folder cloned with a revoked token — on this machine or another — can no longer push or pull, any CI job or automation that uses it stops working, and a revoked token cannot be restored; ${GIT_TOKENS_RECLONE}.`;

/** Which tokens a DELETE was for, as its failure names them. */
type DeleteScope = { tokenId: number } | "all";

/**
 * A DELETE that did not come back as a clear success may still have revoked:
 * the backend's revoke-all revokes token by token in parallel and answers 500
 * when one of them fails, a dropped connection — or a body that breaks off
 * after the status line — loses the answer to a revoke that went through, and
 * a 2xx body this tool cannot read says nothing either way. Those cases say
 * so, about the token that was chosen or about all of them; a 4xx (refused
 * before acting) does not.
 */
function deleteFail(scope: DeleteScope, r: Extract<ApiResult<unknown>, { ok: false }>): OpFail {
  const what = `DELETE /api/gitlab/project-access-token (${scope === "all" ? "all tokens" : `token ${scope.tokenId}`})`;
  const f = backendFail(what, r);
  const unclear = r.status === 0 || r.status >= 500 || (r.status >= 200 && r.status < 300);
  if (!unclear) return f;
  const which = scope === "all" ? "Some or all of the tokens may already be revoked" : `Token ${scope.tokenId} may already be revoked`;
  return {
    ...f,
    mayHaveRevoked: true,
    hint: `${f.hint} ${which}: call action list before anything else, and do not repeat the revoke blindly.`,
  };
}

/**
 * Sends a DELETE and turns anything it still throws into a failed answer
 * with status 0, so it reaches deleteFail: once the request may have left,
 * no failure may come back without saying the tokens may be gone. A body
 * that breaks off is not one of these any more: agent8Backend answers it
 * with the response's own status, so a 4xx stays a 4xx (a 401 keeps its
 * log-in hint) and only a 2xx or 5xx says the tokens may be gone.
 */
async function sendDelete(send: () => Promise<ApiResult<Record<string, unknown>>>): Promise<ApiResult<Record<string, unknown>>> {
  try {
    return await send();
  } catch (e) {
    return { ok: false, status: 0, body: safeErrorHint(e) };
  }
}

/** Stops a revoke the host gave up on (its tool timeout) before the DELETE, which cannot be undone. */
function cancelledBeforeDelete(host: ConfirmHost | undefined): OpFail | null {
  if (!isCancelledNow(host)) return null;
  return opFail("confirm_unavailable", "Nothing was revoked: the host cancelled this tool call before the revoke request was sent. Call again (with a fresh preview) if it is still wanted.");
}

/** The project path from `project`, or from projectDir's gitlab.verse8.io origin. */
function resolveProject(input: GitTokensInput, projectDir: string): { ok: true; projectPath: string } | OpFail {
  if (input.project !== undefined) {
    const r = resolveProjectRef(input.project);
    return r.ok ? { ok: true, projectPath: r.projectPath } : opFail(r.error, r.hint);
  }
  const p = deriveProjectPathFromOrigin(projectDir);
  if (p) return { ok: true, projectPath: p };
  return opFail(
    "invalid_input",
    `Pass \`project\` (a path like \`owner/game-slug\`, the web editor URL, or the gitlab.verse8.io URL): ${projectDir} has no gitlab.verse8.io origin to read it from.`,
  );
}

export async function runGitTokens(input: GitTokensInput, serverCwd: string = process.cwd(), host?: ConfirmHost): Promise<GitTokensResult> {
  const projectDir = path.resolve(input.projectDir ?? serverCwd);
  // One token lookup for the whole call; its source goes into any 401 hint.
  const auth = resolveToken(projectDir);
  return withRejectedTokenHint(await runWith(input, projectDir, auth, host), auth);
}

/**
 * An input the action does not use is refused, not ignored: an agent that
 * passes tokenId to revoke_all meant one token and must not be shown a
 * "revoke every token" preview, and a planId given to list means it thought
 * something would run. Checked before the login and before any request.
 */
export function inputMismatch(input: GitTokensInput): OpFail | null {
  switch (input.action) {
    case "list": {
      const extra = (["tokenId", "planId"] as const).filter((k) => input[k] !== undefined);
      if (extra.length === 0) return null;
      return opFail("invalid_input", `list takes no ${extra.join(" or ")}: it only reads. To revoke one token use action revoke with its tokenId; to revoke every token, action revoke_all.`);
    }
    case "revoke":
      if (input.tokenId !== undefined) return null;
      return opFail("invalid_input", "revoke needs tokenId (from action list). Revoking every token is the separate action revoke_all.");
    case "revoke_all":
      if (input.tokenId === undefined) return null;
      return opFail("invalid_input", `revoke_all revokes EVERY token of the project and takes no tokenId. To revoke only token ${input.tokenId}, use action revoke with that tokenId.`);
  }
}

async function runWith(input: GitTokensInput, projectDir: string, auth: TokenResolution, host: ConfirmHost | undefined): Promise<GitTokensResult> {
  const mismatch = inputMismatch(input);
  if (mismatch) return mismatch;
  const token = auth.token;
  if (!token) return opFail("not_logged_in", LOGIN_HINT);
  const proj = resolveProject(input, projectDir);
  if (!proj.ok) return proj;
  const { projectPath } = proj;
  try {
    switch (input.action) {
      case "list": {
        const listed = await readTokens(projectPath, token);
        if (!listed.ok) return listed;
        return {
          ok: true,
          action: "list",
          projectPath,
          activeCount: activeCount(listed),
          tokens: listed.tokens,
          ...(listed.unidentified.length > 0
            ? {
                unidentified: listed.unidentified,
                warnings: [
                  // No pointer to the web editor: its per-token Revoke sends the
                  // missing id as nothing, which the backend reads as "revoke all".
                  `${listed.unidentified.length} active token(s) came from the server without an id (\`unidentified\`): they count against the limit and only revoke_all revokes them; no tool can revoke one of them alone.`,
                ],
              }
            : {}),
          webEditor: buildWebEditorLink(projectPath),
          note:
            "Active tokens only, newest first; each lasts 30 days and the backend caps how many a project may hold at once (verse8_open_project / verse8_new_project_confirm take one per call). To free a slot, let the user pick a token they no longer use and call action revoke with its tokenId. " +
            CUTS_OFF,
        };
      }
      case "revoke":
        return await runRevoke(input, projectPath, token, host);
      case "revoke_all":
        return await runRevokeAll(input, projectPath, token, host);
    }
  } catch (e) {
    return opFail("upstream_unreachable", safeErrorHint(e));
  }
}

async function runRevoke(input: GitTokensInput, projectPath: string, token: string, host: ConfirmHost | undefined): Promise<GitTokensResult> {
  if (input.tokenId === undefined) {
    return opFail("invalid_input", "revoke needs tokenId (from action list). Revoking every token is the separate action revoke_all.");
  }
  const listed = await readTokens(projectPath, token);
  if (!listed.ok) return listed;
  const t = listed.tokens.find((x) => x.tokenId === input.tokenId);
  if (!t) {
    return opFail("not_found", `Token ${input.tokenId} is not an active token of ${projectPath} (already revoked, expired, or another project's). Call action list.`, { status: 404 });
  }
  const plan: Plan = {
    op: "verse8_git_tokens.revoke",
    target: { projectPath, tokenId: t.tokenId },
    body: { projectPath, tokenId: t.tokenId },
    // daysLeft is left out: it changes at midnight, which is no reason to refuse.
    state: { name: t.name, createdAt: t.createdAt, expiresAt: t.expiresAt },
  };
  const gate = await planGate(plan, input.planId, {
    action: "revoke" as const,
    projectPath,
    revokes: t,
    activeAfter: activeCount(listed) - 1,
    warnings: [CUTS_OFF],
  });
  if (!isApproved(gate)) return gate;
  const cancelled = cancelledBeforeDelete(host);
  if (cancelled) return cancelled;
  const r = await sendDelete(() => revokeProjectAccessToken(projectPath, t.tokenId, token));
  if (!r.ok) return deleteFail({ tokenId: t.tokenId }, r);
  return { ok: true, action: "revoke", dryRun: false, projectPath, revoked: t };
}

async function runRevokeAll(input: GitTokensInput, projectPath: string, token: string, host: ConfirmHost | undefined, probe?: PlanProbe): Promise<GitTokensResult> {
  const listed = await readTokens(projectPath, token);
  if (!listed.ok) return listed;
  const plan: Plan = {
    op: "verse8_git_tokens.revoke_all",
    target: { projectPath },
    body: { projectPath },
    // Every active token the backend listed — with an id or without, the
    // set its revoke-all acts on — as the prompt names them; one granted or
    // revoked meanwhile changes the plan.
    state: tokenSetState(listed),
  };
  if (probe) {
    probe.plan = plan;
    return PROBED;
  }
  if (activeCount(listed) === 0) {
    // A preview never hands out a planId for an empty list, so a given one is stale.
    const stale = input.planId === undefined ? null : checkPlan(plan, input.planId);
    if (stale && !isApproved(stale)) return stale;
    return { ok: true, action: "revoke_all", dryRun: input.planId === undefined, projectPath, revoked: [], unchanged: true };
  }
  const again = rereadWith((pr) => runRevokeAll(input, projectPath, token, undefined, pr));
  const gate = await planGate(
    plan,
    input.planId,
    {
      action: "revoke_all" as const,
      projectPath,
      activeCount: activeCount(listed),
      revokes: listed.tokens,
      ...(listed.unidentified.length > 0 ? { alsoRevokesUnidentified: listed.unidentified } : {}),
      warnings: [CUTS_OFF, `Also: ${GIT_TOKENS_AUTOMATION}.`],
    },
    host,
    again,
  );
  if (!isApproved(gate)) return gate;
  const cancelled = cancelledBeforeDelete(host);
  if (cancelled) return cancelled;
  const r = await sendDelete(() => revokeAllProjectAccessTokens(projectPath, token));
  if (!r.ok) return deleteFail("all", r);
  return {
    ok: true,
    action: "revoke_all",
    dryRun: false,
    projectPath,
    revokedCount: activeCount(listed),
    revoked: listed.tokens,
    ...(listed.unidentified.length > 0 ? { revokedUnidentified: listed.unidentified } : {}),
    note: "revokedCount and revoked are the tokens read just before the revoke; the backend revokes every active token at that moment, so one granted in between was revoked too. Call action list to see what is left.",
  };
}
