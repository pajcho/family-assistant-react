import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PaymentOccurrenceDialog } from "@/components/payments/PaymentOccurrenceDialog";
import type { HistoryRowItem } from "@/components/payments/paymentRowTypes";
import type { Payment } from "@/types/database";

const mocks = vi.hoisted(() => ({
  history: [] as HistoryRowItem[],
  undo: vi.fn<(entry: HistoryRowItem) => void>(),
}));

vi.mock("@/lib/supabase", () => ({ supabase: {} }));
vi.mock("@/hooks/usePayments", () => ({
  usePaymentHistoryByPaymentId: () => ({ data: mocks.history }),
  useUndoLastPayment: () => ({ mutateAsync: mocks.undo }),
}));

const bill = { id: "bill", name: "Struja" } as Payment;
const december: HistoryRowItem = {
  type: "history",
  id: "december",
  payment_id: "bill",
  name: "Struja",
  amount: 4000,
  currency: "RSD",
  original_amount: null,
  due_date: "2025-12-31",
  paid_date: "2025-12-31T10:00:00Z",
  status: "paid",
  note: null,
  isLast: false,
};
const january: HistoryRowItem = {
  ...december,
  id: "january",
  due_date: "2026-01-31",
  isLast: true,
};

function openSheet(item: HistoryRowItem) {
  render(
    <PaymentOccurrenceDialog
      open
      onOpenChange={() => {}}
      item={item}
      payment={bill}
      onEdit={() => {}}
    />,
  );
}

const tap = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));

describe("PaymentOccurrenceDialog", () => {
  beforeEach(() => {
    mocks.history = [january, december];
    mocks.undo.mockClear();
  });

  // Without the entry, undo would remove whichever payment is the last one by
  // the time the user confirms.
  it("undoes the payment it shows", () => {
    openSheet(january);
    tap(/^Poništi plaćanje/);
    tap("Poništi");
    expect(mocks.undo).toHaveBeenCalledExactlyOnceWith(january);
  });

  it("undoes the latest payment when asked from the history of an older one", () => {
    openSheet(december);
    tap(/^Istorija plaćanja/);
    tap("Poništi");
    tap("Poništi");
    expect(mocks.undo).toHaveBeenCalledExactlyOnceWith(january);
  });
});
