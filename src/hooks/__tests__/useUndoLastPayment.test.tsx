import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * "Poništi plaćanje" is the only way back from a bill marked as paid by
 * mistake, so paying (or skipping) and then undoing has to leave the bill
 * exactly as it was. Bills with no next date - a one-time bill, or the last
 * instalment of a limited one - used to stay marked as paid while their history
 * entry and expense were already gone.
 *
 * The real hooks run here, against rows held in memory.
 */

type Row = Record<string, unknown>;

const db = vi.hoisted(() => ({ tables: {} as Record<string, Row[]> }));

vi.mock("@/lib/supabase", () => ({
  supabase: {
    // Only what the payment hooks use. Rows are appended in order, so the last
    // match is also the newest one.
    from: (table: string) => {
      const rows = () => db.tables[table] ?? [];
      const filters: Array<[column: string, value: unknown]> = [];
      const matches = (row: Row) => filters.every(([column, value]) => row[column] === value);

      const newest = async () => ({ data: rows().filter(matches).at(-1) ?? null, error: null });
      const read = {
        eq: (column: string, value: unknown): unknown => {
          filters.push([column, value]);
          return read;
        },
        order: (): unknown => read,
        limit: (): unknown => read,
        single: newest,
        maybeSingle: newest,
      };

      // Runs in the next microtask, once every `.eq()` of the chain is in.
      const write = (next: () => Row[]) => {
        const done = Promise.resolve().then(() => {
          db.tables[table] = next();
          return { error: null };
        });
        const query: unknown = Object.assign(done, {
          eq: (column: string, value: unknown) => {
            filters.push([column, value]);
            return query;
          },
          select: () => ({ single: () => done.then(newest) }),
        });
        return query;
      };

      return {
        select: () => read,
        insert: (row: Row) => write(() => [...rows(), { id: `row-${rows().length}`, ...row }]),
        // Enough for these tests: no occurrence gets a second override.
        upsert: (row: Row) => write(() => [...rows(), row]),
        update: (patch: Row) =>
          write(() => rows().map((row) => (matches(row) ? { ...row, ...patch } : row))),
        delete: () => write(() => rows().filter((row) => !matches(row))),
      };
    },
  },
}));

vi.mock("@/hooks/useProfile", () => ({
  useProfile: () => ({ familyId: "fam-1" }),
}));

import type { Payment, PaymentHistory } from "@/types/database";
import { useUpsertPaymentOverride } from "@/hooks/usePaymentOverrides";
import {
  useCancelPaymentOccurrence,
  useMarkPaymentPaid,
  useSetPaymentPaused,
  useUndoLastPayment,
  useUpdatePayment,
  type UpdatePaymentInput,
} from "@/hooks/usePayments";

// Every bill below is due on this day, and the sheet was opened on it.
const DUE_DATE = "2026-01-31";
const ONE_TIME: Row = {
  id: "bill",
  family_id: "fam-1",
  name: "Struja",
  amount: 4000,
  due_date: DUE_DATE,
  due_anchor_day: 31,
  is_paid: false,
  is_paused: false,
  paid_date: null,
  is_recurring: false,
  recurrence_period: null,
  recurrence_interval: 1,
  remaining_occurrences: null,
};
const MONTHLY: Row = { ...ONE_TIME, is_recurring: true, recurrence_period: "monthly" };
const WEEKLY: Row = { ...ONE_TIME, is_recurring: true, recurrence_period: "weekly" };
const limited = (remaining: number): Row => ({
  ...ONE_TIME,
  is_recurring: true,
  recurrence_period: "limited",
  remaining_occurrences: remaining,
});

const MOVED_TO = "2026-02-10";
const override = (action: "cancel" | "reschedule") => ({
  paymentId: "bill",
  occurrenceDate: DUE_DATE,
  action,
  overrideDate: MOVED_TO,
});

const bill = () => db.tables.payments[0];
const lastEntry = () => db.tables.payment_history.at(-1) as Row;

