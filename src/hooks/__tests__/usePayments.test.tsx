import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Paying, skipping and undoing a bill each run as one database function, and
 * `supabase/tests/bill_payments_verification.sql` checks what those write. Here:
 * what the hooks ask for, what they say when refused, and that they write nothing
 * themselves.
 *
 * Adding, moving, pausing and editing still write from the app, so they run
 * against rows held in memory.
 */

type Row = Record<string, unknown>;

const db = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  writes: 0,
  /** Runs before each write. Can stop it, or change the bill as another phone would. */
  onWrite: undefined as ((write: number) => "fails" | "loses its answer" | undefined) | undefined,
  rpc: vi.fn<(name: string, args: Row) => Promise<unknown>>(),
}));
const errorToast = vi.hoisted(() => vi.fn<(message: string) => void>());

vi.mock("sonner", () => ({ toast: { error: errorToast } }));

vi.mock("@/lib/supabase", () => ({
  supabase: {
    rpc: db.rpc,
    // Only what the payment hooks use. Rows are appended in order, so the last
    // match is also the newest one.
    from: (table: string) => {
      const rows = () => db.tables[table] ?? [];
      const filters: Array<(row: Row) => boolean> = [];
      const matches = (row: Row) => filters.every((filter) => filter(row));

      const newest = async () => ({ data: rows().filter(matches).at(-1) ?? null, error: null });
      const read = {
        eq: (column: string, value: unknown): unknown => {
          filters.push((row) => row[column] === value);
          return read;
        },
        maybeSingle: newest,
        single: async () => {
          const row = await newest();
          return row.data ? row : { data: null, error: { message: "Cannot coerce the result" } };
        },
      };

      // `null` stands for a table that cannot be read.
      const count = async (column: string, value: unknown) =>
        db.tables[table] === null
          ? { count: null, error: { message: "Nema veze" } }
          : { count: rows().filter((row) => row[column] === value).length, error: null };

      // Runs in the next microtask, once every `.eq()` of the chain is in.
      const write = (next: () => Row[] | { code: string }) => {
        const done = Promise.resolve().then(() => {
          db.writes += 1;
          const outcome = db.onWrite?.(db.writes);
          const result = outcome === "fails" ? rows() : next();
          if (!Array.isArray(result)) return { error: result };
          db.tables[table] = result;
          return { error: outcome ? { message: "Nema veze" } : null };
        });
        const saved = async () => {
          const { error } = await done;
          return error ? { data: null, error } : newest();
        };
        const query: unknown = Object.assign(done, {
          eq: (column: string, value: unknown) => {
            filters.push((row) => row[column] === value);
            return query;
          },
          in: (column: string, values: unknown[]) => {
            filters.push((row) => values.includes(row[column]));
            return query;
          },
          select: () => ({ single: saved, maybeSingle: saved }),
        });
        return query;
      };

      return {
        select: (_columns?: string, options?: { head: boolean }) =>
          options?.head ? { eq: count } : read,
        insert: (added: Row | Row[]) =>
          write(() => {
            const ids = rows().map((row) => row.id);
            if ([added].flat().some((row) => ids.includes(row.id))) return { code: "23505" };
            return [
              ...rows(),
              ...[added].flat().map((row, i) => ({ id: `row-${rows().length + i}`, ...row })),
            ];
          }),
        upsert: (
          added: Row | Row[],
          { onConflict, ignoreDuplicates }: { onConflict: string; ignoreDuplicates?: boolean },
        ) =>
          write(() => {
            const isThere = (row: Row) =>
              rows().some((old) => onConflict.split(",").every((key) => old[key] === row[key]));
            // Without this option it changes the row, which no test here does, and
            // which members may not do to an assignee.
            if (!ignoreDuplicates && [added].flat().some(isThere)) throw new Error("Not allowed");
            return [...rows(), ...[added].flat().filter((row) => !isThere(row))];
          }),
        update: (patch: Row) => {
          // The API skips an update without columns, and returns no row.
          if (Object.keys(patch).length === 0) filters.push(() => false);
          return write(() => rows().map((row) => (matches(row) ? { ...row, ...patch } : row)));
        },
        delete: () => write(() => rows().filter((row) => !matches(row))),
      };
    },
  },
}));

vi.mock("@/hooks/useProfile", () => ({
  useProfile: () => ({ familyId: "fam-1" }),
}));

