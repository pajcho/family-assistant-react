import { afterEach, describe, expect, it, vi } from "vitest";

import {
  computeMonthlyCycle as cycleServer,
  convertToRsd as convertServer,
  dueDateInMonthOf,
  expandPaymentOccurrences as expandServer,
  isPaymentOverdue as overdueServer,
  monthBounds as boundsServer,
  nextDueDateAfterPaying,
  type BudgetPayment,
  type PaymentOverrideRow,
} from "./money.ts";
import { computeMonthlyCycle as cycleClient, monthRange as boundsClient } from "@/utils/budget";
import { convertToRsd as convertClient } from "@/utils/currency";
import { dueDateInCurrentMonth } from "@/utils/date";
import {
  expandPaymentOccurrences as expandClient,
  isPaymentOverdue as overdueClient,
  nextPaymentOccurrenceDate,
} from "@/utils/payment";
import type {
  Expense,
  ExpenseCategory,
  Income,
  IncomeEntry,
  Payment,
  PaymentOverride,
} from "@/types/database";

/**
 * The payment walk and the monthly cycle exist twice: in src/utils for the app
 * and in _shared/money.ts for `mcp`, which answers an AI app's agenda and
 * budget questions. A member who asks their AI app "how much is left this
 * month" and then opens the Budget page must see the same number, so this
 * compares OUTPUT over a generated corpus, the way expandTask.parity.test.ts
 * does for tasks. The currency conversion is here for the same reason: an
 * expense an AI app adds must store the RSD amount the expense form would.
 */

/** Deterministic LCG - a seeded corpus fails reproducibly, unlike Math.random. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function pick<T>(rand: () => number, items: readonly T[]): T {
  return items[Math.floor(rand() * items.length)];
}

function isoDay(offsetDays: number): string {
  const d = new Date(Date.UTC(2026, 11, 20));
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

const PERIODS = ["one-time", "weekly", "monthly", "limited", null] as const;

/** One generated payment, as a row both halves accept. */
function makePayment(rand: () => number, index: number): Payment & BudgetPayment {
  const period = pick(rand, PERIODS);
  // Month ends on purpose: an anchor of 29-31 is where the anchored step and a
  // naive "+1 month" part company.
  const anchor =
    rand() < 0.3 ? pick(rand, [29, 30, 31]) : rand() < 0.5 ? null : 1 + Math.floor(rand() * 28);
  const dueDate = isoDay(Math.floor(rand() * 500) - 250);
  return {
    id: `payment-${index}`,
    family_id: "family",
    name: `Payment ${index}`,
    description: null,
    amount: 100 + Math.floor(rand() * 20000),
    currency: "RSD",
    original_amount: null,
    exchange_rate: null,
    due_date: dueDate,
    due_anchor_day: anchor,
    is_recurring: period !== "one-time" && period !== null,
    recurrence_period: period,
    recurrence_interval: 1 + Math.floor(rand() * 4),
    remaining_occurrences: period === "limited" ? Math.floor(rand() * 7) : null,
    is_paid: rand() < 0.15,
    is_paused: rand() < 0.1,
    is_variable_amount: false,
    paid_date: null,
    remind_days_before: null,
    activity_id: null,
    event_id: null,
    birthday_id: null,
    category_id: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  } as Payment & BudgetPayment;
}

/** Overrides on some of a payment's real occurrence dates: cancels and moves. */
function makeOverrides(rand: () => number, payment: Payment): PaymentOverride[] {
  const dates = expandClient(payment, "2000-01-01", isoDay(400), new Map()).map(
    (o) => o.occurrenceDate,
  );
  const out: PaymentOverride[] = [];
  for (const date of dates) {
    if (rand() > 0.2) continue;
    const cancel = rand() < 0.5;
    out.push({
      id: `${payment.id}-${date}`,
      payment_id: payment.id,
      family_id: "family",
      occurrence_date: date,
      action: cancel ? "cancel" : "reschedule",
      override_date: cancel ? null : isoDay(Math.floor(rand() * 600) - 300),
      reason: null,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    } as PaymentOverride);
  }
  return out;
}

function corpus(seed: number, size: number) {
  const rand = lcg(seed);
  const payments = Array.from({ length: size }, (_, i) => makePayment(rand, i));
  const overrides = payments.flatMap((p) => makeOverrides(rand, p));
  const clientMap = new Map(overrides.map((o) => [`${o.payment_id}|${o.occurrence_date}`, o]));
  const serverMap = new Map<string, PaymentOverrideRow>(
    overrides.map((o) => [`${o.payment_id}|${o.occurrence_date}`, o as PaymentOverrideRow]),
  );
  return { rand, payments, clientMap, serverMap };
}

