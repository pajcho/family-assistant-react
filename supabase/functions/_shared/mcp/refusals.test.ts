import { describe, expect, it } from "vitest";

import {
  BATCH_REFUSAL,
  parseRpc,
  sessionCheckFromStatus,
  sessionRefusal,
  switchRefusal,
} from "./refusals.ts";
import { SESSION_ENDED, SWITCH_OFF, UNAVAILABLE } from "./texts.ts";

const METADATA = "https://example.supabase.co/functions/v1/mcp/oauth-protected-resource";
const toolCall = parseRpc(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call" }));
const toolsList = parseRpc(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/list" }));

describe("parseRpc", () => {
  it("reads the method and id of one message", () => {
    expect(toolCall).toEqual({ kind: "message", method: "tools/call", id: 7 });
    expect(parseRpc('{"jsonrpc":"2.0","id":"a","method":"initialize"}')).toEqual({
      kind: "message",
      method: "initialize",
      id: "a",
    });
  });

  it("tells a batch, a body that is not JSON and no body apart", () => {
    expect(parseRpc('[{"method":"tools/call","id":1}]')).toEqual({ kind: "batch" });
    expect(parseRpc("{not json")).toEqual({ kind: "unparsed" });
    expect(parseRpc('"just a string"')).toEqual({ kind: "unparsed" });
    expect(parseRpc(null)).toEqual({ kind: "none" });
    expect(parseRpc("  ")).toEqual({ kind: "none" });
  });

  it("drops an id that is neither a string nor a number", () => {
    expect(parseRpc('{"method":"notifications/initialized"}')).toEqual({
      kind: "message",
      method: "notifications/initialized",
      id: null,
    });
  });
});

describe("sessionCheckFromStatus", () => {
  it("reads 200 as alive, 401 and 403 as ended, anything else as unavailable", () => {
    expect(sessionCheckFromStatus(200)).toBe("alive");
    expect(sessionCheckFromStatus(401)).toBe("ended");
    expect(sessionCheckFromStatus(403)).toBe("ended");
    expect(sessionCheckFromStatus(404)).toBe("unavailable");
    expect(sessionCheckFromStatus(503)).toBe("unavailable");
    expect(sessionCheckFromStatus(null)).toBe("unavailable");
  });
});

describe("sessionRefusal", () => {
  it("lets every request through while the session is alive", () => {
    expect(sessionRefusal(toolCall, "alive", METADATA, null)).toBeNull();
  });

  it("answers a tool call on an ended session with the result ChatGPT turns into Update access", () => {
    const refusal = sessionRefusal(toolCall, "ended", METADATA, "openai-mcp/1.0.0");
    expect(refusal?.status).toBe(200);
    expect(refusal?.body).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: {
        content: [{ type: "text", text: SESSION_ENDED }],
        _meta: {
          "mcp/www_authenticate": [
            `Bearer resource_metadata="${METADATA}", error="invalid_token", error_description="Your sign-in to the family assistant has ended. Connect again to continue."`,
          ],
        },
        isError: true,
      },
    });
  });

  it("answers any other request on an ended session with 401", () => {
    expect(sessionRefusal(toolsList, "ended", METADATA, null)?.status).toBe(401);
    expect(sessionRefusal({ kind: "none" }, "ended", METADATA, null)?.status).toBe(401);
  });

  it("refuses only tool calls while Auth is unavailable", () => {
    const refusal = sessionRefusal(toolCall, "unavailable", METADATA, null);
    expect(refusal?.status).toBe(200);
    expect(refusal?.body).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: { content: [{ type: "text", text: UNAVAILABLE }], isError: true },
    });
    expect(sessionRefusal(toolsList, "unavailable", METADATA, null)).toBeNull();
  });
});

describe("switchRefusal", () => {
  it("answers a tool call with SWITCH_OFF over HTTP 200, never 401 or 403", () => {
    const refusal = switchRefusal(toolCall, "off");
    expect(refusal?.status).toBe(200);
    expect(refusal?.body).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: { content: [{ type: "text", text: SWITCH_OFF }], isError: true },
    });
  });

  it("lets discovery and tools/list through while the switch is off", () => {
    expect(switchRefusal(toolsList, "off")).toBeNull();
    expect(switchRefusal(parseRpc('{"method":"initialize","id":1}'), "off")).toBeNull();
  });

  it("fails closed when the switch could not be read", () => {
    expect(switchRefusal(toolCall, "unavailable")?.outcome).toBe("unavailable");
    expect(switchRefusal(toolCall, "on")).toBeNull();
  });
});

it("refuses a batch as an invalid request", () => {
  expect(BATCH_REFUSAL.status).toBe(400);
  expect(BATCH_REFUSAL.body).toMatchObject({ error: { code: -32600 } });
});
