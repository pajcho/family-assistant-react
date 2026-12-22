import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { PaymentDetailDialog } from "@/components/payments/PaymentDetailDialog";
import type { Payment } from "@/types/database";

// Every query of the sheet waits for a family, so without one nothing is
// fetched and it shows the bill it was given.
vi.mock("@/lib/supabase", () => ({ supabase: {} }));
vi.mock("@/hooks/useProfile", () => ({ useProfile: () => ({ familyId: null }) }));

const setPaused = vi.hoisted(() => vi.fn<(input: { id: string; paused: boolean }) => void>());
vi.mock("@/hooks/usePayments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/usePayments")>()),
  useSetPaymentPaused: () => ({ mutateAsync: setPaused, isPending: false }),
}));

const oneTime = {
  id: "bill",
  name: "Struja",
  amount: 4000,
  currency: "RSD",
  original_amount: null,
  due_date: "2026-01-31",
  recurrence_period: "one-time",
  recurrence_interval: 1,
  remaining_occurrences: null,
  is_paid: false,
  is_paused: false,
  created_at: "2026-01-01T10:00:00Z",
  updated_at: "2026-01-01T10:00:00Z",
} as unknown as Payment;
const limited: Payment = { ...oneTime, recurrence_period: "limited", remaining_occurrences: 1 };

function openSheet(payment: Payment) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <PaymentDetailDialog open onOpenChange={() => {}} payment={payment} />
    </QueryClientProvider>,
  );
}

describe("PaymentDetailDialog", () => {
  it.each([
    ["a one-time bill", oneTime, /^Pomeri datum dospeća/, /^Otkaži plaćanje/],
    ["the last instalment of a limited bill", limited, /^Pomeri ratu/, /^Otkaži ratu/],
  ])("offers to move or skip %s only until it is paid", (_label, bill, move, skip) => {
    const open = openSheet(bill);
    expect(screen.getByRole("button", { name: move })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: skip })).toBeInTheDocument();
    open.unmount();

    openSheet({ ...bill, is_paid: true, paid_date: "2026-01-30T10:00:00Z" });
    // The sheet itself is there, just without the two.
    expect(screen.getByRole("button", { name: /^Izmeni plaćanje/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: move })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: skip })).not.toBeInTheDocument();
  });

  it.each([
    [/^Pauziraj ponavljanje/, { is_paused: false }, { id: "bill", paused: true }],
    [/^Nastavi ponavljanje/, { is_paused: true }, { id: "bill", paused: false }],
  ])("asks for what the button says: %s", (button, state, expected) => {
    openSheet({ ...limited, ...state });
    fireEvent.click(screen.getByRole("button", { name: button }));
    expect(setPaused).toHaveBeenLastCalledWith(expected);
  });
});
