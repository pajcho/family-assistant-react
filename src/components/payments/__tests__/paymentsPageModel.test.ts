import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  computeCombinedList,
  computeOverdueList,
  computeSummary,
} from "@/components/payments/paymentsPageModel";
import type { Payment, PaymentHistory, PaymentOverride } from "@/types/database";
import { overrideKey } from "@/utils/payment";

/** Imports the pure module - CI has no Supabase env. */

const CLOSED_AT = "2026-12-20T09:00:00+00:00";

/** A limited bill whose last instalment was just paid: closed, same `due_date`. */
function bill(over: Partial<Payment> = {}): Payment {
  return {
    created_by_id: null,
    updated_by_id: null,
    id: "bill",
    family_id: "fam",
    name: "Rata za frižider",
    description: null,
    amount: 2500,
    currency: "RSD",
    original_amount: null,
    exchange_rate: null,
    due_date: "2026-12-22",
    due_anchor_day: 22,
    is_recurring: true,
    recurrence_period: "limited",
    recurrence_interval: 1,
    remaining_occurrences: 0,
    is_paid: true,
    is_paused: false,
    is_variable_amount: false,
    paid_date: CLOSED_AT,
    remind_days_before: null,
    activity_id: null,
    event_id: null,
    birthday_id: null,
    category_id: null,
    created_at: "",
    updated_at: "",
    ...over,
  };
}

/** The history entry that closing the bill added. */
function closingEntry(over: Partial<PaymentHistory> = {}): PaymentHistory {
  return {
    id: "closing",
    payment_id: "bill",
    family_id: "fam",
    name: "Rata za frižider",
    amount: 2500,
    currency: "RSD",
    original_amount: null,
    exchange_rate: null,
    due_date: "2026-12-22",
    occurrence_date: "2026-12-22",
    paid_date: CLOSED_AT,
    status: "paid",
    note: null,
    created_at: CLOSED_AT,
    ...over,
  };
}

/** The instalment before it, paid a month earlier. */
const earlierEntry = closingEntry({
  id: "earlier",
  due_date: "2026-11-22",
  paid_date: "2026-11-20T09:00:00+00:00",
  created_at: "2026-11-20T09:00:00+00:00",
});

/** The page for one month: its rows as "type date", and the summary card's totals. */
function view(
  selectedMonth: string,
  payments: Payment[],
  history: PaymentHistory[],
  overridesByKey = new Map<string, PaymentOverride>(),
) {
  const rows = computeCombinedList({ payments, history, selectedMonth, overridesByKey });
  return {
    rows: rows.map((row) => `${row.type} ${row.due_date}`),
    summary: computeSummary(rows, selectedMonth),
  };
}

const monthTotals = (paidTotal: number) => ({ type: "month", paidTotal, unpaidTotal: 0 });

/**
 * Paying or skipping the last instalment of a limited bill leaves two rows
 * behind: the bill itself, now closed, and the instalment's history entry. The
 * month view has to list and count that instalment once, as what really
 * happened to it.
 */
describe("the last instalment of a limited bill", () => {
  it.each([
    ["on its due date", "2026-12-22"],
    ["on a later date it was moved to", "2026-12-28"],
    ["on an earlier date it was moved to", "2026-12-18"],
  ])("is listed and counted once when paid %s", (_label, due_date) => {
    const history = [earlierEntry, closingEntry({ due_date })];
    expect(view("2026-12", [bill()], history)).toEqual({
      rows: [`history ${due_date}`],
      summary: monthTotals(2500),
    });
  });

  it("belongs to the month it was moved to", () => {
    const history = [earlierEntry, closingEntry({ due_date: "2027-01-05" })];
    expect(view("2026-12", [bill()], history)).toEqual({ rows: [], summary: monthTotals(0) });
    expect(view("2027-01", [bill()], history)).toEqual({
      rows: ["history 2027-01-05"],
      summary: monthTotals(2500),
    });
  });

  it("is not counted as paid when it was skipped", () => {
    const skipped = closingEntry({ status: "canceled", paid_date: null });
    expect(view("2026-12", [bill({ paid_date: null })], [earlierEntry, skipped])).toEqual({
      rows: ["history 2026-12-22"],
      summary: monthTotals(0),
    });
  });

  it.each([
    ["has no history at all", []],
    ["has history only for earlier instalments", [earlierEntry]],
  ])("is shown by the bill itself when the bill %s", (_label, history) => {
    expect(view("2026-12", [bill()], history)).toEqual({
      rows: ["payment 2026-12-22"],
      summary: monthTotals(2500),
    });
  });

  it("is shown by the bill itself in the view of all months, which has no history", () => {
    expect(view("all", [bill()], [earlierEntry, closingEntry()]).rows).toEqual([
      "payment 2026-12-22",
    ]);
  });
});