describe("payment walk parity (_shared/money.ts vs src/utils/payment.ts)", () => {
  it("expands every generated series to the same occurrences in random windows", () => {
    const { rand, payments, clientMap, serverMap } = corpus(19, 400);
    let compared = 0;
    for (const payment of payments) {
      for (let w = 0; w < 4; w++) {
        const from = isoDay(Math.floor(rand() * 600) - 300);
        const to = isoDay(Math.floor(rand() * 600) - 300 + Math.floor(rand() * 120));
        const client = expandClient(payment, from, to, clientMap);
        const server = expandServer(payment, from, to, serverMap);
        expect(server).toEqual(client);
        compared += client.length;
      }
    }
    // A corpus that never produced an occurrence would pass vacuously.
    expect(compared).toBeGreaterThan(500);
  });

  it("agrees on which payments are overdue", () => {
    const { payments, clientMap, serverMap } = corpus(7, 300);
    for (const today of [isoDay(-100), isoDay(0), isoDay(45)]) {
      for (const payment of payments) {
        expect(overdueServer(payment, serverMap, today)).toBe(
          overdueClient(payment, clientMap, today),
        );
      }
    }
  });

  it("moves a paid bill to the next date the app already shows, or closes it", () => {
    const { payments } = corpus(37, 400);
    let moved = 0;
    let closed = 0;
    for (const payment of payments) {
      // Far enough for a second occurrence at the longest interval of the corpus.
      const until = isoDay(500);
      const upcoming = expandClient(payment, payment.due_date, until, new Map());
      const next = nextDueDateAfterPaying(payment);
      expect(next).toBe(upcoming[1]?.occurrenceDate ?? null);
      expect(nextPaymentOccurrenceDate(payment)).toBe(next);
      if (next) moved += 1;
      else closed += 1;
    }
    expect(moved).toBeGreaterThan(100);
    expect(closed).toBeGreaterThan(100);
  });

  describe("resuming a paused bill", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("puts it on the same day of the current month", () => {
      vi.useFakeTimers();
      for (const today of ["2026-12-24", "2027-02-03", "2028-02-29"]) {
        vi.setSystemTime(new Date(`${today}T12:00:00`));
        for (const due of ["2026-01-31", "2026-08-30", "2026-10-29", "2026-11-05"]) {
          expect(dueDateInMonthOf(today, due)).toBe(dueDateInCurrentMonth(due));
        }
      }
    });
  });

  it("puts month bounds on the same days, leap years included", () => {
    for (const month of ["2024-02", "2026-02", "2026-04", "2026-12", "2027-01"]) {
      expect(boundsServer(month)).toEqual(boundsClient(month));
    }
  });
});

describe("monthly cycle parity (_shared/money.ts vs src/utils/budget.ts)", () => {
  it("computes the same cycle for generated families and months", () => {
    for (let seed = 1; seed <= 12; seed++) {
      const { rand, payments, clientMap, serverMap } = corpus(100 + seed, 40);
      const categories: ExpenseCategory[] = Array.from({ length: 5 }, (_, i) => ({
        id: `category-${i}`,
        monthly_limit: rand() < 0.3 ? null : Math.floor(rand() * 60000),
      })) as ExpenseCategory[];
      const incomes: Income[] = Array.from({ length: Math.floor(rand() * 3) }, (_, i) => ({
        id: `income-${i}`,
        amount: Math.floor(rand() * 200000),
        active: rand() < 0.8,
      })) as Income[];
      const months = ["2026-10", "2026-11", "2026-12", "2027-01", "2027-02"];
      const incomeEntries: IncomeEntry[] = months.flatMap((month) =>
        incomes
          .filter(() => rand() < 0.5)
          .map((income) => ({ month, amount: income.amount, income_id: income.id })),
      ) as IncomeEntry[];
      const expenses: Expense[] = Array.from({ length: 120 }, () => ({
        spent_on: isoDay(Math.floor(rand() * 150) - 75),
        amount: Math.floor(rand() * 15000),
        category_id: rand() < 0.2 ? null : pick(rand, categories).id,
      })) as Expense[];

      for (const month of months) {
        const client = cycleClient({
          month,
          currentMonth: "2026-12",
          incomes,
          incomeEntries,
          expenses,
          payments,
          paymentOverrides: clientMap,
          categories,
        });
        const server = cycleServer({
          month,
          currentMonth: "2026-12",
          incomes,
          incomeEntries,
          expenses,
          payments,
          paymentOverrides: serverMap,
          categories,
        });
        expect(server).toEqual(client);
      }
    }
  });
});

describe("currency conversion parity (_shared/money.ts vs src/utils/currency.ts)", () => {
  it("converts generated amounts and rates to the same RSD amount", () => {
    const rand = lcg(7);
    for (let i = 0; i < 2000; i++) {
      // Amounts as a member types them (up to 2 decimals), rates as NBS
      // publishes them (exchange-rate keeps 6 decimals).
      const amount = Math.round(rand() * 500000) / 100;
      const rate = Math.round((80 + rand() * 60) * 1e6) / 1e6;
      expect(convertServer(amount, rate)).toBe(convertClient(amount, rate));
    }
    // The case the EPSILON is there for.
    expect(convertServer(50, 117.3751)).toBe(convertClient(50, 117.3751));
  });
});