import type { Payment } from "@/types/database";
import { useUpsertPaymentOverride } from "@/hooks/usePaymentOverrides";
import type { AssigneeChanges } from "@/hooks/usePaymentParticipants";
import {
  useCancelPaymentOccurrence,
  useCreatePayment,
  useMarkPaymentPaid,
  useSetPaymentPaused,
  useUndoLastPayment,
  useUpdatePayment,
  type CreatePaymentInput,
  type MarkPaymentPaidInput,
  type UpdatePaymentInput,
} from "@/hooks/usePayments";

// The bills below are due on this day, and the sheet was opened on it.
const DUE_DATE = "2026-01-31";
// Where paying it moves a monthly or a limited one.
const NEXT_DUE_DATE = "2026-02-28";
/** What the edit form sends back, see `PaymentFormPayload`. */
const FORM_FIELDS: Row = {
  id: "bill",
  name: "Struja",
  description: null,
  amount: 4000,
  currency: "RSD",
  original_amount: null,
  exchange_rate: null,
  due_date: DUE_DATE,
  is_recurring: false,
  recurrence_period: "one-time",
  recurrence_interval: 1,
  remaining_occurrences: null,
  is_variable_amount: false,
  is_paused: false,
  remind_days_before: null,
  activity_id: null,
  event_id: null,
  birthday_id: null,
  category_id: null,
};
const ONE_TIME: Row = {
  ...FORM_FIELDS,
  family_id: "fam-1",
  due_anchor_day: 31,
  is_paid: false,
  paid_date: null,
};
const MONTHLY: Row = { ...ONE_TIME, is_recurring: true, recurrence_period: "monthly" };
const WEEKLY: Row = { ...ONE_TIME, is_recurring: true, recurrence_period: "weekly" };
const limited = (remaining: number): Row => ({
  ...ONE_TIME,
  is_recurring: true,
  recurrence_period: "limited",
  remaining_occurrences: remaining,
});

// What a payment on another phone does to a bill: it closes it, or moves it on.
const CLOSED: Row = { is_paid: true };
const MOVED_ON: Row = { due_date: NEXT_DUE_DATE };

const MOVED_TO = "2026-02-10";
const override = (action: "cancel" | "reschedule") => ({
  paymentId: "bill",
  occurrenceDate: DUE_DATE,
  action,
  overrideDate: MOVED_TO,
});

const VID_INSTEAD_OF_ANA: AssigneeChanges = { added: ["vid"], removed: ["ana"] };
const NEW_NAME = { name: "Struja i voda" };

const bill = () => db.tables.payments[0];
const people = () => db.tables.payment_participants.map((row) => row.person_id);

const LIST_KEY = ["payments", "fam-1", { hidePaid: false }];
const BY_ID_KEY = ["payments", "fam-1", "by-id", "bill"];
const MOVES_KEY = ["payment_overrides", "fam-1"];
const EXPENSES_KEY = ["expenses", "fam-1", "2026-01-01", "2026-01-31"];

/**
 * `payment` is the bill the sheet and the form keep showing, `current` is what it
 * became since then on another phone.
 */