describe("a paid one-time bill", () => {
  it("is listed and counted once, by the bill itself", () => {
    const oneTime = bill({ is_recurring: false, recurrence_period: "one-time" });
    expect(view("2026-12", [oneTime], [closingEntry()])).toEqual({
      rows: ["payment 2026-12-22"],
      summary: monthTotals(2500),
    });
  });
});

describe("the card's totals", () => {
  const due = (id: string, over: Partial<Payment> = {}) =>
    bill({ id, recurrence_period: "one-time", is_paid: false, paid_date: null, ...over });
  const payments = [due("due"), due("paused", { is_paused: true }), due("canceled")];
  const canceled = new Map([
    [overrideKey("canceled", "2026-12-22"), { action: "cancel" } as PaymentOverride],
  ]);

  it("have no paused and no canceled bill", () => {
    const { rows, summary } = view("2026-12", payments, [], canceled);
    expect(rows).toHaveLength(3);
    expect(summary).toEqual({ type: "month", paidTotal: 0, unpaidTotal: 2500 });
  });

  it("are only what is left to pay when all months are shown", () => {
    const { rows, summary } = view("all", [...payments, bill()], [], canceled);
    expect(rows).toHaveLength(4);
    expect(summary).toEqual({ type: "all", total: 2500 });
  });
});

/** One instalment moved to another day, the way "Pomeri ratu" saves it. */
function moved(from: string, to: string): Map<string, PaymentOverride> {
  const override = {
    payment_id: "bill",
    occurrence_date: from,
    action: "reschedule",
    override_date: to,
  } as PaymentOverride;
  return new Map([[overrideKey("bill", from), override]]);
}

/**
 * It belongs to the month of its new date, as on Danas, in the calendar and in the
 * budget. The month it left neither lists nor counts it.
 */
describe("an instalment moved to another month", () => {
  const unpaid = (over: Partial<Payment>) =>
    bill({
      is_paid: false,
      paid_date: null,
      recurrence_period: "monthly",
      remaining_occurrences: null,
      due_anchor_day: null,
      ...over,
    });
  const unpaidTotals = (unpaidTotal: number) => ({ type: "month", paidTotal: 0, unpaidTotal });
  const nothing = { rows: [], summary: unpaidTotals(0) };

  // The page adds the instalments after the live one from the current month on.
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2027-01-02T12:00:00"), toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("joins the one that month already has when it was moved later", () => {
    const payments = [unpaid({ due_date: "2026-12-20" })];
    const moves = moved("2026-12-20", "2027-01-10");
    expect(view("2026-12", payments, [], moves)).toEqual(nothing);
    expect(view("2027-01", payments, [], moves)).toEqual({
      rows: ["payment 2027-01-10", "upcoming 2027-01-20"],
      summary: unpaidTotals(5000),
    });
  });

  it("leaves its own month empty when it was moved earlier", () => {
    const payments = [unpaid({ due_date: "2027-02-20" })];
    const moves = moved("2027-02-20", "2027-01-30");
    expect(view("2027-01", payments, [], moves)).toEqual({
      rows: ["payment 2027-01-30"],
      summary: unpaidTotals(2500),
    });
    expect(view("2027-02", payments, [], moves)).toEqual(nothing);
  });

  it("is listed once next to the other weeks of a weekly bill", () => {
    const payments = [unpaid({ due_date: "2026-12-28", recurrence_period: "weekly" })];
    const moves = moved("2026-12-28", "2027-01-02");
    expect(view("2026-12", payments, [], moves)).toEqual(nothing);
    expect(view("2027-01", payments, [], moves)).toEqual({
      rows: [
        "payment 2027-01-02",
        "upcoming 2027-01-04",
        "upcoming 2027-01-11",
        "upcoming 2027-01-18",
        "upcoming 2027-01-25",
      ],
      summary: unpaidTotals(12_500),
    });
  });

  // Undoing a payment puts the bill back on the instalment before the moved one.
  describe("while an earlier instalment still waits", () => {
    const payments = [unpaid({ due_date: "2027-01-20" })];

    it("goes with its new date when it was moved later", () => {
      const moves = moved("2027-02-20", "2027-03-05");
      expect(view("2027-02", payments, [], moves)).toEqual(nothing);
      expect(view("2027-03", payments, [], moves)).toEqual({
        rows: ["upcoming 2027-03-05", "upcoming 2027-03-20"],
        summary: unpaidTotals(5000),
      });
    });

    it("goes with its new date when it was moved earlier", () => {
      const moves = moved("2027-02-20", "2027-01-30");
      // December's instalment was moved too, and paid.
      const history = [closingEntry({ occurrence_date: "2026-12-20", due_date: "2027-01-10" })];
      expect(view("2027-01", payments, history, moves)).toEqual({
        rows: ["history 2027-01-10", "payment 2027-01-20", "upcoming 2027-01-30"],
        summary: { type: "month", paidTotal: 2500, unpaidTotal: 5000 },
      });
      expect(view("2027-02", payments, history, moves)).toEqual(nothing);
    });
  });
});

