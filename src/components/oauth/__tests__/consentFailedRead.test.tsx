import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A family that could not be read is not a family with the switch off. The
 * screen for that one has a single button, and it denies the AI app's request.
 * The real `useProfile` runs here, so each failure starts where it does in the
 * app: at the read.
 */
const h = vi.hoisted(() => ({
  failing: null as string | null,
  deny: vi.fn<() => Promise<unknown>>(),
}));

vi.mock("@/lib/supabase", () => {
  const rows: Record<string, unknown> = {
    profiles: { id: "user-1", first_name: "Milan", last_name: null, family_id: "fam-1" },
    families: { id: "fam-1", connected_apps_enabled: true },
  };
  const read = (table: string) => async () =>
    h.failing === table
      ? { data: null, error: { message: "TypeError: Failed to fetch" } }
      : { data: rows[table], error: null };
  return {
    supabase: {
      from: (table: string) => ({
        select: () => ({ eq: () => ({ maybeSingle: read(table), single: read(table) }) }),
      }),
      auth: {
        oauth: {
          getAuthorizationDetails: async (id: string) => ({
            data: {
              authorization_id: id,
              redirect_uri: "https://claude.ai/api/mcp/auth_callback",
              client: { id: "client-1", name: "Claude", uri: "", logo_uri: "" },
            },
            error: null,
          }),
          denyAuthorization: h.deny,
        },
      },
    },
  };
});

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({
    session: { user: { email: "milan@example.com", app_metadata: {} } },
    user: { id: "user-1" },
    loading: false,
  }),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: () => null,
  Navigate: () => null,
  useNavigate: () => () => {},
}));

const { ConsentScreen } = await import("@/components/oauth/ConsentScreen");

const NOT_READ = /Ne mogu da učitam podatke tvoje porodice/;

function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ConsentScreen authorizationId="k7xg2mq9p4" />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  h.failing = null;
  h.deny.mockReset();
});

afterEach(() => {
  onlineManager.setOnline(true);
});

describe("ConsentScreen - the family could not be read", () => {
  it.each(["profiles", "families"])(
    "says so and tries again, and denies nothing, when reading %s fails",
    async (table) => {
      h.failing = table;
      open();

      const retry = await screen.findByRole("button", { name: "Pokušaj ponovo" });
      expect(screen.getByText(NOT_READ)).toBeInTheDocument();
      expect(screen.queryByText(/Povezane aplikacije su isključene/)).not.toBeInTheDocument();

      // Still down: the button is busy, then it can be tapped again.
      fireEvent.click(retry);
      expect(retry).toBeDisabled();
      await waitFor(() => expect(retry).toBeEnabled());
      expect(screen.getByText(NOT_READ)).toBeInTheDocument();

      h.failing = null;
      fireEvent.click(retry);
      expect(await screen.findByRole("button", { name: "Dozvoli pristup" })).toBeInTheDocument();
      expect(h.deny).not.toHaveBeenCalled();
    },
  );

  // Offline from the start, the query waits instead of failing.
  it("says so while the phone is offline, and goes on once it is back", async () => {
    onlineManager.setOnline(false);
    open();
    expect(await screen.findByText(NOT_READ)).toBeInTheDocument();

    onlineManager.setOnline(true);
    expect(await screen.findByRole("button", { name: "Dozvoli pristup" })).toBeInTheDocument();
  });
});
