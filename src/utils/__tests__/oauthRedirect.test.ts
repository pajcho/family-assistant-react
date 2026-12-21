import { describe, expect, it } from "vitest";

import { isAllowedRedirect, isAllowedRedirectUrl, redirectHost } from "@/utils/oauthRedirect";

describe("isAllowedRedirect", () => {
  it("allows the Claude app's callback, exactly", () => {
    expect(isAllowedRedirect("https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(isAllowedRedirect("https://claude.ai/api/mcp/auth_callback/")).toBe(false);
    expect(isAllowedRedirect("https://claude.ai/api/mcp/auth_callback?next=x")).toBe(false);
    expect(isAllowedRedirect("http://claude.ai/api/mcp/auth_callback")).toBe(false);
    expect(isAllowedRedirect("https://claude.ai/api/mcp/other")).toBe(false);
    expect(isAllowedRedirect("https://evil.claude.ai/api/mcp/auth_callback")).toBe(false);
  });

  it("allows ChatGPT's per-connection callback with one non-empty segment", () => {
    expect(isAllowedRedirect("https://chatgpt.com/connector/oauth/abc123")).toBe(true);
    expect(isAllowedRedirect("https://chatgpt.com/connector/oauth/")).toBe(false);
    expect(isAllowedRedirect("https://chatgpt.com/connector/oauth/abc/def")).toBe(false);
    expect(isAllowedRedirect("https://chatgpt.com/connector/other/abc")).toBe(false);
    expect(isAllowedRedirect("https://chatgpt.com.evil.com/connector/oauth/abc")).toBe(false);
    expect(isAllowedRedirect("https://www.chatgpt.com/connector/oauth/abc")).toBe(false);
  });

  it("allows ChatGPT's platform callback, exactly", () => {
    expect(isAllowedRedirect("https://chatgpt.com/connector_platform_oauth_redirect")).toBe(true);
    expect(isAllowedRedirect("https://chatgpt.com/connector_platform_oauth_redirect/x")).toBe(
      false,
    );
  });

  it("allows loopback addresses on any port and path", () => {
    expect(isAllowedRedirect("http://localhost:33418/callback")).toBe(true);
    expect(isAllowedRedirect("http://127.0.0.1:6274/oauth/callback")).toBe(true);
    expect(isAllowedRedirect("http://[::1]:8080/")).toBe(true);
    expect(isAllowedRedirect("https://localhost/cb")).toBe(true);
  });

  it("refuses look-alikes of loopback", () => {
    expect(isAllowedRedirect("http://localhost.evil.com/cb")).toBe(false);
    expect(isAllowedRedirect("http://127.0.0.1.nip.io/cb")).toBe(false);
    expect(isAllowedRedirect("ftp://localhost/cb")).toBe(false);
    expect(isAllowedRedirect("cursor://anysphere.cursor-mcp/oauth/callback")).toBe(false);
  });

  it("refuses a username or password in the address", () => {
    expect(isAllowedRedirect("http://user@localhost:3000/cb")).toBe(false);
    expect(isAllowedRedirect("http://user:pass@127.0.0.1/cb")).toBe(false);
    expect(isAllowedRedirect("https://x@claude.ai/api/mcp/auth_callback")).toBe(false);
  });

  it("refuses everything else, Cursor's cloud callback included", () => {
    expect(isAllowedRedirect("https://www.cursor.com/api/mcp/auth_callback")).toBe(false);
    expect(isAllowedRedirect("https://example.com/callback")).toBe(false);
    expect(isAllowedRedirect("not a url")).toBe(false);
    expect(isAllowedRedirect("")).toBe(false);
  });
});

describe("isAllowedRedirectUrl", () => {
  it("checks a returned redirect without its query", () => {
    expect(isAllowedRedirectUrl("https://claude.ai/api/mcp/auth_callback?code=abc&state=xyz")).toBe(
      true,
    );
    expect(isAllowedRedirectUrl("https://chatgpt.com/connector/oauth/c1?error=access_denied")).toBe(
      true,
    );
    expect(isAllowedRedirectUrl("http://localhost:33418/callback?code=abc")).toBe(true);
  });

  it("refuses a returned redirect to an unknown host", () => {
    expect(isAllowedRedirectUrl("https://evil.example/cb?code=abc")).toBe(false);
    expect(isAllowedRedirectUrl("garbage")).toBe(false);
  });
});

describe("redirectHost", () => {
  it("shows the host, with a port when there is one", () => {
    expect(redirectHost("https://claude.ai/api/mcp/auth_callback")).toBe("claude.ai");
    expect(redirectHost("http://localhost:33418/callback")).toBe("localhost:33418");
  });

  it("shows the raw text when it does not parse", () => {
    expect(redirectHost("not a url")).toBe("not a url");
  });
});
