import { IpAssetError, isRecord } from "../util/ipAssetHttp.js";
import type { A2AMethod } from "./client.js";

export const IP_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const V1_METHODS = ["message/send", "tasks/get", "tasks/cancel"] as const;
const names: Record<typeof V1_METHODS[number], string> = {
  "message/send": "SendMessage",
  "tasks/get": "GetTask",
  "tasks/cancel": "CancelTask",
};

export function v1Method(method: A2AMethod): string {
  if (method === "message/stream" || method === "tasks/resubscribe") {
    throw new IpAssetError("a2a_streaming_unsupported");
  }
  return names[method];
}

function invalid(): never {
  throw new IpAssetError("a2a_invalid_response", true);
}

// Convert the Part union to the existing writer's input. Keep URI and
// malformed file rejection in the writer so callers retain the task ID.
function parts(value: unknown) {
  if (!Array.isArray(value)) return invalid();
  return value.map(part => {
    if (!isRecord(part) || "url" in part || "uri" in part ||
        ["text", "raw", "data"].filter(k => k in part).length !== 1) return null;
    if (typeof part.text === "string") return { kind: "text", text: part.text };
    if ("raw" in part) return { kind: "file", file: { bytes: part.raw, name: part.filename, mimeType: part.mediaType } };
    if ("data" in part) return { kind: "data" };
    return null;
  });
}

function message(value: unknown) {
  if (!isRecord(value) || (value.role !== "ROLE_AGENT" && value.role !== "ROLE_USER") ||
      typeof value.messageId !== "string" || !value.messageId ||
      (value.taskId !== undefined && typeof value.taskId !== "string") ||
      (value.contextId !== undefined && typeof value.contextId !== "string")) return invalid();
  return { kind: "message", role: value.role === "ROLE_AGENT" ? "agent" : "user",
    taskId: value.taskId, contextId: value.contextId, parts: parts(value.parts) };
}

const states = new Map([
  ["TASK_STATE_UNSPECIFIED", "unknown"],
  ["TASK_STATE_SUBMITTED", "submitted"], ["TASK_STATE_WORKING", "working"],
  ["TASK_STATE_INPUT_REQUIRED", "input-required"], ["TASK_STATE_AUTH_REQUIRED", "auth-required"],
  ["TASK_STATE_COMPLETED", "completed"], ["TASK_STATE_CANCELED", "canceled"],
  ["TASK_STATE_FAILED", "failed"], ["TASK_STATE_REJECTED", "rejected"],
]);

/** SendMessage wraps a task or message. GetTask and CancelTask return a bare task. */
export function v1Result(method: A2AMethod, result: Record<string, unknown>, params: Record<string, unknown>): Record<string, unknown> {
  const send = method === "message/send" && isRecord(params.message) ? params.message : undefined;
  const requestedId = send ? send.taskId : params.id;
  if (method === "message/send" && "message" in result) {
    if ("task" in result || !isRecord(result.message) || result.message.role !== "ROLE_AGENT") return invalid();
    const reply = message(result.message);
    if ((requestedId !== undefined && reply.taskId !== requestedId) ||
        (send?.contextId !== undefined && reply.contextId !== send.contextId)) return invalid();
    return reply;
  }
  const task = method === "message/send" ? result.task : result;
  if (!isRecord(task) || typeof task.id !== "string" || !task.id ||
      (requestedId !== undefined && task.id !== requestedId) ||
      (send?.contextId !== undefined && task.contextId !== send.contextId) ||
      typeof task.contextId !== "string" || !task.contextId ||
      !isRecord(task.status) || typeof task.status.state !== "string") return invalid();
  const state = states.get(task.status.state);
  const { history = [], artifacts = [] } = task;
  if (!state || !Array.isArray(history) || !Array.isArray(artifacts)) return invalid();
  const ids = new Set<string>();
  return {
    kind: "task", id: task.id, contextId: task.contextId,
    status: { state, message: task.status.message === undefined ? undefined : message(task.status.message) },
    history: history.map(message),
    artifacts: artifacts.map(a => {
      if (!isRecord(a) || typeof a.artifactId !== "string" || !a.artifactId || ids.has(a.artifactId)) return invalid();
      ids.add(a.artifactId);
      return { artifactId: a.artifactId, parts: parts(a.parts) };
    }),
  };
}
