// supabase/functions/_shared/money.ts
//
// The payment occurrence walk and the monthly budget cycle, restated for Deno
// from src/utils/payment.ts (`expandPaymentOccurrences`, `isPaymentOverdue`)
// and src/utils/budget.ts (`computeMonthlyCycle`), plus the expense form's
// currency conversion (`convertToRsd`, src/utils/currency.ts). `mcp` answers
// an AI app's `get_agenda`, `list_payments` and `get_budget_month` with them,
// and pays, moves, skips and resumes a bill by them. Those numbers and dates
// have to match the Budget page and the agenda for the same month.
// `send-due-pushes` takes the date of a moved instalment from here.
// The two copies cannot import each other (different runtimes, no bundler on
// the edge), so `money.parity.test.ts` compares their output over a generated
// corpus.
//
// Pure: no date-fns (the client's date math is reproduced with UTC dates), no
// Supabase client and no Deno globals, so vitest runs it as is.

/** The fields the occurrence walk reads off a `payments` row. */
export interface PaymentSeries {
  id: string;
  due_date: string;
  due_anchor_day?: number | null;
  recurrence_period: string | null;
  recurrence_interval: number | null;
  remaining_occurrences: number | null;
}

/** A `payment_overrides` row: one occurrence cancelled, or moved to another day. */
export interface PaymentOverrideRow {
  payment_id: string;
  occurrence_date: string;
  action: "cancel" | "reschedule";
  override_date: string | null;
}

export interface PaymentOccurrence {
  /** The original projected due date this occurrence keys on (YYYY-MM-DD). */
  occurrenceDate: string;
  /** Where it actually falls: the reschedule `override_date` if moved, else `occurrenceDate`. */
  effectiveDate: string;
}

/** Override-map key: `${payment_id}|${occurrence_date}`, as in src/utils/payment.ts. */
export function paymentOverrideKey(paymentId: string, occurrenceDate: string): string {
  return `${paymentId}|${occurrenceDate}`;
}

export function paymentOverridesByKey(rows: PaymentOverrideRow[]): Map<string, PaymentOverrideRow> {
  return new Map(rows.map((o) => [paymentOverrideKey(o.payment_id, o.occurrence_date), o]));
}

/** How many occurrences a series still has, the live one included. */
function occurrencesLeft(payment: PaymentSeries): number {
  if (payment.recurrence_period !== "limited") return Number.POSITIVE_INFINITY;
  return Math.max(1, payment.remaining_occurrences ?? 1);
}

/** One step of the series' cadence from `date`, or null for a one-time payment. */
function stepOccurrence(payment: PaymentSeries, date: string): string | null {
  const interval = Math.max(1, payment.recurrence_interval ?? 1);
  const anchorDay = payment.due_anchor_day ?? dayOfMonth(payment.due_date);
  switch (payment.recurrence_period) {
    case "weekly":
      return addWeeks(date, interval);
    case "monthly":
      return addMonthAnchored(date, anchorDay, interval);
    case "limited":
      return addMonthAnchored(date, anchorDay); // monthly cadence; interval ignored
    default:
      return null;
  }
}

/**
 * Every occurrence date of a series from its live `due_date` up to and
 * including `to`, oldest first, with no overrides applied: weekly +N weeks,
 * monthly +N months (anchored), limited +1 month for `remaining_occurrences`,
 * one-time a single date. Mirrors `walkOccurrenceDates` in src/utils/payment.ts.
 */
function walkOccurrenceDates(payment: PaymentSeries, to: string): string[] {
  let remaining = occurrencesLeft(payment);
  const dates: string[] = [];
  let cur: string | null = payment.due_date;
  while (cur !== null && cur <= to && remaining > 0) {
    dates.push(cur);
    remaining -= 1;
    cur = stepOccurrence(payment, cur);
  }
  return dates;
}

/**
 * Where a payment's `due_date` goes once its live occurrence is paid, or null
 * when nothing is left and the payment closes. Mirrors
 * `nextPaymentOccurrenceDate` (src/utils/payment.ts), which the app pays with,
 * and is by construction the next date `expandPaymentOccurrences` already shows.
 */
export function nextDueDateAfterPaying(payment: PaymentSeries): string | null {
  return occurrencesLeft(payment) > 1 ? stepOccurrence(payment, payment.due_date) : null;
}

