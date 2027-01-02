import type { Payment, PaymentOverride, RecurrencePeriod } from "@/types/database";
import { addMonthAnchored, addWeek, dayOfMonth, formatDate, monthBounds } from "@/utils/date";

/**
 * Short label for a payment's recurrence - used in list rows, dashboard cards,
 * and the detail popup. Returns the natural Serbian (Latin) phrasing based on
 * the period + interval combination.
 *
 *   one-time              → "Jednokratno"
 *   limited               -> "Ograničeno"
 *   weekly, interval=1    → "Nedeljno"
 *   weekly, interval=2..4 -> "Svake 2 nedelje" / "Svake 3 nedelje" / ...
 *   monthly, interval=1   -> "Mesečno"
 *   monthly, interval=2-4 -> "Svaka 2 meseca" / "Svaka 3 meseca" / "Svaka 4 meseca"
 *   monthly, interval=5+  → "Svakih 6 meseci" / "Svakih 12 meseci" / …
 *
 * The 2-4 vs 5+ split for months follows Serbian paucal grammar: `dva/tri/četiri
 * meseca` (paucal) vs `pet meseci` (plural genitive). Weeks (nedelja, feminine)
 * use `nedelje` for all paucal values, which is what speakers actually say.
 */
export function recurrenceLabel(period: RecurrencePeriod | null, interval: number = 1): string {
  if (period === "one-time" || period == null) return "Jednokratno";
  if (period === "limited") return "Ograničeno";
  const n = Math.max(1, Math.floor(interval));

  if (period === "weekly") {
    if (n === 1) return "Nedeljno";
    return `Svake ${n} nedelje`;
  }

  if (period === "monthly") {
    if (n === 1) return "Mesečno";
    if (n >= 2 && n <= 4) return `Svaka ${n} meseca`;
    return `Svakih ${n} meseci`;
  }

  return "Jednokratno";
}

/**
 * The date the series advances to after the current occurrence is resolved
 * (paid or canceled) - i.e. when the NEXT payment comes due: monthly →
 * +N months, weekly → +N weeks, limited → +1 month (null on the last
 * instalment). One-time payments have no next occurrence (null).
 *
 * `useMarkPaymentPaid` and `useCancelPaymentOccurrence` move the bill to it. Also
 * used for the cancel-dialog copy and to cap the reschedule date picker (you
 * shouldn't move the current occurrence past the next one).
 */
export function nextPaymentOccurrenceDate(
  payment: Pick<
    Payment,
    | "due_date"
    | "due_anchor_day"
    | "recurrence_period"
    | "recurrence_interval"
    | "remaining_occurrences"
  >,
): string | null {
  const period = payment.recurrence_period;
  const interval = Math.max(1, payment.recurrence_interval ?? 1);
  // Stepping from the anchor, not from the previous result: otherwise a bill due
  // on the 31st lands on the 28th in its first February and stays there.
  const anchorDay = payment.due_anchor_day ?? dayOfMonth(payment.due_date);
  if (period === "weekly") return addWeek(payment.due_date, interval);
  if (period === "monthly") return addMonthAnchored(payment.due_date, anchorDay, interval);
  if (period === "limited") {
    return (payment.remaining_occurrences ?? 0) > 1
      ? addMonthAnchored(payment.due_date, anchorDay)
      : null;
  }
  return null;
}

export type PaymentCancelCopy = {
  title: string;
  message: string;
  placeholder: string;
};

/**
 * Type-aware copy for the "cancel this occurrence" dialog. A one-time payment
 * reads as a plain cancel; a recurring one explains that the current occurrence
 * is skipped and names the date the next one comes due - computed the same way
 * mark-paid / cancel advance the series (monthly→+N months, weekly→+N weeks,
 * limited→+1 month unless it's the last). The placeholder matches the cadence.
 */
export function paymentCancelCopy(
  payment: Pick<
    Payment,
    "name" | "due_date" | "recurrence_period" | "recurrence_interval" | "remaining_occurrences"
  >,
): PaymentCancelCopy {
  const name = payment.name;
  const period = payment.recurrence_period;

  if (period === "one-time" || period == null) {
    return {
      title: "Otkaži plaćanje",
      message: `Otkazati plaćanje „${name}"? Neće se više prikazivati kao dospelo, ali možeš ga vratiti kasnije.`,
      placeholder: "npr. više nije potrebno",
    };
  }

  const nextDate = nextPaymentOccurrenceDate(payment);
  const placeholder =
    period === "weekly"
      ? "npr. preskačemo ovu nedelju"
      : period === "monthly"
        ? "npr. preskačemo ovaj mesec"
        : "npr. preskačemo ovu ratu";

  const message = nextDate
    ? `Otkazati ovu uplatu za „${name}"? Trenutno plaćanje se otkazuje, a sledeće dospeva ${formatDate(nextDate)}. Možeš ga vratiti kasnije.`
    : `Otkazati poslednju uplatu za „${name}"? Možeš je vratiti kasnije.`;

  return { title: "Otkaži ratu", message, placeholder };
}

