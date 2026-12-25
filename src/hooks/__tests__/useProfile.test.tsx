import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Every family-scoped hook waits for `familyId`, so a profile that failed to
 * load must stay a failure. Cached as "no profile", it left every screen on
 * its skeleton, with no message.
 */
const h = vi.hoisted(() => ({
  profile: vi.fn<() => Promise<{ data: unknown; error: { message: string } | null }>>(),
  family: vi.fn<() => Promise<{ data: unknown; error: { message: string } | null }>>(),
}));

vi.mock("@/lib/supabase", () => ({
  supabase: {
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: h.profile, single: h.family }) }),
    }),
  },
}));

vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: { id: "user-1" } }) }));

import { useProfile } from "@/hooks/useProfile";

const row = { id: "user-1", first_name: "Milan", family_id: null };

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const hook = renderHook(() => useProfile(), { wrapper });
  const state = () => client.getQueryState(["profile", "user-1"]);
  return { client, hook, state };
}

beforeEach(() => {
  h.profile.mockReset();
  h.family.mockReset();
});

describe("useProfile", () => {
  it("fails when the profile cannot be read, and recovers on the next read", async () => {
    h.profile.mockResolvedValue({ data: null, error: { message: "TypeError: Failed to fetch" } });
    const { client, hook, state } = setup();
    await waitFor(() => expect(state()?.status).toBe("error"));

    h.profile.mockResolvedValue({ data: row, error: null });
    await client.refetchQueries({ queryKey: ["profile"] });
    await waitFor(() => expect(hook.result.current.profile?.first_name).toBe("Milan"));
  });

  it("is a success without a profile when there is no row", async () => {
    h.profile.mockResolvedValue({ data: null, error: null });
    const { hook, state } = setup();
    await waitFor(() => expect(state()?.status).toBe("success"));
    expect(hook.result.current).toMatchObject({ profile: null, isFamilyKnown: true });
  });

  // Must not fail the query: without the profile there is no `familyId`, and
  // every hook that waits for it would stay off.
  it("keeps the family id when only the family cannot be read", async () => {
    h.profile.mockResolvedValue({ data: { ...row, family_id: "fam-1" }, error: null });
    h.family.mockResolvedValue({ data: null, error: { message: "TypeError: Failed to fetch" } });
    const { hook } = setup();
    await waitFor(() => expect(hook.result.current.familyId).toBe("fam-1"));
    expect(hook.result.current).toMatchObject({ family: null, isFamilyKnown: false });
  });
});