/**
 * Where a paused bill's `due_date` goes when it is resumed after that date has
 * passed: the same day of the current month, or its last one. Mirrors
 * `dueDateInCurrentMonth` in src/utils/date.ts.
 */
export function dueDateInMonthOf(today: string, dueDate: string): string {
  return addMonthAnchored(today, dayOfMonth(dueDate), 0);
}

/**
 * A payment's occurrences whose EFFECTIVE date lands within `[from, to]`
 * (inclusive): a `cancel` override drops one, a `reschedule` moves it. The live
 * one is looked at even when its own date is past `to`: it can be moved earlier.
 */
export function expandPaymentOccurrences(
  payment: PaymentSeries,
  from: string,
  to: string,
  overridesByKey: Map<string, PaymentOverrideRow>,
): PaymentOccurrence[] {
  const out: PaymentOccurrence[] = [];
  const dates = payment.due_date > to ? [payment.due_date] : walkOccurrenceDates(payment, to);
  for (const occurrenceDate of dates) {
    const ov = overridesByKey.get(paymentOverrideKey(payment.id, occurrenceDate));
    if (ov?.action === "cancel") continue;
    const effectiveDate =
      ov?.action === "reschedule" && ov.override_date ? ov.override_date : occurrenceDate;
    if (effectiveDate >= from && effectiveDate <= to) out.push({ occurrenceDate, effectiveDate });
  }
  return out;
}

/** The live occurrence's due date after a reschedule, as the app shows it. */
export function effectivePaymentDueDate(
  paymentId: string,
  dueDate: string,
  overridesByKey: Map<string, PaymentOverrideRow>,
): string {
  const ov = overridesByKey.get(paymentOverrideKey(paymentId, dueDate));
  return ov?.action === "reschedule" && ov.override_date ? ov.override_date : dueDate;
}

/**
 * Whether a payment's live occurrence is past due: unpaid, not paused, not
 * cancelled, and its effective due date is before `today`. Mirrors
 * `isPaymentOverdue` in src/utils/payment.ts.
 */
export function isPaymentOverdue(
  payment: { id: string; due_date: string; is_paid: boolean; is_paused: boolean },
  overridesByKey: Map<string, PaymentOverrideRow>,
  today: string,
): boolean {
  if (payment.is_paid || payment.is_paused) return false;
  if (overridesByKey.get(paymentOverrideKey(payment.id, payment.due_date))?.action === "cancel") {
    return false;
  }
  return effectivePaymentDueDate(payment.id, payment.due_date, overridesByKey) < today;
}

// --- the monthly budget cycle -------------------------------------------------

export interface BudgetIncome {
  id: string;
  amount: number;
  active: boolean;
}

export interface BudgetIncomeEntry {
  month: string;
  amount: number;
  income_id: string | null;
}

export interface BudgetExpense {
  spent_on: string;
  amount: number;
  category_id: string | null;
}

export interface BudgetPayment extends PaymentSeries {
  amount: number;
  is_paid: boolean;
  is_paused: boolean;
}

export interface BudgetCategory {
  id: string;
  monthly_limit: number | null;
}

export interface MonthlyCycleInput {
  month: string;
  /** Today's month "YYYY-MM". Expected income only projects for month >= this. */
  currentMonth: string;
  incomes: BudgetIncome[];
  incomeEntries: BudgetIncomeEntry[];
  expenses: BudgetExpense[];
  payments: BudgetPayment[];
  paymentOverrides: Map<string, PaymentOverrideRow>;
  categories: BudgetCategory[];
}

export interface CategoryCycle {
  categoryId: string;
  spent: number;
  limit: number | null;
  /** spent / limit as a percentage (0 when no positive limit). */
  pct: number;
}

export interface MonthlyCycle {
  hasIncome: boolean;
  confirmedIncome: number;
  totalSpent: number;
  remaining: number;
  expectedIncome: number;
  projectedUnpaid: number;
  projectedRemaining: number;
  perCategory: CategoryCycle[];
}

/**
 * The monthly budget cycle, exactly as the Budget page computes it (see the
 * long note on `computeMonthlyCycle` in src/utils/budget.ts): confirmed income
 * is the month's income entries, expected income the active sources not yet
 * confirmed (current and future months only), spent the month's expenses, and
 * projected unpaid the unpaid payment occurrences due in the month.
 */
