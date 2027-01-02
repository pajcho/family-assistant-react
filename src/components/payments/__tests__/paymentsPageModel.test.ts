import { describe, expect, it } from "vitest";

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
  });
});