function setup(payment: Row, rest: { current?: Row; personIds?: string[] } = {}) {
  db.writes = 0;
  db.onWrite = undefined;
  db.tables = {
    payments: [rest.current ?? payment],
    payment_overrides: [],
    payment_participants: (rest.personIds ?? []).map((person_id) => ({
      payment_id: "bill",
      person_id,
    })),
  };
  const opened = payment as unknown as Payment;
  const client = new QueryClient();
  // The lists as loaded before the bill changes. Nothing on screen uses them
  // here, so they are never fetched again.
  client.setQueryData(LIST_KEY, [opened]);
  client.setQueryData(BY_ID_KEY, opened);
  client.setQueryData(MOVES_KEY, []);
  client.setQueryData(EXPENSES_KEY, []);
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
      add: useCreatePayment(),
    }),
    { wrapper },
  );
  return {
    listed: () => [client.getQueryData<Row[]>(LIST_KEY)?.[0], client.getQueryData<Row>(BY_ID_KEY)],
    willReload: (key: unknown[] = LIST_KEY) => client.getQueryState(key)?.isInvalidated,
    pay: (typed: Partial<MarkPaymentPaidInput> = {}) =>
      act(() => result.current.pay.mutateAsync({ id: "bill", dueDate: DUE_DATE, ...typed })),
    skip: () =>
      act(() =>
        result.current.skip.mutateAsync({ id: "bill", dueDate: DUE_DATE, reason: "Odmor" }),
      ),
    undo: () => act(() => result.current.undo.mutateAsync({ id: "entry" })),
    pause: () => act(() => result.current.setPaused.mutateAsync({ id: "bill", paused: true })),
    resume: () => act(() => result.current.setPaused.mutateAsync({ id: "bill", paused: false })),
    add: (payload: Row) =>
      act(() => result.current.add.mutateAsync(payload as unknown as CreatePaymentInput)),
    // The form sends back every field it shows, also the ones nobody touched.
    edit: (changes: Row, assignees: AssigneeChanges = { added: [], removed: [] }) =>
      act(() => {
        const fields = Object.keys(FORM_FIELDS).map((key) => [key, payment[key]]);
        const payload: UpdatePaymentInput = {
          ...Object.fromEntries(fields),
          ...changes,
          assignees,
        };
        return result.current.update.mutateAsync({ payment: opened, payload });
      }),
    // A one-time bill is cancelled and moved in its own way, see PaymentDetailDialog.
    cancelOneTime: () => act(() => result.current.override.mutateAsync(override("cancel"))),
    move: () => act(() => result.current.override.mutateAsync(override("reschedule"))),
    moveOneTime: () =>
      act(() =>
        result.current.update.mutateAsync({ payment: opened, payload: { due_date: MOVED_TO } }),
      ),
  };
}

beforeEach(() => {
  db.rpc.mockReset();
  errorToast.mockReset();
});

const answer = (status: string, bill?: Row) =>
  db.rpc.mockResolvedValue({ data: { status, bill }, error: null });

describe("paying, skipping and undoing a bill", () => {
  const SERIES = [
    ["a monthly bill", MONTHLY, NEXT_DUE_DATE],
    ["a bill due every three months", { ...MONTHLY, recurrence_interval: 3 }, "2026-04-30"],
    ["a weekly bill", WEEKLY, "2026-02-07"],
    ["an earlier instalment of a limited bill", limited(3), NEXT_DUE_DATE],
    ["the last instalment of a limited bill", limited(1), null],
  ] as const;

  it.each([["a one-time bill", ONE_TIME, null], ...SERIES] as const)(
    "pays %s with one call",
    async (_label, before, next) => {
      answer("paid");
      const { pay } = setup(before);
      await pay();

      expect(db.rpc).toHaveBeenCalledExactlyOnceWith("pay_bill", {
        p_payment_id: "bill",
        p_due_date: DUE_DATE,
        p_next_due_date: next,
        p_amount: 4000,
        p_currency: "RSD",
        p_original_amount: null,
        p_exchange_rate: null,
      });
      expect(db.writes).toBe(0);
    },
  );

  it.each(SERIES)("skips %s with one call", async (_label, before, next) => {
    answer("skipped");
    const { skip } = setup(before);
    await skip();

    expect(db.rpc).toHaveBeenCalledExactlyOnceWith("skip_bill", {
      p_payment_id: "bill",
      p_due_date: DUE_DATE,
      p_next_due_date: next,
      p_reason: "Odmor",
    });
    expect(db.writes).toBe(0);
  });

  it("undoes an entry with one call", async () => {
    answer("undone", MONTHLY);
    const { undo } = setup(MONTHLY);
    await undo();

    expect(db.rpc).toHaveBeenCalledExactlyOnceWith("undo_bill_entry", { p_history_id: "entry" });
    expect(db.writes).toBe(0);
  });

  it.each([
    ["the amount typed for a variable bill", { amount: 9120.5 }, { p_amount: 9120.5 }],
    ["the usual amount when nothing above zero was typed", { amount: 0 }, { p_amount: 4000 }],
    [
      "a foreign bill at the confirmed rate",
      { amount: 11738, currency: "EUR", original_amount: 100, exchange_rate: 117.38 },
      { p_amount: 11738, p_currency: "EUR", p_original_amount: 100, p_exchange_rate: 117.38 },
    ],
  ])("pays %s", async (_label, typed, asked) => {
    answer("paid");
    const { pay } = setup(MONTHLY);
    await pay(typed);

    expect(db.rpc).toHaveBeenCalledExactlyOnceWith("pay_bill", expect.objectContaining(asked));
  });

  it.each([
    ["pay", "changed", "u međuvremenu plaćeno"],
    ["pay", "booked", "već ima uplatu za taj dan"],
    ["skip", "changed", "u međuvremenu plaćeno"],
    ["undo", "changed", "u međuvremenu plaćeno"],
  ] as const)("says why when a call to %s answers '%s'", async (action, status, message) => {
    answer(status);
    const hooks = setup(MONTHLY);
    await expect(hooks[action]()).rejects.toThrow(message);
    expect(errorToast.mock.lastCall?.[0]).toContain(message);
    // The list it was opened from is outdated too.
    expect(hooks.willReload()).toBe(true);
  });

  it("does not take an answer it does not know for a payment", async () => {
    answer("new");
    const { pay } = setup(MONTHLY);
    await expect(pay()).rejects.toBeInstanceOf(Error);
    expect(errorToast.mock.lastCall?.[0]).toBe("Greška pri označavanju plaćanja");
  });

  it.each(["pay", "skip", "undo"] as const)(
    "shows the bill, its move and its expense anew after a %s whose answer got lost",
    async (action) => {
      db.rpc.mockResolvedValue({ data: null, error: { message: "Failed to fetch" } });
      const hooks = setup(MONTHLY);
      await expect(hooks[action]()).rejects.toThrow("Failed to fetch");
      expect(hooks.willReload()).toBe(true);
      expect(hooks.willReload(MOVES_KEY)).toBe(true);
      expect(hooks.willReload(EXPENSES_KEY)).toBe(true);
    },
  );

  it.each(["pay", "skip"] as const)("refuses to %s a bill that was deleted", async (action) => {
    const hooks = setup(MONTHLY);
    db.tables.payments = [];
    await expect(hooks[action]()).rejects.toThrow("u međuvremenu plaćeno ili izmenjeno");
    expect(db.rpc).not.toHaveBeenCalled();
  });
});

