import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { LinkedMoneyViewer } from "@/components/payments/LinkedMoneyViewer";
import type { Payment } from "@/types/database";

// Every query waits for a family, so without one nothing is fetched and the
// viewer sees only the copy of the bill that a test stores.
vi.mock("@/lib/supabase", () => ({ supabase: {} }));
vi.mock("@/hooks/useProfile", () => ({ useProfile: () => ({ familyId: null }) }));

const tapped = {
  id: "bill",
  name: "Struja",
  amount: 4000,
  currency: "RSD",
  original_amount: null,
  due_date: "2026-01-31",
  recurrence_period: "monthly",
  recurrence_interval: 1,
  remaining_occurrences: null,
  is_paid: false,
  is_paused: false,
  created_at: "2026-01-01T10:00:00Z",
  updated_at: "2026-01-10T10:00:00Z",
} as unknown as Payment;

function openTapped(stored?: Payment) {
  const client = new QueryClient();
  const store = (payment: Payment) =>
    client.setQueryData(["payments", null, "by-id", payment.id], payment);
  if (stored) store(stored);
  render(
    <QueryClientProvider client={client}>
      <LinkedMoneyViewer target={{ kind: "payment", payment: tapped }} onClose={() => {}} />
    </QueryClientProvider>,
  );
  return { store };
}

describe("LinkedMoneyViewer", () => {
  it("shows the bill as it is after an edit", () => {
    openTapped({ ...tapped, due_date: "2026-02-15", updated_at: "2026-01-11T10:00:00Z" });
    expect(screen.getByText(/15\.02\.2026/)).toBeInTheDocument();
  });

  it("ignores a stored copy that is older than the tapped bill", () => {
    openTapped({ ...tapped, due_date: "2025-12-31", updated_at: "2026-01-09T10:00:00Z" });
    expect(screen.getByText(/31\.01\.2026/)).toBeInTheDocument();
  });

  // The live copy lands a moment after the tap, and the sheet goes back to its
  // first view whenever it gets another bill object.
  it("stays on the open view when the live copy brings nothing new", async () => {
    const { store } = openTapped();
    fireEvent.click(screen.getByRole("button", { name: /^Otkaži ratu/ }));
    const view = screen.getByRole("heading", { name: "Otkaži ratu" }).closest("[data-state]");
    expect(view).toHaveAttribute("data-state", "open");

    store({ ...tapped });
    await act(() => new Promise((resolve) => setTimeout(resolve)));
    expect(view).toHaveAttribute("data-state", "open");
  });
});