function setup(payment: Row, rest: { history?: Row[]; overrides?: Row[] } = {}) {
  db.tables = {
    payments: [payment],
    payment_history: rest.history ?? [],
    payment_overrides: rest.overrides ?? [],
  };
  // What the sheet and the form keep showing, whatever happens to the bill.
  const opened = payment as unknown as Payment;
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(
    () => ({
      pay: useMarkPaymentPaid(),
      skip: useCancelPaymentOccurrence(),
      undo: useUndoLastPayment(),
      setPaused: useSetPaymentPaused(),
      override: useUpsertPaymentOverride(),
      update: useUpdatePayment(),
    }),
    { wrapper },
  );
  return {
    pay: () => act(() => result.current.pay.mutateAsync({ id: "bill", dueDate: DUE_DATE })),
    skip: () =>
      act(() => result.current.skip.mutateAsync({ id: "bill", dueDate: DUE_DATE, reason: null })),
    undo: (entry = lastEntry()) =>
      act(() => result.current.undo.mutateAsync(entry as unknown as PaymentHistory)),
    pause: () => act(() => result.current.setPaused.mutateAsync({ id: "bill", paused: true })),
    resume: () => act(() => result.current.setPaused.mutateAsync({ id: "bill", paused: false })),
    // The form sends back every field it shows, as it was when the form opened.
    edit: ({ name, due_date, remaining_occurrences, is_paused }: Row) =>
      act(() =>
        result.current.update.mutateAsync({
          payment: opened,
          payload: { name, due_date, remaining_occurrences, is_paused } as UpdatePaymentInput,
        }),
      ),
    // A one-time bill is cancelled and moved in its own way, see PaymentDetailDialog.
    cancelOneTime: () => act(() => result.current.override.mutateAsync(override("cancel"))),
    move: () => act(() => result.current.override.mutateAsync(override("reschedule"))),
    moveOneTime: () =>
      act(() =>
        result.current.update.mutateAsync({ payment: opened, payload: { due_date: MOVED_TO } }),
      ),
  };
}

describe("useUndoLastPayment", () => {
  it.each([
    ["a one-time bill", ONE_TIME],
    ["the last instalment of a limited bill", limited(1)],
    ["an earlier instalment of a limited bill", limited(3)],
    ["a monthly bill", MONTHLY],
    ["a weekly bill", WEEKLY],
  ])("puts %s back as it was before paying", async (_label, before) => {
    const { pay, undo } = setup(before);

    await pay();
    expect(bill()).not.toEqual(before);

    await undo();
    expect(bill()).toEqual(before);
    expect(db.tables.payment_history).toEqual([]);
  });

  it("reopens a skipped last instalment", async () => {
    const { skip, undo } = setup(limited(1));
    await skip();
    await undo();
    expect(bill()).toEqual(limited(1));
  });

  it("keeps the due date of a last instalment that was paid on a moved date", async () => {
    const { pay, undo } = setup(limited(1), {
      overrides: [
        {
          payment_id: "bill",
          occurrence_date: ONE_TIME.due_date,
          action: "reschedule",
          override_date: "2026-02-10",
        },
      ],
    });
    await pay();
    await undo();
    expect(bill()).toEqual(limited(1));
  });

  it("does not roll the date back when the payment stopped before moving it", async () => {
    const { undo } = setup(MONTHLY, {
      history: [{ id: "entry", payment_id: "bill", due_date: MONTHLY.due_date }],
    });
    await undo();
    expect(bill()).toEqual(MONTHLY);
    expect(db.tables.payment_history).toEqual([]);
  });

  it("refuses to undo the same payment twice", async () => {
    const older = { id: "older", payment_id: "bill", due_date: "2025-12-31" };
    const { pay, undo } = setup(MONTHLY, { history: [older] });
    await pay();
    const entry = lastEntry();
    await undo(entry);

    await expect(undo(entry)).rejects.toThrow("u međuvremenu plaćeno");
    expect(bill()).toEqual(MONTHLY);
    expect(db.tables.payment_history).toEqual([older]);
  });
});

/**
 * The sheet of a paid bill offers none of these, but one that was open while the
 * bill was paid on another phone still does.
 */
