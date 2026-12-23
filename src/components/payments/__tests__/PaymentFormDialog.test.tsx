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

// Saving again after an error must not add a second bill, see `useCreatePayment`.
it("keeps the id of a new bill for as long as the form is open", () => {
  const onSubmit = vi.fn<(payload: PaymentFormPayload) => void>();
  const client = new QueryClient();
  const form = (open: boolean) => (
    <QueryClientProvider client={client}>
      <PaymentFormDialog
        open={open}
        onOpenChange={() => {}}
        payment={null}
        initialName="Struja"
        onSubmit={onSubmit}
      />
    </QueryClientProvider>
  );
  const enterAmount = () =>
    fireEvent.change(screen.getByLabelText("Iznos *"), { target: { value: "4000" } });

  const { rerender } = render(form(true));
  enterAmount();
  tap("Dodaj");
  tap("Dodaj");
  rerender(form(false));
  rerender(form(true));
  enterAmount();
  tap("Dodaj");

  const [first, second, afterReopening] = onSubmit.mock.calls.map(([payload]) => payload.id);
  expect(second).toBe(first);
  expect(afterReopening).not.toBe(first);
});

// They load on their own, after the bill. They also load again when a save
// stopped after writing them, and saving again has to finish the rest.
describe("when the assignees load under an open form", () => {
  it.each([
    ["fills them in", [], [], ["ana"], "Ana", { added: [], removed: [] }],
    ["adds them to a pick", [], ["Vid"], ["ana"], "Ana, Vid", { added: ["vid"], removed: [] }],
    ["drops one removed elsewhere", ["ana", "vid"], [], ["ana"], "Ana", { added: [], removed: [] }],
    // Vid was saved, and then Ana could not be removed.
    [
      "keeps the picks after a save that stopped",
      ["ana"],
      ["Ana", "Vid"],
      ["ana", "vid"],
      "Vid",
      { added: [], removed: ["ana"] },
    ],
  ])("%s and keeps what the user typed", (_label, opened, taps, loaded, shown, assignees) => {
    const { onSubmit, loadAssignees } = openForm(opened);
    if (taps.length > 0) tap(/^Više detalja/);
    for (const name of taps) tap(name);
    loadAssignees(loaded);
    // The row sums up the details: the people, then how many details are filled in.
    expect(screen.getByRole("button", { name: /^Više detalja/, hidden: true })).toHaveTextContent(
      `Više detalja${shown}1`,
    );

    tap("Sačuvaj izmene");
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "Struja i voda", assignees }),
    );
  });
});