describe("a bill put back before an instalment that is in history", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2027-01-02T12:00:00"), toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const january = (over: Partial<Payment>) =>
    view(
      "2027-01",
      [bill({ is_paid: false, paid_date: null, remaining_occurrences: null, ...over })],
      // It was moved by two days, then paid.
      [closingEntry({ occurrence_date: "2027-01-11", due_date: "2027-01-13" })],
    ).rows;

  it("does not list that instalment again", () => {
    expect(
      january({ due_date: "2026-12-20", due_anchor_day: 20, recurrence_period: "monthly" }),
    ).toEqual(["history 2027-01-13"]);
    expect(january({ due_date: "2026-12-28", recurrence_period: "weekly" })).toEqual([
      "upcoming 2027-01-04",
      "history 2027-01-13",
      "upcoming 2027-01-18",
      "upcoming 2027-01-25",
    ]);
  });
});

/**
 * The banner on Danas counts the late bills of every month and opens the page on
 * the current one, so that one has to have them all.
 */
describe("the late bills", () => {
  const unpaid = (name: string, due_date: string) =>
    bill({ id: name, name, due_date, is_paid: false, paid_date: null });
  const payments = [
    unpaid("January", "2027-01-05"),
    unpaid("not late yet", "2027-01-22"),
    unpaid("December", "2026-12-22"),
    unpaid("November", "2026-11-22"),
  ];

  /** The block for one month on January 10, as "name date". */
  function late(selectedMonth: string, moved: Record<string, string> = {}) {
    const overridesByKey = new Map(
      payments
        .filter((p) => moved[p.name])
        .map((p) => [
          overrideKey(p.id, p.due_date),
          { action: "reschedule", override_date: moved[p.name] } as PaymentOverride,
        ]),
    );
    return computeOverdueList({
      payments,
      selectedMonth,
      overridesByKey,
      today: "2027-01-10",
    }).map((row) => `${row.name} ${row.due_date}`);
  }

  it.each([
    ["the current month", "2027-01"],
    ["the view of all months", "all"],
  ])("are all in %s, longest waiting first", (_label, selectedMonth) => {
    expect(late(selectedMonth)).toEqual([
      "November 2026-11-22",
      "December 2026-12-22",
      "January 2027-01-05",
    ]);
  });

  it("are in any other month only if they were due in it", () => {
    expect(late("2026-12")).toEqual(["December 2026-12-22"]);
    expect(late("2027-02")).toEqual([]);
  });

  it("go by the date they were moved to", () => {
    expect(late("2027-01", { November: "2027-01-08", December: "2027-01-15" })).toEqual([
      "January 2027-01-05",
      "November 2027-01-08",
    ]);
    expect(late("2026-12", { November: "2026-12-05" })).toEqual([
      "November 2026-12-05",
      "December 2026-12-22",
    ]);
    expect(late("2026-11", { November: "2026-12-05" })).toEqual([]);
  });
});
