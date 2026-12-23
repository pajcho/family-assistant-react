import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { PaymentFormPayload } from "@/components/payments/PaymentForm";
import { PaymentFormDialog } from "@/components/payments/PaymentFormDialog";
import type { Payment } from "@/types/database";

// Every query of the form waits for a family, so nothing is fetched.
vi.mock("@/lib/supabase", () => ({ supabase: {} }));
vi.mock("@/hooks/useProfile", () => ({ useProfile: () => ({ familyId: null }) }));
vi.mock("@/hooks/useFamilyMembers", () => {
  const members = [
    { id: "ana", first_name: "Ana" },
    { id: "vid", first_name: "Vid" },
  ];
  return { useFamilyMembers: () => ({ members, byId: new Map(members.map((m) => [m.id, m])) }) };
});

const bill = {
  id: "bill",
  name: "Struja",
  amount: 4000,
  currency: "RSD",
  due_date: "2026-01-31",
  recurrence_period: "monthly",
  recurrence_interval: 1,
} as Payment;

// `hidden`: the form is covered while the sheet with the details is open.
const tap = (name: string | RegExp) =>
  fireEvent.click(screen.getByRole("button", { name, hidden: true }));

function openForm(personIds: string[]) {
  const onSubmit = vi.fn<(payload: PaymentFormPayload) => void>();
  const client = new QueryClient();
  const form = (initialPersonIds: string[]) => (
    <QueryClientProvider client={client}>
      <PaymentFormDialog
        open
        onOpenChange={() => {}}
        payment={bill}
        initialPersonIds={initialPersonIds}
        onSubmit={onSubmit}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(form(personIds));
  fireEvent.change(screen.getByRole("textbox", { name: "Naziv" }), {
    target: { value: "Struja i voda" },
  });
  return { onSubmit, loadAssignees: (ids: string[]) => rerender(form(ids)) };
}

// They load on their own, after the bill. They also load again when a save
// stopped after writing them, and saving again has to finish the rest.
describe("when only the assignees load under an open form", () => {
  it("fills them in and keeps what the user typed", () => {
    const { onSubmit, loadAssignees } = openForm([]);
    loadAssignees(["ana"]);
    tap("Sačuvaj izmene");
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "Struja i voda", personIds: ["ana"] }),
    );
  });

  it("keeps the ones the user picked", () => {
    const { onSubmit, loadAssignees } = openForm(["ana"]);
    tap(/^Više detalja/);
    tap("Ana");
    tap("Vid");
    // Vid was added, and then Ana could not be removed.
    loadAssignees(["ana", "vid"]);
    tap("Sačuvaj izmene");
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "Struja i voda", personIds: ["vid"] }),
    );
  });
});
