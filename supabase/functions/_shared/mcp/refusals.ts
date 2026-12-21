// supabase/functions/_shared/mcp/refusals.ts
//
// What `mcp` answers when a check before the tools fails (plan 019, 6.5). The
// I/O shell (functions/mcp/index.ts) runs the checks and turns the answer
// described here into a Response; everything that decides the answer is pure
// and tested here:
//
//   check failed                      tools/call                        any other request
//   session ended (userinfo 401/403)  HTTP 200, isError SESSION_ENDED   HTTP 401
//                                     + _meta["mcp/www_authenticate"]
//   auth unavailable                  HTTP 200, isError UNAVAILABLE     passes
//   switch off                        HTTP 200, isError SWITCH_OFF      passes
//   switch read failed                HTTP 200, isError UNAVAILABLE     passes
//
// The token gate's 401 and the "OAuth tokens only" 403 come earlier and apply
// to every request alike, so they are not decided here.
//
// Never a 401 or 403 for the switch: a 401 sends the AI app toward a sign-in
// that cannot help, and in ChatGPT a 403 or a JSON-RPC error reads like an
// outage.

import { SESSION_ENDED, SESSION_ENDED_DESCRIPTION, SWITCH_OFF, UNAVAILABLE } from "./texts.ts";

/** What the body of a POST says, as far as the checks care. */
export type RpcBody =
  /** No body to read: a GET or DELETE, or an empty POST. */
  | { kind: "none" }
  /** Not JSON. The MCP handler answers it with -32700. */
  | { kind: "unparsed" }
  /** A JSON-RPC batch. MCP dropped batching in 2025-06-18, so `mcp` refuses it. */
  | { kind: "batch" }
  | { kind: "message"; method: string | null; id: string | number | null };

/** Reads the JSON-RPC method and id out of a request body. */
export function parseRpc(bodyText: string | null): RpcBody {
  if (bodyText === null || bodyText.trim() === "") return { kind: "none" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { kind: "unparsed" };
  }
  if (Array.isArray(parsed)) return { kind: "batch" };
  if (parsed === null || typeof parsed !== "object") return { kind: "unparsed" };
  const { method, id } = parsed as { method?: unknown; id?: unknown };
  return {
    kind: "message",
    method: typeof method === "string" ? method : null,
    id: typeof id === "string" || typeof id === "number" ? id : null,
  };
}

export function isToolCall(rpc: RpcBody): boolean {
  return rpc.kind === "message" && rpc.method === "tools/call";
}

/**
 * Does a tool call whose session ended get the session-ended tool result
 * (HTTP 200) rather than the 401 every other request gets? Yes for every
 * client today.
 *
 * The fallback the rehearsal may settle (plan 019, 11.4): if a Claude app or
 * Claude Code handles that tool result badly, only ChatGPT keeps it, and this
 * becomes
 *   return userAgent?.startsWith("openai-mcp/") ?? false;
 */
export function sessionEndedAsResult(_userAgent: string | null): boolean {
  return true;
}

/** An answer the shell sends instead of running the MCP handler. */
export interface Refusal {
  status: number;
  body: unknown;
  /** Logged; never shown. */
  outcome: string;
}

/** The outcome of `GET /auth/v1/oauth/userinfo` with the caller's token. */
export type SessionCheck = "alive" | "ended" | "unavailable";

/** 200 is alive; 401 or 403 means the session behind the token is gone; anything else is unavailable. */
export function sessionCheckFromStatus(status: number | null): SessionCheck {
  if (status === 200) return "alive";
  if (status === 401 || status === 403) return "ended";
  return "unavailable";
}

/** The family's `connected_apps_enabled`, or `unavailable` when the read failed or found no family. */
export type SwitchCheck = "on" | "off" | "unavailable";

/**
 * The answer to a request whose session check came back `session`, or null
 * when the request goes on. `resourceMetadataUrl` is the function's
 * `/oauth-protected-resource` URL, for the challenge ChatGPT needs to show
 * "Update access".
 */
export function sessionRefusal(
  rpc: RpcBody,
  session: SessionCheck,
  resourceMetadataUrl: string,
  userAgent: string | null,
): Refusal | null {
  if (session === "alive") return null;
  const toolCall = isToolCall(rpc);
  if (session === "ended") {
    if (toolCall && sessionEndedAsResult(userAgent)) {
      return {
        status: 200,
        body: sessionEndedResult(rpcId(rpc), resourceMetadataUrl),
        outcome: "session_ended",
      };
    }
    // withOAuthProtectedResource adds the WWW-Authenticate challenge to every 401.
    return {
      status: 401,
      body: { error: "invalid_token", error_description: SESSION_ENDED_DESCRIPTION },
      outcome: "session_ended",
    };
  }
  // Auth did not answer: a tool call is refused, since the session may be
  // gone; discovery and tools/list go on.
  if (toolCall) {
    return { status: 200, body: toolError(rpcId(rpc), UNAVAILABLE), outcome: "unavailable" };
  }
  return null;
}

/** The answer to a tool call while the family switch is `state`, or null when it goes on. */
export function switchRefusal(rpc: RpcBody, state: SwitchCheck): Refusal | null {
  if (state === "on" || !isToolCall(rpc)) return null;
  if (state === "off") {
    return { status: 200, body: toolError(rpcId(rpc), SWITCH_OFF), outcome: "switch_off" };
  }
  return { status: 200, body: toolError(rpcId(rpc), UNAVAILABLE), outcome: "unavailable" };
}

/** The answer to a JSON-RPC batch: refused before any check runs. */
export const BATCH_REFUSAL: Refusal = {
  status: 400,
  body: {
    jsonrpc: "2.0",
    id: null,
    error: { code: -32600, message: "Invalid Request: batch requests are not supported." },
  },
  outcome: "batch",
};

/**
 * The tool result OpenAI documents as ChatGPT's sign-in trigger: `isError`
 * plus a WWW-Authenticate challenge under `_meta["mcp/www_authenticate"]`,
 * with both `error` and `error_description`, for a tool that declares
 * `securitySchemes`.
 */
export function sessionEndedResult(id: string | number | null, resourceMetadataUrl: string) {
  const challenge =
    `Bearer resource_metadata="${resourceMetadataUrl}", error="invalid_token", ` +
    `error_description="${SESSION_ENDED_DESCRIPTION}"`;
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content: [{ type: "text", text: SESSION_ENDED }],
      _meta: { "mcp/www_authenticate": [challenge] },
      isError: true,
    },
  };
}

/** A JSON-RPC response carrying an `isError` tool result with one text. */
export function toolError(id: string | number | null, text: string) {
  return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: true } };
}

function rpcId(rpc: RpcBody): string | number | null {
  return rpc.kind === "message" ? rpc.id : null;
}
