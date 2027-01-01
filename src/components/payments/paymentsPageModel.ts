import type {
  HistoryRowItem,
  PaymentListItemUnion,
  PaymentRowItem,
  UpcomingRowItem,
} from "@/components/payments/paymentRowTypes";
import type { Payment, PaymentHistory, PaymentOverride } from "@/types/database";
import { currentMonthYYYYMM } from "@/utils/date";
import {
  effectivePaymentDueDate,
  isPaymentOverdue,
  overrideKey,
  paymentOccurrencesInMonth,
} from "@/utils/payment";

/**
 * What the payments page shows, as plain data: the late bills on top
 * (`computeOverdueList`), the totals of the month's summary card
 * (`computeSummary`) and the rows of the month's list (`computeCombinedList`).
 * The last two read the same bills, history and overrides, and have to agree
 * with each other.
 *
 * Pure, and free of any import chain reaching `lib/supabase` - CI has no
 * Supabase env.
 */

/**
 * Whether history already holds the last instalment of a limited bill. Paying
 * or skipping it closes the bill in place (`is_paid`, same `due_date`) and adds
 * a history entry as well, so a month view has to pick one of the two. It uses
 * the entry, which knows the date the instalment was moved to, the amount
 * really paid, and whether it was skipped.
 *
 * Closing leaves the same `paid_date` on both (null for a skip), which is how
 * they are matched. Without a match the bill's own row stays: the bill was
 * closed before history existed, or an undo in an older version of the app
 * stopped half way, with the entry already gone and the bill not yet reopened.
 */
function isClosedInHistory(payment: Payment, history: readonly PaymentHistory[]): boolean {
  return (
    payment.recurrence_period === "limited" &&
    payment.is_paid &&
    history.some((e) => e.payment_id === payment.id && e.paid_date === payment.paid_date)
  );
}

/**
 * The row of a bill's live instalment, drawn on the date it was moved to if it
 * was moved. Display only: the bill and paying it are untouched.
 */
export function livePaymentRow(
  payment: Payment,
  overridesByKey: Map<string, PaymentOverride>,
): PaymentRowItem {
  return {
    ...payment,
    type: "payment",
    occurrenceDate: payment.due_date,
    override: overridesByKey.get(overrideKey(payment.id, payment.due_date)) ?? null,
    due_date: effectivePaymentDueDate(payment.id, payment.due_date, overridesByKey),
  };
}

/* --- Late bills ----------------------------------------------------------- */

/**
 * The late bills, longest waiting first. The current month has those of every
 * month: a bill nobody paid in December is still owed on January 1, and the
 * banner on Danas that counts it leads here. Any other month has only its own.
 *
 * Late is `isPaymentOverdue`, as on Danas and in the calendar, so all three
 * name the same bills.
 */
export function computeOverdueList({
  payments,
  selectedMonth,
  overridesByKey,
  today,
}: {
  payments: Payment[];
  selectedMonth: string;
  overridesByKey: Map<string, PaymentOverride>;
  /** YYYY-MM-DD */
  today: string;
}): PaymentRowItem[] {
  const hasEveryMonth = selectedMonth === "all" || selectedMonth === today.slice(0, 7);
  return payments
    .filter((p) => hasEveryMonth || p.due_date.startsWith(selectedMonth))
    .filter((p) => isPaymentOverdue(p, overridesByKey, today))
    .map((p) => livePaymentRow(p, overridesByKey))
    .sort((a, b) => a.due_date.localeCompare(b.due_date));
}

/* --- Summary computation -------------------------------------------------- */

type Summary =
  | { type: "all"; total: number }
  | { type: "month"; unpaidTotal: number; paidTotal: number };