describe("paying, moving, skipping or pausing a bill", () => {
  it.each([
    ["pay a one-time bill", ONE_TIME, "pay", "već plaćeno"],
    ["skip the last instalment", limited(1), "skip", "već plaćeno"],
    ["move the last instalment", limited(1), "move", "već plaćeno"],
    ["cancel a one-time bill", ONE_TIME, "cancelOneTime", "već plaćeno"],
    ["move a one-time bill", ONE_TIME, "moveOneTime", "već plaćeno"],
    ["pause a limited bill", limited(1), "pause", "već plaćeno"],
    // Paying these moves the bill to its next instalment instead of closing it.
    ["pay an instalment of a monthly bill", MONTHLY, "pay", "u međuvremenu plaćeno"],
    ["skip an instalment of a monthly bill", MONTHLY, "skip", "u međuvremenu plaćeno"],
    ["move an instalment of a monthly bill", MONTHLY, "move", "u međuvremenu plaćeno"],
  ] as const)("refuses to %s once it is paid", async (_label, before, action, message) => {
    const hooks = setup(before);
    await hooks.pay();
    const paid = structuredClone(db.tables);

    await expect(hooks[action]()).rejects.toThrow(message);
    expect(db.tables).toEqual(paid);
  });

  it("still moves an instalment that is not paid", async () => {
    const { move } = setup(limited(1));
    await move();
    expect(db.tables.payment_overrides).toMatchObject([
      { action: "reschedule", override_date: MOVED_TO },
    ]);
  });

  it("still moves a one-time bill that is not paid", async () => {
    const { moveOneTime } = setup(ONE_TIME);
    await moveOneTime();
    expect(bill()).toEqual({ ...ONE_TIME, due_date: MOVED_TO, due_anchor_day: 10 });
  });
});

describe("pausing or resuming a bill", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("pauses a bill, then resumes it with its due date in the current month", async () => {
    vi.useFakeTimers({ now: new Date("2026-03-20T12:00:00"), toFake: ["Date"] });
    const { pause, resume } = setup(MONTHLY);

    await pause();
    expect(bill()).toEqual({ ...MONTHLY, is_paused: true });

    await resume();
    expect(bill()).toEqual({ ...MONTHLY, due_date: "2026-03-31" });
  });

  it.each([
    ["pause", true],
    ["resume", false],
  ] as const)(
    "changes nothing on %s when another phone did it first",
    async (action, is_paused) => {
      const current = { ...MONTHLY, is_paused };
      const hooks = setup(current);
      await hooks[action]();
      expect(bill()).toEqual(current);
    },
  );
});

describe("saving the edit form of a bill", () => {
  it.each([
    ["a payment of a monthly bill", MONTHLY, "pay"],
    ["a payment of a limited bill", limited(3), "pay"],
    ["a pause", MONTHLY, "pause"],
  ] as const)("keeps %s made while the form was open", async (_label, before, action) => {
    const hooks = setup(before);
    await hooks[action]();
    const current = bill();

    await hooks.edit({ ...before, name: "Struja i voda" });
    expect(bill()).toEqual({ ...current, name: "Struja i voda" });
  });

  it("refuses a new date once the instalment it shows is paid", async () => {
    const { pay, edit } = setup(MONTHLY);
    await pay();
    const paid = structuredClone(db.tables);

    await expect(edit({ ...MONTHLY, due_date: MOVED_TO })).rejects.toThrow("u međuvremenu plaćeno");
    expect(db.tables).toEqual(paid);
  });

  it("saves a new date for a bill that was already paid when the form opened", async () => {
    const paid = { ...ONE_TIME, is_paid: true };
    const { edit } = setup(paid);
    await edit({ ...paid, due_date: MOVED_TO });
    expect(bill()).toEqual({ ...paid, due_date: MOVED_TO, due_anchor_day: 10 });
  });

  it("leaves a bill on the 31st when it is edited while due on 28 February", async () => {
    const february = { ...MONTHLY, due_date: "2026-02-28" };
    const { edit } = setup(february);
    await edit({ ...february, name: "Struja i voda" });
    expect(bill()).toEqual({ ...february, name: "Struja i voda" });
  });
});