/* ------------------------------------------------------------------------- */
/* Per-occurrence overrides - pure helpers                                   */
/*                                                                           */
/* Live next to the recurrence math (and free of React / Supabase) so the    */
/* unified `useAgenda` projection - and its unit tests - can read overrides   */
/* without dragging the `usePaymentOverrides` hook's Supabase client into a   */
/* non-React context. Re-exported from `@/hooks/usePaymentOverrides` for the  */
/* existing call sites.                                                       */
/* ------------------------------------------------------------------------- */

/** Override-map key: `${payment_id}|${occurrence_date}`. */
export function overrideKey(paymentId: string, occurrenceDate: string): string {
  return `${paymentId}|${occurrenceDate}`;
}

/**
 * The effective due date of a payment occurrence - the reschedule
 * `override_date` when moved, otherwise the original `dueDate`. Use this
 * wherever the UI decides "is it due today / soon" so a moved payment shows on
 * its new date.
 */
export function effectivePaymentDueDate(
  paymentId: string,
  dueDate: string,
  byKey: Map<string, PaymentOverride>,
): string {
  const ov = byKey.get(overrideKey(paymentId, dueDate));
  return ov?.action === "reschedule" && ov.override_date ? ov.override_date : dueDate;
}

/** True when the given occurrence has a cancel override. */
export function isPaymentOccurrenceCanceled(
  paymentId: string,
  dueDate: string,
  byKey: Map<string, PaymentOverride>,
): boolean {
  return byKey.get(overrideKey(paymentId, dueDate))?.action === "cancel";
}

/**
 * Whether a payment's CURRENT live occurrence is past due - unpaid, unpaused,
 * not canceled, and its effective due date is before `today` (YYYY-MM-DD).
 *
 * The live occurrence keys on `payment.due_date`, which advances as instalments
 * are paid/canceled, so an unpaid payment whose anchor already slipped into the
 * past is overdue. Reschedules move the effective date (a payment pushed to the
 * future is no longer overdue). Drives the dashboard's overdue section and the
 * late bills on top of the payments page - past events/activities are NOT
 * overdue, they simply happened.
 */
export function isPaymentOverdue(
  payment: Pick<Payment, "id" | "due_date" | "is_paid" | "is_paused">,
  byKey: Map<string, PaymentOverride>,
  today: string,
): boolean {
  if (payment.is_paid || payment.is_paused) return false;
  if (isPaymentOccurrenceCanceled(payment.id, payment.due_date, byKey)) return false;
  return effectivePaymentDueDate(payment.id, payment.due_date, byKey) < today;
}

/**
 * Whether a projected payment occurrence is a future repetition rather than the
 * series' live one. The live occurrence keys on `payment.due_date` - the next
 * unpaid instalment, which advances as occurrences are paid/canceled - and stays
 * fully actionable in the agenda; every later occurrence renders read-only
 * (upcoming). Mirrors the payments page, where only the live `due_date` row
 * carries actions and the rest are synthetic "upcoming" rows.
 *
 * Deliberately occurrence-based, NOT date-based: the live occurrence is editable
 * even when its due date is still in the future (e.g. due tomorrow). The agenda
 * previously compared the effective date to "today", which wrongly locked the
 * first/next instalment before it came due.
 */
export function isUpcomingPaymentOccurrence(occurrence: {
  occurrenceDate: string;
  payment: Pick<Payment, "due_date">;
}): boolean {
  return occurrence.occurrenceDate !== occurrence.payment.due_date;
}

export interface PaymentOccurrence {
  /** The original projected due date this occurrence keys on (YYYY-MM-DD). */
  occurrenceDate: string;
  /** Where it actually falls - the reschedule `override_date` if moved, else `occurrenceDate`. */
  effectiveDate: string;
}

/** The fields the occurrence walk reads - every payment surface passes a full row. */
type RecurringPaymentFields = Pick<
  Payment,
  | "id"
  | "due_date"
  | "due_anchor_day"
  | "recurrence_period"
  | "recurrence_interval"
  | "remaining_occurrences"
>;

/**
 * THE occurrence walk - the single source of truth for which dates a payment
 * series has. Yields every occurrence date from the live `due_date` up to and
 * including `to`, oldest first, with no overrides applied and no lower bound
 * (callers clip). Steps mirror `nextPaymentOccurrenceDate` / mark-paid: weekly
 * → +N weeks, monthly → +N months, limited → +1 month for up to
 * `remaining_occurrences`, one-time → a single occurrence.
 *
 * Monthly steps are ANCHORED (`due_anchor_day`, falling back to the day the
 * series starts on), so the day is re-derived at every step instead of being
 * inherited from an already-clamped one: 31 -> 28 (Feb) -> 31 (Mar), not
 * 31 -> 28 -> 28 forever. Weekly needs no anchor - week arithmetic never
 * overflows a month.
 *
 * Walking forward from `due_date` also means a series can never report an
 * occurrence BEFORE it starts.
 */