export function computeMonthlyCycle(input: MonthlyCycleInput): MonthlyCycle {
  const { month, currentMonth, incomes, incomeEntries, expenses, payments, paymentOverrides } =
    input;
  const { from, to } = monthBounds(month);

  const monthEntries = incomeEntries.filter((e) => e.month === month);
  const confirmedIncome = monthEntries.reduce((sum, e) => sum + e.amount, 0);

  const activeSources = incomes.filter((i) => i.active);
  const confirmedSourceIds = new Set(
    monthEntries.filter((e) => e.income_id).map((e) => e.income_id as string),
  );
  const expectedIncome =
    month >= currentMonth
      ? activeSources
          .filter((i) => !confirmedSourceIds.has(i.id))
          .reduce((sum, i) => sum + i.amount, 0)
      : 0;

  const monthExpenses = expenses.filter((e) => e.spent_on.slice(0, 7) === month);
  const totalSpent = monthExpenses.reduce((sum, e) => sum + e.amount, 0);

  let projectedUnpaid = 0;
  for (const payment of payments) {
    if (payment.is_paid || payment.is_paused) continue;
    const occurrences = expandPaymentOccurrences(payment, from, to, paymentOverrides);
    projectedUnpaid += occurrences.length * payment.amount;
  }

  const remaining = confirmedIncome - totalSpent;
  const projectedRemaining = confirmedIncome + expectedIncome - totalSpent - projectedUnpaid;

  const spentByCategory = new Map<string, number>();
  for (const e of monthExpenses) {
    if (!e.category_id) continue;
    spentByCategory.set(e.category_id, (spentByCategory.get(e.category_id) ?? 0) + e.amount);
  }
  const perCategory: CategoryCycle[] = input.categories.map((c) => {
    const spent = spentByCategory.get(c.id) ?? 0;
    const limit = c.monthly_limit;
    const pct = limit && limit > 0 ? (spent / limit) * 100 : 0;
    return { categoryId: c.id, spent, limit, pct };
  });

  return {
    hasIncome: incomes.length > 0 || confirmedIncome > 0,
    confirmedIncome,
    totalSpent,
    remaining,
    expectedIncome,
    projectedUnpaid,
    projectedRemaining,
    perCategory,
  };
}

/**
 * A foreign amount in RSD at `rate`, rounded to the para, as the expense form
 * converts it (`convertToRsd` in src/utils/currency.ts). EPSILON keeps a float
 * artifact like 5868.755 from rounding down to 5868.75. `mcp` uses it for
 * every foreign amount it writes (`moneyColumns`), so what an AI app saves has
 * the same RSD amount the app would store.
 */
export function convertToRsd(amount: number, rate: number): number {
  return Math.round((amount * rate + Number.EPSILON) * 100) / 100;
}

// --- date math (UTC, so the result never depends on the runtime's time zone) ---

/** Inclusive first and last day of a "YYYY-MM" month. */
export function monthBounds(month: string): { from: string; to: string } {
  const [year, monthNumber] = month.split("-").map(Number);
  const last = daysInMonth(year, monthNumber - 1);
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, "0")}` };
}

export function dayOfMonth(date: string): number {
  return Number(date.slice(8, 10));
}

/**
 * Next monthly occurrence, anchored: the month comes from `date`, the day is
 * `min(anchorDay, last day of that month)`, so a 31st never becomes a 28th for
 * good. An anchor outside 1-31 falls back to the day of `date`. Mirrors
 * `addMonthAnchored` in src/utils/date.ts.
 */
export function addMonthAnchored(
  date: string,
  anchorDay: number | null | undefined,
  count = 1,
): string {
  const [year, month] = date.split("-").map(Number);
  const target = new Date(Date.UTC(year, month - 1 + count, 1));
  const targetYear = target.getUTCFullYear();
  const targetMonth = target.getUTCMonth();
  const anchor =
    anchorDay != null && Number.isInteger(anchorDay) && anchorDay >= 1 && anchorDay <= 31
      ? anchorDay
      : dayOfMonth(date);
  const day = Math.min(anchor, daysInMonth(targetYear, targetMonth));
  return `${targetYear}-${String(targetMonth + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function addWeeks(date: string, count = 1): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 7 * count);
  return d.toISOString().slice(0, 10);
}

/** Days in a month; `monthIndex` is 0-11. */
function daysInMonth(year: number, monthIndex: number): number {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}
