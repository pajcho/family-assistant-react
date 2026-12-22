import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CALENDAR_SCOPE,
  getFreshAccessToken,
  lacksCalendarScope,
  ReauthRequiredError,
} from "./google.ts";

/**
 * A grant with sign-in but no calendar access refreshes fine forever, so the
 * sync used to count its 403 as a plain error every 15 minutes and the member
 * never saw a prompt. These tests pin that such a grant is treated like a dead
 * refresh token: flagged `needs_reauth`, never used.
 */

// The scope list Google returns when the member unticks calendar access.
const SIGN_IN_ONLY = "https://www.googleapis.com/auth/userinfo.email openid";
const FULL_GRANT = `${SIGN_IN_ONLY} ${CALENDAR_SCOPE}`;

/** The fake stands in for the supabase client, whose type comes from a remote
 *  import Deno resolves and vitest does not - so it is cast in at the call. */
type FakeAdmin = Parameters<typeof getFreshAccessToken>[0];

/** Records every `from(table).update(values).eq("id", id)` the helper issues. */
function fakeAdmin() {
  const updates: { table: string; values: Record<string, unknown>; id: unknown }[] = [];
  const admin = {
    from: (table: string) => ({
      update: (values: Record<string, unknown>) => ({
        eq: async (_column: string, id: unknown) => {
          updates.push({ table, values, id });
          return { error: null };
        },
      }),
    }),
  };
  return { admin: admin as unknown as FakeAdmin, updates };
}

/** Google's token endpoint answering a refresh with this scope list. */
function refreshAnswers(scope: string) {
  vi.stubGlobal("Deno", { env: { get: () => "configured" } });
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ access_token: "new-at", expires_in: 3599, scope }), {
          status: 200,
        }),
    ),
  );
}

// An expired access token, so getFreshAccessToken has to refresh.
const EXPIRED = {
  id: "conn-1",
  access_token: "old-at",
  refresh_token: "rt",
  token_expires_at: "2026-06-15T16:00:00.000Z",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("lacksCalendarScope", () => {
  it("spots a sign-in-only grant", () => {
    expect(lacksCalendarScope(SIGN_IN_ONLY)).toBe(true);
  });

  it("accepts a grant with calendar access", () => {
    expect(lacksCalendarScope(FULL_GRANT)).toBe(false);
  });

  it("does not judge a response that lists no scopes", () => {
    expect(lacksCalendarScope(undefined)).toBe(false);
  });
});

describe("getFreshAccessToken", () => {
  it("flags a refreshed grant without calendar access for a reconnect", async () => {
    refreshAnswers(SIGN_IN_ONLY);
    const { admin, updates } = fakeAdmin();

    await expect(getFreshAccessToken(admin, EXPIRED)).rejects.toBeInstanceOf(ReauthRequiredError);
    expect(updates).toEqual([
      { table: "google_connections", values: { needs_reauth: true }, id: "conn-1" },
    ]);
  });

  it("saves and returns a refreshed token that has calendar access", async () => {
    refreshAnswers(FULL_GRANT);
    const { admin, updates } = fakeAdmin();

    expect(await getFreshAccessToken(admin, EXPIRED)).toBe("new-at");
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      table: "google_connections",
      values: { access_token: "new-at", needs_reauth: false },
      id: "conn-1",
    });
  });
});