function walkOccurrenceDates(payment: RecurringPaymentFields, to: string): string[] {
  const period = payment.recurrence_period;
  const interval = Math.max(1, payment.recurrence_interval ?? 1);
  const anchorDay = payment.due_anchor_day ?? dayOfMonth(payment.due_date);

  // Step to the next occurrence, or null when the series has just one.
  const step = (date: string): string | null => {
    if (period === "weekly") return addWeek(date, interval);
    if (period === "monthly") return addMonthAnchored(date, anchorDay, interval);
    if (period === "limited") return addMonthAnchored(date, anchorDay); // monthly cadence; interval ignored
    return null; // one-time / null
  };

  // `limited` has a fixed instalment count starting at due_date; everything
  // else just walks until it passes `to`.
  let remaining =
    period === "limited"
      ? Math.max(1, payment.remaining_occurrences ?? 1)
      : Number.POSITIVE_INFINITY;

  const dates: string[] = [];
  let cur: string | null = payment.due_date;
  while (cur !== null && cur <= to && remaining > 0) {
    dates.push(cur);
    remaining -= 1;
    cur = step(cur);
  }
  return dates;
}

/**
 * Enumerate a payment's occurrences whose EFFECTIVE date lands within
 * `[from, to]` (inclusive, YYYY-MM-DD), walking `walkOccurrenceDates`. Each
 * occurrence's per-instance override is applied: a `cancel` drops it, a
 * `reschedule` moves its effective date.
 *
 * Pure (no React / Supabase) so the unified `useAgenda` layer - and the Phase 4
 * calendar - can project payments across a range and unit-test the walk.
 * Bucketed by `effectiveDate`, so a payment moved inside the window surfaces on
 * its new day. That holds for one moved EARLIER too: only the live occurrence
 * can be moved, so it is looked at even when its own date is past `to`.
 */
export function expandPaymentOccurrences(
  payment: RecurringPaymentFields,
  from: string,
  to: string,
  overridesByKey: Map<string, PaymentOverride>,
): PaymentOccurrence[] {
  const out: PaymentOccurrence[] = [];
  const dates = payment.due_date > to ? [payment.due_date] : walkOccurrenceDates(payment, to);
  for (const occurrenceDate of dates) {
    const ov = overridesByKey.get(overrideKey(payment.id, occurrenceDate));
    if (ov?.action === "cancel") continue;
    const effectiveDate =
      ov?.action === "reschedule" && ov.override_date ? ov.override_date : occurrenceDate;
    if (effectiveDate >= from && effectiveDate <= to) out.push({ occurrenceDate, effectiveDate });
  }
  return out;
}

/**
 * The same walk, restricted to one month (`YYYY-MM`) - what the Payments page
 * draws its month view from. Sharing `walkOccurrenceDates` with
 * `expandPaymentOccurrences` is the point: the page and the agenda / budget /
 * busy-days can no longer name different days for the same instalment, which
 * used to make an override saved on one surface invisible to the other.
 *
 * A moved instalment is in the month of its new date here too. Two deliberate
 * differences from `expandPaymentOccurrences`, both because the page is a ledger
 * of the month rather than a projection onto days:
 *   - finds every one that was moved into the month. Undoing a payment can leave
 *     a move on an instalment after the live one, with its own date in a later
 *     month, where the agenda does not look;
 *   - KEEPS canceled occurrences - the page renders them as resolved rows and
 *     does its own filtering, while the agenda drops them.
 */
export function paymentOccurrencesInMonth(
  payment: RecurringPaymentFields,
  monthYYYYMM: string,
  overridesByKey: Map<string, PaymentOverride>,
): PaymentOccurrence[] {
  const { from, to } = monthBounds(monthYYYYMM);
  const isInMonth = (date: string) => date >= from && date <= to;

  let lastOwnDate = to;
  for (const ov of overridesByKey.values()) {
    if (ov.payment_id !== payment.id || !ov.override_date || !isInMonth(ov.override_date)) continue;
    if (ov.occurrence_date > lastOwnDate) lastOwnDate = ov.occurrence_date;
  }
  return walkOccurrenceDates(payment, lastOwnDate)
    .map((occurrenceDate) => ({
      occurrenceDate,
      effectiveDate: effectivePaymentDueDate(payment.id, occurrenceDate, overridesByKey),
    }))
    .filter(({ effectiveDate }) => isInMonth(effectiveDate));
}
