import { describe, expect, it } from "vitest";
import type {
  Expense,
  ExpenseCategory,
  Income,
  IncomeEntry,
  Payment,
  PaymentOverride,
} from "@/types/database";
import {
  computeMonthlyCycle,
  expenseLabels,
  isDetachedPaymentExpense,
  monthLabel,
  monthOf,
  monthRange,
  shiftMonth,
} from "../budget";
import { overrideKey } from "../payment";

/* ------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* ------------------------------------------------------------------------- */

function income(over: Partial<Income> = {}): Income {
  return {
    created_by_id: null,
    updated_by_id: null,
    id: "inc1",
    family_id: "fam",
    person_id: null,
    name: "Plata",
    amount: 100000,
    day_of_month: 1,
    is_recurring: true,
    active: true,
    created_at: "",
    updated_at: "",
    ...over,
  };
}

function incomeEntry(over: Partial<IncomeEntry> = {}): IncomeEntry {
  return {
    created_by_id: null,
    updated_by_id: null,
    id: "ie1",
    family_id: "fam",
    income_id: "inc1",
    person_id: null,
    name: "Plata",
    amount: 100000,
    month: "2026-07",
    received_on: "2026-07-05",
    note: null,
    is_one_time: false,
    created_at: "",
    updated_at: "",
    ...over,
  };
}

function expense(over: Partial<Expense> = {}): Expense {
  return {
    created_by_id: null,
    updated_by_id: null,
    id: "exp1",
    family_id: "fam",
    amount: 1000,
    currency: "RSD",
    original_amount: null,
    exchange_rate: null,
    spent_on: "2026-07-05",
    category_id: null,
    person_id: null,
    note: null,
    source: "manual",
    payment_id: null,
    payment_due_date: null,
    activity_id: null,
    event_id: null,
    birthday_id: null,
    merchant: null,
    receipt_url: null,
    receipt_id: null,
    receipt_checked_at: null,
    parent_expense_id: null,
    created_at: "",
    updated_at: "",
    ...over,
  };
}