export function computeSummary({
  payments,
  history,
  selectedMonth,
  overridesByKey,
}: {
  payments: Payment[];
  history: readonly PaymentHistory[];
  selectedMonth: string;
  overridesByKey: Map<string, PaymentOverride>;
}): Summary {
  const isCanceled = (paymentId: string, date: string) =>
    overridesByKey.get(overrideKey(paymentId, date))?.action === "cancel";

  if (selectedMonth === "all") {
    const total = payments
      .filter((p) => !p.is_paid && !p.is_paused && !isCanceled(p.id, p.due_date))
      .reduce((sum, p) => sum + p.amount, 0);
    return { type: "all", total };
  }

  const currentMonth = currentMonthYYYYMM();
  let unpaidTotal = 0;
  let paidTotal = 0;

  // Payments for this month (real rows). Paused and canceled (soft-cancel
  // override, one-time) occurrences are treated as resolved - they don't enter
  // either total. A bill closed in history is counted by its entry below.
  for (const payment of payments) {
    if (!payment.due_date.startsWith(selectedMonth)) continue;
    if (isClosedInHistory(payment, history)) continue;
    if (payment.is_paused) continue;
    if (isCanceled(payment.id, payment.due_date)) continue;
    if (payment.is_paid) paidTotal += payment.amount;
    else unpaidTotal += payment.amount;
  }

  // History entries for this month (skip one-time due in this month -
  // already in payment count). Canceled (skipped) occurrences were never paid,
  // so they don't count as paid.
  const oneTimePaymentIdsInMonth = new Set(
    payments
      .filter((p) => p.recurrence_period === "one-time" && p.due_date.startsWith(selectedMonth))
      .map((p) => p.id),
  );
  for (const entry of history) {
    if (!entry.due_date.startsWith(selectedMonth)) continue;
    if (entry.status === "canceled") continue;
    if (oneTimePaymentIdsInMonth.has(entry.payment_id)) continue;
    paidTotal += entry.amount;
  }

  // Include upcoming amounts for this month in unpaid total (same logic as combinedList)
  if (selectedMonth >= currentMonth) {
    const paymentIdsWithHistoryInMonth = new Set(
      history.filter((e) => e.due_date.startsWith(selectedMonth)).map((e) => e.payment_id),
    );
    const paidDatesByPayment = new Map<string, Set<string>>();
    for (const entry of history) {
      if (!entry.due_date.startsWith(selectedMonth)) continue;
      let set = paidDatesByPayment.get(entry.payment_id);
      if (!set) {
        set = new Set<string>();
        paidDatesByPayment.set(entry.payment_id, set);
      }
      set.add(entry.due_date);
    }
    for (const payment of payments) {
      if (payment.is_paid || payment.is_paused) continue;
      const hasRealRow = payment.due_date.startsWith(selectedMonth);
      // Which instalments this series has in this month - the same walk the
      // agenda and the budget projection use, so the totals can't disagree
      // with what those surfaces show.
      const occurrences = paymentOccurrencesInMonth(payment, selectedMonth, overridesByKey);

      if (payment.recurrence_period === "weekly") {
        const paidDates = paidDatesByPayment.get(payment.id) ?? new Set<string>();
        for (const { occurrenceDate } of occurrences) {
          if (occurrenceDate === payment.due_date) continue;
          if (paidDates.has(occurrenceDate)) continue;
          unpaidTotal += payment.amount;
        }
        continue;
      }

      if (paymentIdsWithHistoryInMonth.has(payment.id)) continue;
      // monthly / limited fire at most once a month; one-time has no upcoming
      // amount beyond its own real row.
      if (
        (payment.recurrence_period === "monthly" || payment.recurrence_period === "limited") &&
        !hasRealRow &&
        occurrences.length > 0
      ) {
        unpaidTotal += payment.amount;
      }
    }
  }

  return { type: "month", unpaidTotal, paidTotal };
}

/* --- Combined list computation -------------------------------------------- */