/**
 * The sheet of a paid bill offers none of these, but one that was open while the
 * bill was paid on another phone still does.
 */
describe("paying, moving, skipping or pausing a bill", () => {
  it.each([
    ["pay a one-time bill", ONE_TIME, CLOSED, "pay", "već plaćeno"],
    ["skip the last instalment", limited(1), CLOSED, "skip", "već plaćeno"],
    ["move the last instalment", limited(1), CLOSED, "move", "već plaćeno"],
    ["cancel a one-time bill", ONE_TIME, CLOSED, "cancelOneTime", "već plaćeno"],
    ["move a one-time bill", ONE_TIME, CLOSED, "moveOneTime", "već plaćeno"],
    ["pause a limited bill", limited(1), CLOSED, "pause", "već plaćeno"],
    // Paying these moves the bill to its next instalment instead of closing it.
    ["pay an instalment of a monthly bill", MONTHLY, MOVED_ON, "pay", "u međuvremenu plaćeno"],
    ["skip an instalment of a monthly bill", MONTHLY, MOVED_ON, "skip", "u međuvremenu plaćeno"],
    ["move an instalment of a monthly bill", MONTHLY, MOVED_ON, "move", "u međuvremenu plaćeno"],
  ] as const)("refuses to %s once it is paid", async (_label, before, paid, action, message) => {
    const hooks = setup(before, { current: { ...before, ...paid } });
    const tables = structuredClone(db.tables);

    await expect(hooks[action]()).rejects.toThrow(message);
    expect(db.tables).toEqual(tables);
    expect(db.rpc).not.toHaveBeenCalled();
    // The list it was opened from is outdated too.
    expect(hooks.willReload()).toBe(true);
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

describe("adding a bill", () => {
  const NEW_BILL = { ...FORM_FIELDS, id: "new" };
  const FORM = { ...NEW_BILL, assignees: { added: ["ana", "vid"], removed: [] } };

  it("saves the people it is for", async () => {
    const { add } = setup(ONE_TIME);
    await add(FORM);
    expect(db.tables.payment_participants).toEqual([
      { payment_id: "new", family_id: "fam-1", person_id: "ana" },
      { payment_id: "new", family_id: "fam-1", person_id: "vid" },
    ]);
  });

  // It goes out in two writes: the bill, then its people.
  it.each([
    [1, "fails"],
    [1, "loses its answer"],
    [2, "fails"],
    [2, "loses its answer"],
  ] as const)("adds it once when write %i %s and the user tries again", async (at, outcome) => {
    const { add, willReload } = setup(ONE_TIME);
    db.onWrite = (write) => (write === at ? outcome : undefined);
    await expect(add(FORM)).rejects.toThrow("Nema veze");
    expect(willReload()).toBe(true);

    await add({ ...NEW_BILL, ...NEW_NAME, assignees: { added: ["vid"], removed: [] } });
    expect(db.tables.payments).toEqual([
      ONE_TIME,
      { ...NEW_BILL, ...NEW_NAME, family_id: "fam-1", due_anchor_day: 31 },
    ]);
    expect(people()).toEqual(["vid"]);
  });

  it.each([
    ["was paid", [{ payment_id: "new" }], "u međuvremenu plaćeno"],
    ["may have been paid", null, "Nema veze"],
  ])("does not set back a bill that %s since the first try", async (_label, history, message) => {
    const { add } = setup(ONE_TIME);
    db.onWrite = (write) => (write === 2 ? "fails" : undefined);
    await expect(add(FORM)).rejects.toThrow("Nema veze");

    const paid = { ...db.tables.payments[1], due_date: "2026-02-28" };
    db.tables = { ...db.tables, payments: [paid], payment_history: history as Row[] };
    await expect(add(FORM)).rejects.toThrow(message);
    expect(db.tables.payments).toEqual([paid]);
  });
});

describe("saving the edit form of a bill", () => {
  it.each([
    ["a payment of a monthly bill", MONTHLY, MOVED_ON],
    ["a payment of a limited bill", limited(3), { ...MOVED_ON, remaining_occurrences: 2 }],
    ["a pause", MONTHLY, { is_paused: true }],
  ])("keeps %s made while the form was open", async (_label, before, elsewhere) => {
    const { edit } = setup(before, { current: { ...before, ...elsewhere } });

    await edit({ name: "Struja i voda" });
    expect(bill()).toEqual({ ...before, ...elsewhere, name: "Struja i voda" });
  });

  it.each([
    // The type alone would leave a limited bill without its number of
    // instalments, and the next payment would close it.
    ["type", limited(4), { recurrence_period: "monthly", remaining_occurrences: null }, NEW_NAME],
    ["amount", MONTHLY, { amount: 5000 }, NEW_NAME],
    ["category", MONTHLY, { category_id: "category" }, NEW_NAME],
    ["link", MONTHLY, { event_id: "event" }, NEW_NAME],
    // How a bill repeats and its pause do not go together.
    ["number of instalments", limited(3), { remaining_occurrences: 10 }, { is_paused: true }],
    ["pause", MONTHLY, { is_paused: true }, { recurrence_interval: 2 }],
  ])("keeps a new %s from another phone", async (_label, before, elsewhere, changes) => {
    const { edit } = setup(before, { current: { ...before, ...elsewhere } });

    await edit(changes);
    expect(bill()).toEqual({ ...before, ...elsewhere, ...changes });
  });

  it.each([
    [
      "the number of instalments with the type",
      limited(4),
      { recurrence_period: "monthly", remaining_occurrences: null },
      { remaining_occurrences: 6 },
    ],
    [
      "the amount with its currency",
      MONTHLY,
      { amount: 5857.68, currency: "EUR", original_amount: 50, exchange_rate: 117.1535 },
      { amount: 4500 },
    ],
    [
      "a one-time bill without its pause",
      MONTHLY,
      { is_paused: true },
      { is_recurring: false, recurrence_period: "one-time" },
    ],
    [
      "a link as the only one",
      { ...MONTHLY, activity_id: "activity" },
      { activity_id: null, event_id: "event" },
      { activity_id: null, birthday_id: "birthday" },
    ],
  ])("saves %s when another phone changed that too", async (_label, before, elsewhere, changes) => {
    const { edit } = setup(before, { current: { ...before, ...elsewhere } });

    await edit(changes);
    expect(bill()).toEqual({ ...before, ...changes });
  });

  it.each([
    ["date", MONTHLY, MOVED_ON, { due_date: MOVED_TO }, "u međuvremenu plaćeno"],
    [
      "number of instalments",
      limited(3),
      { ...MOVED_ON, remaining_occurrences: 2 },
      { remaining_occurrences: 5 },
      "u međuvremenu plaćeno",
    ],
    ["type", ONE_TIME, CLOSED, { is_recurring: true, recurrence_period: "monthly" }, "već plaćeno"],
    ["pause", limited(1), CLOSED, { is_paused: true }, "već plaćeno"],
  ])(
    "refuses a new %s once the instalment it shows is paid",
    async (_label, before, paid, changes, message) => {
      const { edit } = setup(before, { current: { ...before, ...paid }, personIds: ["ana"] });
      const tables = structuredClone(db.tables);

      await expect(edit(changes, VID_INSTEAD_OF_ANA)).rejects.toThrow(message);
      expect(db.tables).toEqual(tables);
    },
  );

  it("saves a new date for a bill that was already paid when the form opened", async () => {
    const paid = { ...ONE_TIME, is_paid: true };
    const { edit } = setup(paid);
    await edit({ due_date: MOVED_TO });
    expect(bill()).toEqual({ ...paid, due_date: MOVED_TO, due_anchor_day: 10 });
  });

  it("leaves a bill on the 31st when it is edited while due on 28 February", async () => {
    const february = { ...MONTHLY, due_date: "2026-02-28" };
    const { edit } = setup(february);
    await edit({ name: "Struja i voda" });
    expect(bill()).toEqual({ ...february, name: "Struja i voda" });
  });

  it.each([
    ["a one-time bill", ONE_TIME, { is_paid: true }],
    ["a monthly bill", MONTHLY, { due_date: "2026-02-28" }],
  ])(
    "refuses a new date when %s is paid while the assignees are saved",
    async (_label, before, payment) => {
      const { edit } = setup(before, { personIds: ["ana"] });
      const paid = { ...before, ...payment };
      db.onWrite = (write) => {
        if (write === 1) db.tables.payments = [paid];
        return undefined;
      };
      await expect(edit({ due_date: MOVED_TO }, VID_INSTEAD_OF_ANA)).rejects.toThrow(
        "u međuvremenu plaćeno",
      );
      expect(bill()).toEqual(paid);
    },
  );

  it.each([
    ["someone else", VID_INSTEAD_OF_ANA, ["mia", "vid"]],
    ["one more person", { added: ["vid"], removed: [] }, ["ana", "mia", "vid"]],
    ["nobody", { added: [], removed: ["ana"] }, ["mia"]],
  ])("assigns %s without touching anyone added elsewhere", async (_label, assignees, expected) => {
    const { edit } = setup(MONTHLY, { personIds: ["ana", "mia"] });
    await expect(edit({}, assignees)).resolves.toEqual(MONTHLY);
    expect(people()).toEqual(expected);
  });

  // It goes out in three writes: the new assignees, the ones to remove, the bill.
  // When only the last answer gets lost, the bill already has the new date, and
  // just that date can be saved again.
  it.each([
    [1, "fails", "2026-02-12"],
    [2, "fails", "2026-02-12"],
    [3, "fails", "2026-02-12"],
    [3, "loses its answer", MOVED_TO],
  ] as const)("can be repeated when write %i %s", async (at, outcome, nextDate) => {
    const { edit } = setup(MONTHLY, { personIds: ["ana"] });
    db.onWrite = (write) => (write === at ? outcome : undefined);
    await expect(edit({ due_date: MOVED_TO }, VID_INSTEAD_OF_ANA)).rejects.toThrow("Nema veze");
    expect(people()).not.toEqual([]);

    await edit({ due_date: nextDate }, VID_INSTEAD_OF_ANA);
    expect(bill()).toEqual({
      ...MONTHLY,
      due_date: nextDate,
      due_anchor_day: Number(nextDate.slice(-2)),
    });
    expect(people()).toEqual(["vid"]);
  });
});

// Without this, a sheet opened before the lists reload has the old date, and
// paying from it is refused.
describe("the loaded lists", () => {
  it.each([
    ["moving a one-time bill", ONE_TIME, "moveOneTime"],
    ["resuming an overdue bill", { ...MONTHLY, is_paused: true }, "resume"],
  ] as const)("have the new due date right after %s", async (_label, before: Row, action) => {
    const hooks = setup(before);
    await hooks[action]();
    expect(bill().due_date).not.toBe(before.due_date);
    expect(hooks.listed()).toEqual([bill(), bill()]);
  });

  it("have the bill as undoing left it", async () => {
    answer("undone", MONTHLY);
    const { undo, listed } = setup({ ...MONTHLY, ...MOVED_ON });
    await undo();
    expect(listed()).toEqual([MONTHLY, MONTHLY]);
  });
});