function payment(over: Partial<Payment> = {}): Payment {
  return {
    created_by_id: null,
    updated_by_id: null,
    id: "pay1",
    family_id: "fam",
    name: "Kirija",
    description: null,
    amount: 50000,
    currency: "RSD",
    original_amount: null,
    exchange_rate: null,
    due_date: "2026-07-10",
    is_recurring: true,
    recurrence_period: "monthly",
    recurrence_interval: 1,
    remaining_occurrences: null,
    is_paid: false,
    is_paused: false,
    is_variable_amount: false,
    paid_date: null,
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

function category(over: Partial<ExpenseCategory> = {}): ExpenseCategory {
  return {
    created_by_id: null,
    updated_by_id: null,
    id: "cat1",
    family_id: "fam",
    name: "Namirnice",
    color: "#22c55e",
    icon: "cart",
    sort_order: 0,
    monthly_limit: null,
    created_at: "",
    updated_at: "",
    ...over,
  };
}

const NO_OVERRIDES = new Map<string, PaymentOverride>();

function base(over: Partial<Parameters<typeof computeMonthlyCycle>[0]> = {}) {
  return {
    month: "2026-07",
    currentMonth: "2026-07",
    incomes: [],
    incomeEntries: [],
    expenses: [],
    payments: [],
    paymentOverrides: NO_OVERRIDES,
    categories: [],
    ...over,
  };
}

/* ------------------------------------------------------------------------- */
/* month helpers                                                             */
/* ------------------------------------------------------------------------- */

describe("month helpers", () => {
  it("monthRange spans first..last day, leap-aware", () => {
    expect(monthRange("2026-07")).toEqual({ from: "2026-07-01", to: "2026-07-31" });
    expect(monthRange("2026-02")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(monthRange("2024-02")).toEqual({ from: "2024-02-01", to: "2024-02-29" });
  });

  it("shiftMonth crosses year boundaries", () => {
    expect(shiftMonth("2026-01", -1)).toBe("2025-12");
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(shiftMonth("2026-07", 0)).toBe("2026-07");
  });

  it("monthLabel + monthOf", () => {
    expect(monthLabel("2026-07")).toBe("Jul 2026");
    expect(monthOf("2026-07-15")).toBe("2026-07");
  });
});

/* ------------------------------------------------------------------------- */
/* isDetachedPaymentExpense                                                  */
/* ------------------------------------------------------------------------- */

describe("isDetachedPaymentExpense", () => {
  it("is true only for a payment row whose payment is gone", () => {
    // Deleting a payment nulls expenses.payment_id (ON DELETE SET NULL) and
    // leaves source='payment' behind - the row the UI must let members open.
    expect(isDetachedPaymentExpense(expense({ source: "payment", payment_id: null }))).toBe(true);
    expect(isDetachedPaymentExpense(expense({ source: "payment", payment_id: "p1" }))).toBe(false);
  });

  it("is false for rows that were never payment-sourced", () => {
    expect(isDetachedPaymentExpense(expense({ source: "manual", payment_id: null }))).toBe(false);
    expect(isDetachedPaymentExpense(expense({ source: "receipt", payment_id: null }))).toBe(false);
  });
});

/* ------------------------------------------------------------------------- */
/* expenseLabels                                                             */
/* ------------------------------------------------------------------------- */

describe("expenseLabels", () => {
  it("leads with the note - the only identifier the expense form offers", () => {
    // A row carrying both is a SCANNED receipt its owner also labeled; the
    // label is the deliberate half, the merchant comes off the fiscal QR.
    const labels = expenseLabels(
      expense({ source: "receipt", note: "Sveske i pribor", merchant: "Knjižara Delfi" }),
    );
    expect(labels).toEqual({
      title: "Sveske i pribor",
      titleFrom: "note",
      detail: "Knjižara Delfi",
    });
  });

  it("falls to the merchant, then the linked activity/event", () => {
    expect(expenseLabels(expense({ source: "receipt", merchant: "Maxi" }))).toEqual({
      title: "Maxi",
      titleFrom: "merchant",
      detail: null,
    });
    expect(expenseLabels(expense({ activity_id: "a1" }), { linkName: "Klavir" })).toEqual({
      title: "Klavir",
      titleFrom: "link",
      detail: null,
    });
    // Merchant wins over the link, and the link becomes the second line.
    expect(
      expenseLabels(expense({ source: "receipt", merchant: "Maxi" }), { linkName: "Klavir" }),
    ).toEqual({ title: "Maxi", titleFrom: "merchant", detail: "Klavir" });
  });

  it("titles a renamed merchant by its alias, keeping the receipt name as detail", () => {
    const receipt = expense({ source: "receipt", merchant: "STEFAN PRO 95" });
    expect(expenseLabels(receipt, { merchantAlias: "Market kod škole" })).toEqual({
      title: "Market kod škole",
      titleFrom: "alias",
      detail: "STEFAN PRO 95",
    });
    // The note still leads; the alias becomes the second line.
    expect(
      expenseLabels(
        { ...receipt, note: "Užina" },
        { merchantAlias: "Market kod škole", linkName: "Klavir" },
      ),
    ).toEqual({ title: "Užina", titleFrom: "note", detail: "Market kod škole" });
  });

  it("uses the category only where the caller passes one", () => {
    expect(expenseLabels(expense(), { categoryName: "Namirnice" })).toEqual({
      title: "Namirnice",
      titleFrom: "category",
      detail: null,
    });
    // The category drill-down passes none: there it would name every row alike.
    expect(expenseLabels(expense())).toEqual({
      title: "Trošak",
      titleFrom: "generic",
      detail: null,
    });
  });

  it("never puts the category on the second line", () => {
    // Lists that want the category render it themselves - returning it here
    // would print it twice on the ledger rows.
    expect(expenseLabels(expense({ note: "Pijaca" }), { categoryName: "Namirnice" }).detail).toBe(
      null,
    );
  });

  it("names payment rows by their frozen note, not a generic word", () => {
    // Generating an auto row copies the payment's name into `note` at that
    // moment; the generic label is only for a row that somehow has none.
    expect(expenseLabels(expense({ source: "payment", note: "Infostan" })).title).toBe("Infostan");
    expect(expenseLabels(expense({ source: "payment" })).title).toBe("Iz plaćanja");
    expect(expenseLabels(expense({ source: "receipt" })).title).toBe("Račun");
  });

  it("ignores whitespace-only fields", () => {
    expect(expenseLabels(expense({ source: "receipt", note: "   ", merchant: "Lidl" }))).toEqual({
      title: "Lidl",
      titleFrom: "merchant",
      detail: null,
    });
  });
});

/* ------------------------------------------------------------------------- */
/* computeMonthlyCycle                                                       */
/* ------------------------------------------------------------------------- */

describe("computeMonthlyCycle", () => {
  it("empty month with no income → hasIncome false, zeroed", () => {
    const c = computeMonthlyCycle(base());
    expect(c.hasIncome).toBe(false);
    expect(c.confirmedIncome).toBe(0);
    expect(c.expectedIncome).toBe(0);
    expect(c.totalSpent).toBe(0);
    expect(c.remaining).toBe(0);
    expect(c.projectedUnpaid).toBe(0);
    expect(c.projectedRemaining).toBe(0);
  });

  it("projects expected income from active sources (current month, unconfirmed)", () => {
    const c = computeMonthlyCycle(
      base({
        incomes: [
          income({ id: "a", amount: 100000 }),
          income({ id: "b", amount: 50000 }),
          income({ id: "c", amount: 999, active: false }),
        ],
      }),
    );
    expect(c.hasIncome).toBe(true);
    // Nothing confirmed yet → 0 confirmed; the two ACTIVE sources are expected.
    expect(c.confirmedIncome).toBe(0);
    expect(c.expectedIncome).toBe(150000);
    expect(c.projectedRemaining).toBe(150000);
  });

  it("confirmed income counts; a confirmed source is not also 'expected'", () => {
    const c = computeMonthlyCycle(
      base({
        incomes: [income({ id: "a", amount: 100000 }), income({ id: "b", amount: 50000 })],
        incomeEntries: [incomeEntry({ income_id: "a", amount: 95000 })],
      }),
    );
    expect(c.confirmedIncome).toBe(95000); // actual, not the 100000 source amount
    expect(c.expectedIncome).toBe(50000); // only source "b" still outstanding
    expect(c.projectedRemaining).toBe(145000);
  });

  it("one-off income (no source) counts toward confirmed income", () => {
    const c = computeMonthlyCycle(
      base({
        incomeEntries: [
          incomeEntry({ id: "bonus", income_id: null, is_one_time: true, amount: 20000 }),
        ],
      }),
    );
    expect(c.hasIncome).toBe(true);
    expect(c.confirmedIncome).toBe(20000);
    expect(c.expectedIncome).toBe(0);
  });

  it("past month is frozen - no expected projection, only what was confirmed", () => {
    const c = computeMonthlyCycle(
      base({
        month: "2026-05",
        currentMonth: "2026-07",
        // A source that exists TODAY must not leak into May's budget.
        incomes: [income({ id: "a", amount: 100000 })],
        incomeEntries: [
          incomeEntry({ id: "may", income_id: "a", amount: 88000, month: "2026-05" }),
        ],
      }),
    );
    expect(c.confirmedIncome).toBe(88000);
    expect(c.expectedIncome).toBe(0);
    expect(c.remaining).toBe(88000);
  });

  it("counts only expenses whose spent_on is in the month (boundaries)", () => {
    const c = computeMonthlyCycle(
      base({
        incomeEntries: [incomeEntry({ amount: 100000 })],
        expenses: [
          expense({ id: "in1", amount: 3000, spent_on: "2026-07-01" }),
          expense({ id: "in2", amount: 2000, spent_on: "2026-07-31" }),
          expense({ id: "out1", amount: 9999, spent_on: "2026-06-30" }),
          expense({ id: "out2", amount: 8888, spent_on: "2026-08-01" }),
        ],
      }),
    );
    expect(c.totalSpent).toBe(5000);
    expect(c.remaining).toBe(95000);
  });

  it("projects an unpaid monthly occurrence due this month", () => {
    const c = computeMonthlyCycle(
      base({
        incomeEntries: [incomeEntry({ amount: 200000 })],
        expenses: [expense({ amount: 30000, spent_on: "2026-07-05" })],
        payments: [payment({ amount: 50000, due_date: "2026-07-10" })],
      }),
    );
    // 200000 confirmed - 30000 spent = 170000 remaining; - 50000 unpaid = 120000.
    expect(c.totalSpent).toBe(30000);
    expect(c.remaining).toBe(170000);
    expect(c.projectedUnpaid).toBe(50000);
    expect(c.projectedRemaining).toBe(120000);
  });

  it("skips paid and paused payments from the projection", () => {
    const c = computeMonthlyCycle(
      base({
        incomeEntries: [incomeEntry({ amount: 100000 })],
        payments: [
          payment({
            id: "paid",
            is_paid: true,
            recurrence_period: "one-time",
            due_date: "2026-07-15",
          }),
          payment({ id: "paused", is_paused: true, due_date: "2026-07-20" }),
        ],
      }),
    );
    expect(c.projectedUnpaid).toBe(0);
    expect(c.projectedRemaining).toBe(100000);
  });

  it("counts multiple weekly occurrences within the month", () => {
    const c = computeMonthlyCycle(
      base({
        incomes: [income({ amount: 100000 })],
        payments: [
          payment({
            recurrence_period: "weekly",
            recurrence_interval: 1,
            amount: 1000,
            due_date: "2026-07-06", // Mondays: 6,13,20,27 → 4 occurrences
          }),
        ],
      }),
    );
    expect(c.projectedUnpaid).toBe(4000);
  });

  it("excludes a canceled occurrence via the override map", () => {
    const overrides = new Map<string, PaymentOverride>();
    overrides.set(overrideKey("pay1", "2026-07-10"), {
      id: "o1",
      payment_id: "pay1",
      family_id: "fam",
      occurrence_date: "2026-07-10",
      action: "cancel",
      override_date: null,
      reason: null,
      created_by_id: null,
      updated_by_id: null,
      via_client_id: null,
      created_at: "",
      updated_at: "",
    });
    const c = computeMonthlyCycle(
      base({
        incomes: [income({ amount: 100000 })],
        payments: [payment({ id: "pay1", amount: 50000, due_date: "2026-07-10" })],
        paymentOverrides: overrides,
      }),
    );
    expect(c.projectedUnpaid).toBe(0);
  });

  it("does not project an occurrence outside the month", () => {
    const c = computeMonthlyCycle(
      base({
        incomes: [income({ amount: 100000 })],
        // Monthly bill due in August - no July occurrence.
        payments: [payment({ amount: 50000, due_date: "2026-08-10" })],
      }),
    );
    expect(c.projectedUnpaid).toBe(0);
  });

  it("computes per-category spent / limit / pct", () => {
    const c = computeMonthlyCycle(
      base({
        incomes: [income({ amount: 100000 })],
        categories: [
          category({ id: "cat1", monthly_limit: 40000 }),
          category({ id: "cat2", monthly_limit: null }),
        ],
        expenses: [
          expense({ id: "e1", amount: 30000, spent_on: "2026-07-03", category_id: "cat1" }),
          expense({ id: "e2", amount: 5000, spent_on: "2026-07-04", category_id: "cat2" }),
        ],
      }),
    );
    const cat1 = c.perCategory.find((p) => p.categoryId === "cat1");
    const cat2 = c.perCategory.find((p) => p.categoryId === "cat2");
    expect(cat1).toMatchObject({ spent: 30000, limit: 40000, pct: 75 });
    expect(cat2).toMatchObject({ spent: 5000, limit: null, pct: 0 });
  });
});
