import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Settings > Povezane aplikacije, mocked at the hook boundary: the real hooks
 * reach `@/lib/supabase`, which throws at import time without the Vite env
 * vars (fine locally, fatal on CI).
 */
type Grant = {
  client: { id: string; name: string; uri: string; logo_uri: string };
  scopes: string[];
  granted_at: string;
};

const h = vi.hoisted(() => ({
  enabled: false,
  isAdmin: true,
  update: vi.fn<(next: boolean) => void>(),
  grants: [] as Grant[],
  removeOne: vi.fn<(clientId: string) => Promise<void>>(async () => {}),
  removeAll: vi.fn<(clientIds: string[]) => Promise<void>>(async () => {}),
}));

vi.mock("@/hooks/useConnectedAppsSwitch", () => ({
  useConnectedAppsSwitch: () => ({
    enabled: h.enabled,
    isAdmin: h.isAdmin,
    update: { mutate: h.update, isPending: false },
  }),
}));

vi.mock("@/hooks/useOAuthGrants", () => ({
  useOAuthGrants: () => ({
    grants: h.grants,
    isLoading: false,
    isError: false,
    removeOne: h.removeOne,
    removeAll: h.removeAll,
    isRemoving: false,
  }),
}));

const { ConnectedAppsSection } = await import("@/components/settings/ConnectedAppsSection");

function grant(id: string, name: string): Grant {
  return {
    client: { id, name, uri: "", logo_uri: "" },
    scopes: [],
    granted_at: "2026-12-15T10:00:00Z",
  };
}

beforeEach(() => {
  h.enabled = false;
  h.isAdmin = true;
  h.update.mockReset();
  h.grants = [];
  h.removeOne.mockClear();
  h.removeAll.mockClear();
});

describe("ConnectedAppsSection - the switch", () => {
  it("lets an admin turn connected apps on", () => {
    render(<ConnectedAppsSection />);
    const toggle = screen.getByRole("switch", { name: /Povezane aplikacije/ });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    expect(h.update).toHaveBeenCalledWith(true);
  });

  it("shows other members the state, read-only", () => {
    h.isAdmin = false;
    h.enabled = true;
    render(<ConnectedAppsSection />);
    const toggle = screen.getByRole("switch", { name: /Povezane aplikacije/ });
    expect(toggle).toHaveAttribute("aria-checked", "true");
    expect(toggle).toBeDisabled();
  });
});

describe("ConnectedAppsSection - the member's connections", () => {
  it("says so when nothing is connected", () => {
    render(<ConnectedAppsSection />);
    expect(screen.getByText(/Nijedna AI aplikacija nije povezana/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ukloni sve" })).not.toBeInTheDocument();
  });

  it("removes one connection after a confirm", async () => {
    h.grants = [grant("c-1", "Claude")];
    render(<ConnectedAppsSection />);
    expect(screen.queryByRole("button", { name: "Ukloni sve" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Ukloni pristup" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Odustani" })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Ukloni pristup" }));
    await waitFor(() => expect(h.removeOne).toHaveBeenCalledWith("c-1"));
  });

  it("offers Ukloni sve from two connections on", async () => {
    h.grants = [grant("c-1", "Claude"), grant("c-2", "ChatGPT")];
    render(<ConnectedAppsSection />);

    fireEvent.click(screen.getByRole("button", { name: "Ukloni sve" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Ukloni sve" }));
    await waitFor(() => expect(h.removeAll).toHaveBeenCalledWith(["c-1", "c-2"]));
    expect(h.removeOne).not.toHaveBeenCalled();
  });
});
