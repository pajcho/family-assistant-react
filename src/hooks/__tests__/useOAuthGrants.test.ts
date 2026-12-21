import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The member's own AI app connections. `@/lib/supabase` is mocked with a
 * standalone factory: the real module throws at import time without the Vite
 * env vars (fine locally, fatal on CI).
 */
const h = vi.hoisted(() => ({
  listGrants: vi.fn<() => Promise<{ data: unknown; error: unknown }>>(),
}));

vi.mock("@/lib/supabase", () => ({
  supabase: { auth: { oauth: { listGrants: h.listGrants } } },
}));

const { fetchOAuthGrants } = await import("@/hooks/useOAuthGrants");

function grant(name: string, grantedAt: string) {
  return {
    client: { id: `id-${name}`, name, uri: "", logo_uri: "" },
    scopes: [],
    granted_at: grantedAt,
  };
}

beforeEach(() => {
  h.listGrants.mockReset();
});

describe("fetchOAuthGrants", () => {
  it("lists the newest connection first", async () => {
    h.listGrants.mockResolvedValue({
      data: [
        grant("Claude", "2026-12-01T10:00:00Z"),
        grant("ChatGPT", "2026-12-15T10:00:00Z"),
        grant("Claude Code", "2026-12-10T10:00:00Z"),
      ],
      error: null,
    });
    const grants = await fetchOAuthGrants();
    expect(grants.map((g) => g.client.name)).toEqual(["ChatGPT", "Claude Code", "Claude"]);
  });

  it("reads an OAuth server that is off as nothing connected, not an error", async () => {
    h.listGrants.mockResolvedValue({
      data: null,
      error: { status: 404, code: "feature_disabled", message: "OAuth server is disabled" },
    });
    await expect(fetchOAuthGrants()).resolves.toEqual([]);
  });

  it("throws on any other failure", async () => {
    h.listGrants.mockResolvedValue({
      data: null,
      error: { status: 500, code: "unexpected_failure", message: "boom" },
    });
    await expect(fetchOAuthGrants()).rejects.toThrow("boom");
  });
});