export function computeCombinedList({
  payments,
  history,
  selectedMonth,
  overridesByKey,
}: {
  payments: Payment[];
  history: readonly PaymentHistory[];
  selectedMonth: string;
  overridesByKey: Map<string, PaymentOverride>;
}): PaymentListItemUnion[] {
  const items: PaymentListItemUnion[] = [];
  const currentMonth = currentMonthYYYYMM();
  const paymentNameMap = new Map<string, string>();
  for (const p of payments) paymentNameMap.set(p.id, p.name);

  // 1. Payments (real rows: due in this month, or all when "Sva"). A month
  //    leaves out a bill closed in history: its entry is one of the rows in
  //    step 2.
  for (const payment of payments) {
    if (selectedMonth !== "all") {
      if (!payment.due_date.startsWith(selectedMonth)) continue;
      if (isClosedInHistory(payment, history)) continue;
    }
    items.push(livePaymentRow(payment, overridesByKey));
  }

  // 2. History + upcoming only when filtering by month
  if (selectedMonth !== "all") {
    // One-time payments due in this month - already shown above as payment rows.
    // Their history entries should NOT also appear (dedupe).
    const oneTimePaymentIdsInMonth = new Set(
      payments
        .filter((p) => p.recurrence_period === "one-time" && p.due_date.startsWith(selectedMonth))
        .map((p) => p.id),
    );

    // Find the latest history entry per payment (only its row gets the Undo button)
    const lastHistoryByPayment = new Map<string, { id: string; created_at: string }>();
    for (const entry of history) {
      const existing = lastHistoryByPayment.get(entry.payment_id);
      if (!existing || entry.created_at > existing.created_at) {
        lastHistoryByPayment.set(entry.payment_id, {
          id: entry.id,
          created_at: entry.created_at,
        });
      }
    }

    for (const entry of history) {
      if (!entry.due_date.startsWith(selectedMonth)) continue;
      if (oneTimePaymentIdsInMonth.has(entry.payment_id)) continue;
      const historyItem: HistoryRowItem = {
        type: "history",
        id: entry.id,
        payment_id: entry.payment_id,
        // Snapshot name from the occurrence (frozen at pay/cancel time), falling
        // back to the live payment name for pre-migration rows.
        name: entry.name ?? paymentNameMap.get(entry.payment_id) ?? "Nepoznato plaćanje",
        amount: entry.amount,
        currency: entry.currency,
        original_amount: entry.original_amount,
        due_date: entry.due_date,
        paid_date: entry.paid_date,
        status: entry.status,
        note: entry.note,
        isLast: lastHistoryByPayment.get(entry.payment_id)?.id === entry.id,
      };
      items.push(historyItem);
    }

    // 3. Synthetic upcoming rows for current/future months.
    //    Skip if that month's instance was already paid (history entry exists).
    if (selectedMonth >= currentMonth) {
      const paymentIdsWithHistoryInMonth = new Set(
        history.filter((e) => e.due_date.startsWith(selectedMonth)).map((e) => e.payment_id),
      );
      const paidDatesByPayment = new Map<string, Set<string>>();
      for (const entry of history) {
        if (!entry.due_date.startsWith(selectedMonth)) continue;
        let set = paidDatesByPayment.get(entry.payment_id);
        if (!set) {
          set = new Set<string>();
          paidDatesByPayment.set(entry.payment_id, set);
        }
        set.add(entry.due_date);
      }
      for (const payment of payments) {
        if (payment.is_paid || payment.is_paused) continue;
        const period = payment.recurrence_period;
        const hasRealRow = payment.due_date.startsWith(selectedMonth);
        const interval = Math.max(1, payment.recurrence_interval ?? 1);
        // One shared occurrence walk for every period - the dates here are the
        // dates the agenda, the budget and the "busy days" dots use, so an
        // override saved from this page is found by all of them.
        const occurrences = paymentOccurrencesInMonth(payment, selectedMonth, overridesByKey);

        if (period === "weekly") {
          // Weekly can fire multiple times in the same month - emit one
          // upcoming row per occurrence that ISN'T the live row and ISN'T
          // already a history row.
          const paidDates = paidDatesByPayment.get(payment.id) ?? new Set<string>();
          for (const { occurrenceDate, effectiveDate } of occurrences) {
            if (occurrenceDate === payment.due_date) continue;
            if (paidDates.has(occurrenceDate)) continue;
            const override = overridesByKey.get(overrideKey(payment.id, occurrenceDate)) ?? null;
            const upcoming: UpcomingRowItem = {
              type: "upcoming",
              id: `upcoming-${payment.id}-${occurrenceDate}`,
              paymentId: payment.id,
              name: payment.name,
              amount: payment.amount,
              currency: payment.currency,
              original_amount: payment.original_amount,
              due_date: effectiveDate,
              occurrenceDate,
              override,
              description: payment.description,
              recurrence_period: payment.recurrence_period,
              recurrence_interval: interval,
              remaining_occurrences: payment.remaining_occurrences,
            };
            items.push(upcoming);
          }
          continue;
        }

        if (paymentIdsWithHistoryInMonth.has(payment.id)) continue;

        // monthly / limited fire at most once a month, and the live row (the
        // one at payment.due_date) is already drawn above - hence !hasRealRow.
        // one-time: no upcoming rows, only real row in due month.
        if (period === "monthly" || period === "limited") {
          const occurrence = hasRealRow ? null : (occurrences[0] ?? null);
          if (occurrence) {
            const { occurrenceDate, effectiveDate } = occurrence;
            const override = overridesByKey.get(overrideKey(payment.id, occurrenceDate)) ?? null;
            const upcoming: UpcomingRowItem = {
              type: "upcoming",
              id: `upcoming-${payment.id}-${selectedMonth}`,
              paymentId: payment.id,
              name: payment.name,
              amount: payment.amount,
              currency: payment.currency,
              original_amount: payment.original_amount,
              due_date: effectiveDate,
              occurrenceDate,
              override,
              description: payment.description,
              recurrence_period: payment.recurrence_period,
              recurrence_interval: interval,
              remaining_occurrences: payment.remaining_occurrences,
            };
            items.push(upcoming);
          }
        }
      }
    }
  }

  items.sort((a, b) => a.due_date.localeCompare(b.due_date));
  return items;
}
