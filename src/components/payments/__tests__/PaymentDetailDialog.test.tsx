import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { PaymentDetailDialog } from "@/components/payments/PaymentDetailDialog";
import type { Payment, PaymentHistory, PaymentOverride } from "@/types/database";

// Nothing is fetched here: without a family the sheet shows the bill it was given,
// and `openSheet` stores its moved instalments and its history.
vi.mock("@/lib/supabase", () => ({ supabase: {} }));
vi.mock("@/hooks/useProfile", () => ({ useProfile: () => ({ familyId: null }) }));

const mocks = vi.hoisted(() => ({
  setPaused: vi.fn<(input: { id: string; paused: boolean }) => void>(),
  pay: vi.fn<(input: { id: string; dueDate: string }) => void>(),
  undo: vi.fn<(entry: { id: string }) => void>(),
}));
vi.mock("@/hooks/usePayments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/usePayments")>()),
  useSetPaymentPaused: () => ({ mutateAsync: mocks.setPaused, isPending: false }),
  useMarkPaymentPaid: () => ({ mutateAsync: mocks.pay, isPending: false }),
  useUndoLastPayment: () => ({ mutateAsync: mocks.undo, isPending: false }),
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

function openSheet(
  payment: Payment,
  stored: { overrides?: Partial<PaymentOverride>[]; history?: Partial<PaymentHistory>[] } = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  client.setQueryData(["payment_overrides", null], stored.overrides ?? []);
  client.setQueryData(["payment_history", payment.id], stored.history ?? []);
  client.setQueryData(["family-members", null], [{ id: "nikola", first_name: "Nikola" }]);
  return render(
    <QueryClientProvider client={client}>
      <PaymentDetailDialog open onOpenChange={() => {}} payment={payment} />
    </QueryClientProvider>,
  );
}

const tap = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));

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
    tap(button);
    expect(mocks.setPaused).toHaveBeenLastCalledWith(expected);
  });

  // The bill itself is still due on the original date, and paying it from any
  // other one is refused.
  it("pays a moved instalment by its original date", () => {
    openSheet(limited, {
      overrides: [
        {
          payment_id: "bill",
          occurrence_date: "2026-01-31",
          action: "reschedule",
          override_date: "2026-02-10",
        },
      ],
    });
    expect(screen.getByText(/10\.02\.2026/)).toBeInTheDocument();
    tap(/^Označi kao plaćeno/);
    expect(mocks.pay).toHaveBeenCalledExactlyOnceWith({ id: "bill", dueDate: "2026-01-31" });
  });

  it.each([
    [{ action: "cancel", override_date: null }, /^Otkazano: Nikola · preko povezane aplikacije · /],
    [
      { action: "reschedule", override_date: "2026-02-10", via_client_id: null },
      /^Pomereno: Nikola · pre/,
    ],
  ] as const)("says who moved or cancelled the bill: %o", (change, caption) => {
    openSheet(oneTime, {
      overrides: [
        {
          payment_id: "bill",
          occurrence_date: "2026-01-31",
          updated_by_id: "nikola",
          via_client_id: "some-ai-app",
          updated_at: "2026-01-20T10:00:00Z",
          ...change,
        },
      ],
    });
    expect(screen.getByText(caption)).toBeInTheDocument();
  });

  it("undoes the payment picked in the history", () => {
    const december = { id: "december", payment_id: "bill", due_date: "2025-12-31", amount: 4000 };
    openSheet(limited, { history: [december] });
    tap(/^Istorija plaćanja/);
    tap("Poništi");
    tap("Poništi");
    expect(mocks.undo).toHaveBeenCalledExactlyOnceWith(december);
  });
});
