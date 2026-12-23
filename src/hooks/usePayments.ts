import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import type { Payment, PaymentHistory, RecurrencePeriod } from "@/types/database";
import { supabase } from "@/lib/supabase";
import { useProfile } from "@/hooks/useProfile";
import { changePaymentParticipants, type AssigneeChanges } from "@/hooks/usePaymentParticipants";
import {
  addMonthAnchored,
  addWeek,
  dayOfMonth,
  dueDateInCurrentMonth,
  isDateBeforeToday,
  subtractMonthAnchored,
  subtractWeek,
} from "@/utils/date";

/**
 * Payments data hooks - direct port of `composables/usePayments.ts` from the
 * sibling Nuxt app, backed by TanStack Query.
 *
 * Surface:
 *   - `usePaymentsList({ hidePaid? })`               - list query
 *   - `usePaymentById(id)`                        - single payment, by id
 *   - `usePaymentHistory({ monthFilter? })`          - family-wide history query
 *   - `usePaymentHistoryByPaymentId(paymentId)`      - per-payment history query
 *   - `useCreatePayment()`                           - insert mutation
 *   - `useUpdatePayment()`                           - update mutation
 *   - `useDeletePayment()`                           - delete mutation
 *   - `useMarkPaymentPaid()`                         - multi-step "mark paid"
 *   - `useSetPaymentPaused()`                        - pause or resume
 *   - `useUndoLastPayment()`                         - multi-step revert
 *   - `hasPaymentHistory(paymentId)`                 - imperative async helper
 *   - `getLastHistoryEntry(paymentId)`               - imperative async helper
 *   - `assertPaymentUnpaid(paymentId, dueDate)`      - imperative async helper
 *
 * The recurrence-period branching inside `markAsPaid` / `undoLastPayment`
 * mirrors the Vue source line-for-line. Do not paraphrase - getting it wrong
 * desyncs the DB.
 *
 * Realtime: `useFamilyChannel` maps BOTH `payments` and `payment_history`
 * changes onto both query trees, so the per-payment history query (keyed by
 * paymentId alone) refreshes via partial-key matching.
 */

export interface PaymentListFilters {
  hidePaid?: boolean;
}

export interface PaymentHistoryFilters {
  monthFilter?: string;
}

export type CreatePaymentInput = {
  /** From the form. Saving again after an error sends the same one, see `useCreatePayment`. */
  id: string;
  name: string;
  description?: string | null;
  /** Always RSD (already converted for foreign-currency entries). */
  amount: number;
  /** Typed amount + frozen NBS rate for foreign entries; omit/null for RSD. */
  currency?: string;
  original_amount?: number | null;
  exchange_rate?: number | null;
  due_date: string;
  is_recurring: boolean;
  recurrence_period: RecurrencePeriod | null;
  recurrence_interval?: number;
  remaining_occurrences?: number | null;
  /** Recurring bill with a per-period amount - see `Payment.is_variable_amount`. */
  is_variable_amount?: boolean;
  remind_days_before?: number | null;
  /** Linked activity - at most one link may be set (DB CHECK `payments_single_link`). */
  activity_id?: string | null;
  /** Linked event - XOR with the other two links. */
  event_id?: string | null;
  /** Linked birthday (poklon tracking) - XOR with the other two links. */
  birthday_id?: string | null;
  /** Optional budget category - inherited by each paid occurrence's auto-expense. */
  category_id?: string | null;
  /** Family members this payment is for, all of them `added`. Omit = unassigned. */
  assignees?: AssigneeChanges;
};

export type UpdatePaymentInput = Partial<
  Pick<
    Payment,
    | "name"
    | "description"
    | "amount"
    | "currency"
    | "original_amount"
    | "exchange_rate"
    | "due_date"
    | "is_recurring"
    | "recurrence_period"
    | "recurrence_interval"
    | "remaining_occurrences"
    | "is_paused"
    | "is_variable_amount"
    | "remind_days_before"
    | "activity_id"
    | "event_id"
    | "birthday_id"
    | "category_id"
  >
> & {
  /** Omit = no change. */
  assignees?: AssigneeChanges;
};

type PaymentColumns = Omit<UpdatePaymentInput, "assignees">;
type PaymentColumn = keyof PaymentColumns;

const REPEAT_COLUMNS: ReadonlyArray<PaymentColumn> = [
  "is_recurring",
  "recurrence_period",
  "recurrence_interval",
  "remaining_occurrences",
];

/** Columns that only make sense together: when one changed, all are saved. */
const SAVED_TOGETHER: ReadonlyArray<ReadonlyArray<PaymentColumn>> = [
  REPEAT_COLUMNS,
  ["amount", "currency", "original_amount", "exchange_rate"],
  ["activity_id", "event_id", "birthday_id"],
];

/**
 * What the user changed. The form sends back every field it shows, and the bill
 * may have changed on another phone since it opened: saving the other fields too
 * would undo that.
 */
function changedColumns(payment: Payment, columns: PaymentColumns): PaymentColumns {
  const isChanged = (key: PaymentColumn) => key in columns && columns[key] !== payment[key];
  const changed = (Object.keys(columns) as PaymentColumn[]).filter((key) =>
    (SAVED_TOGETHER.find((group) => group.includes(key)) ?? [key]).some(isChanged),
  );
  return Object.fromEntries(changed.map((key) => [key, columns[key]])) as PaymentColumns;
}

/**
 * The day of the month a series is anchored to: the stored `due_anchor_day`,
 * else the day the live `due_date` sits on. Every monthly advance / revert
 * below steps from THIS, not from the previous result - otherwise a bill due on
 * the 31st is rewritten to the 28th by its first February and stays there
 * (`addMonth("2026-02-28")` is "2026-03-28", and undo could never restore it).
 */
function anchorDayOf(row: { due_date: string; due_anchor_day?: number | null }): number {
  return row.due_anchor_day ?? dayOfMonth(row.due_date);
}

async function fetchPayments(familyId: string, hidePaid: boolean): Promise<Payment[]> {
  let q = supabase
    .from("payments")
    .select("*")
    .eq("family_id", familyId)
    .order("due_date", { ascending: true });
  if (hidePaid) q = q.eq("is_paid", false);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data as Payment[]) ?? [];
}

async function fetchPaymentHistory(
  familyId: string,
  monthFilter?: string,
): Promise<PaymentHistory[]> {
  let q = supabase
    .from("payment_history")
    .select("*")
    .eq("family_id", familyId)
    .order("due_date", { ascending: true });
  if (monthFilter) {
    // Filter by month: monthFilter is "YYYY-MM" format
    const startDate = `${monthFilter}-01`;
    const [year, month] = monthFilter.split("-").map(Number);
    const nextMonth = month === 12 ? 1 : month + 1;
    const nextYear = month === 12 ? year + 1 : year;
    const endDate = `${nextYear}-${String(nextMonth).padStart(2, "0")}-01`;
    q = q.gte("due_date", startDate).lt("due_date", endDate);
  }
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return (data as PaymentHistory[]) ?? [];
}

async function fetchPaymentHistoryByPaymentId(paymentId: string): Promise<PaymentHistory[]> {
  const { data, error } = await supabase
    .from("payment_history")
    .select("*")
    .eq("payment_id", paymentId)
    // created_at, not paid_date - canceled entries have no paid_date but must
    // still sort newest-first (the latest entry gets the Undo action).
    .order("created_at", { ascending: false });
  if (error) throw new Error(error.message);
  return (data as PaymentHistory[]) ?? [];
}

/**
 * Imperative helper - called from inside mutations / UI handlers (e.g. the
 * payments page checks this before opening the edit dialog to disable the
 * recurrence-type radios). Not a React Query hook on purpose. Throws when it
 * cannot tell, so that adding a bill does not take that for a no.
 */
export async function hasPaymentHistory(paymentId: string): Promise<boolean> {
  const { count, error } = await supabase
    .from("payment_history")
    .select("id", { count: "exact", head: true })
    .eq("payment_id", paymentId);
  if (error) throw new Error(error.message);
  return (count ?? 0) > 0;
}

/**
 * Imperative helper - used by `undoLastPayment` to fetch the latest history
 * row for idempotency checks. Returns `null` when no history exists.
 */
export async function getLastHistoryEntry(paymentId: string): Promise<PaymentHistory | null> {
  const { data, error } = await supabase
    .from("payment_history")
    .select("*")
    .eq("payment_id", paymentId)
    // created_at so a canceled entry (no paid_date) is correctly "the last".
    .order("created_at", { ascending: false })
    .limit(1)
    .single();
  if (error || !data) return null;
  return data as PaymentHistory;
}

const ALREADY_PAID = "Ovo plaćanje je već plaćeno";
const MOVED_ON = "Ovo plaćanje je u međuvremenu plaćeno ili izmenjeno";

/**
 * Throws if the bill is already paid. Paying, moving, skipping, pausing and
 * changing the date or how the bill repeats in the edit form check this before
 * they write: the sheet or form may have been open since before the bill was
 * paid on another phone.
 *
 * A bill with more instalments to come is never `is_paid`: paying one moves
 * `due_date` to the next. A write meant for one instalment passes the `dueDate`
 * its sheet shows, and is refused once the bill has moved on from it.
 */
function assertUnpaid(bill: Pick<Payment, "is_paid" | "due_date">, dueDate?: string): void {
  if (bill.is_paid) throw new Error(ALREADY_PAID);
  if (dueDate && bill.due_date !== dueDate) throw new Error(MOVED_ON);
}

/**
 * Imperative helper - `assertUnpaid` for a write that has not read the bill.
 * A write that sets a new due date passes it too. A bill that already has that
 * date was saved by an earlier try whose answer got lost, so it can go again.
 */
export async function assertPaymentUnpaid(
  paymentId: string,
  dueDate: string,
  newDueDate?: string,
): Promise<void> {
  const { data, error } = await supabase
    .from("payments")
    .select("is_paid, due_date")
    .eq("id", paymentId)
    .single();
  if (error || !data) throw new Error(error?.message ?? "Nije pronađeno");
  assertUnpaid(data, data.due_date === newDueDate ? newDueDate : dueDate);
}

export function usePaymentsList(filters: PaymentListFilters = {}) {
  const { familyId } = useProfile();
  const hidePaid = filters.hidePaid ?? false;

  const query = useQuery({
    queryKey: ["payments", familyId, { hidePaid }],
    queryFn: () => fetchPayments(familyId as string, hidePaid),
    enabled: !!familyId,
  });

  return query;
}

/**
 * One payment, fetched by id.
 *
 * For surfaces that hold a payment REFERENCE rather than a list row - a global
 * search hit, a "Povezano sa" chip - where no warm `usePaymentsList` cache is
 * guaranteed to contain it (`hidePaid` alone forks that cache in two). Also for
 * `LinkedMoneyViewer`, whose list row may be older than the bill.
 *
 * Keyed under the `["payments", familyId]` prefix on purpose: `invalidateAll`
 * and the realtime broadcast both invalidate that prefix, so an edit made from
 * the detail sheet is reflected the moment it lands.
 */
export function usePaymentById(id: string | null | undefined) {
  const { familyId } = useProfile();

  return useQuery({
    queryKey: ["payments", familyId, "by-id", id],
    queryFn: async (): Promise<Payment | null> => {
      const { data, error } = await supabase
        .from("payments")
        .select("*")
        .eq("id", id as string)
        .single();
      if (error || !data) return null;
      return data as Payment;
    },
    enabled: !!familyId && !!id,
  });
}

export function usePaymentHistory(filters: PaymentHistoryFilters = {}) {
  const { familyId } = useProfile();
  const { monthFilter } = filters;

  return useQuery({
    queryKey: ["payment_history", familyId, monthFilter],
    queryFn: () => fetchPaymentHistory(familyId as string, monthFilter),
    enabled: !!familyId,
  });
}

export function usePaymentHistoryByPaymentId(paymentId: string | null | undefined) {
  return useQuery({
    queryKey: ["payment_history", paymentId],
    queryFn: () => fetchPaymentHistoryByPaymentId(paymentId as string),
    enabled: !!paymentId,
  });
}

/**
 * Invalidate every query produced by this hook family. Mutations call this
 * on success so the list, family-wide history, and per-payment history all
 * refresh - the partial-key form for `payment_history` covers both shapes.
 * The ones that can be refused call it on an error too: a refusal means that
 * the list is outdated.
 */
function invalidateAll(
  queryClient: ReturnType<typeof useQueryClient>,
  familyId: string | null,
): void {
  void queryClient.invalidateQueries({ queryKey: ["payments", familyId] });
  void queryClient.invalidateQueries({ queryKey: ["payment_history"] });
  void queryClient.invalidateQueries({ queryKey: ["payment_participants", familyId] });
}

/**
 * Put a bill as it was just saved into the loaded lists. A sheet opened before
 * they reload would otherwise carry the old due date, and paying from it would
 * be refused.
 */
function showSavedPayment(
  queryClient: ReturnType<typeof useQueryClient>,
  familyId: string | null,
  saved: Payment,
): void {
  const swap = (bill: Payment) => (bill.id === saved.id ? saved : bill);
  // The key covers the lists and the single bills of `usePaymentById`.
  queryClient.setQueriesData<Payment[] | Payment | null>(
    { queryKey: ["payments", familyId] },
    (cached) => (Array.isArray(cached) ? cached.map(swap) : cached && swap(cached)),
  );
}

export function useCreatePayment() {
  const { familyId } = useProfile();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (payload: CreatePaymentInput): Promise<void> => {
      if (!familyId) throw new Error("Nema porodice");
      const { assignees, ...columns } = payload;
      const bill = {
        family_id: familyId,
        ...columns,
        // Anchor the series on the day the user picked, explicitly - the
        // column has no DB default, and every later advance steps from it.
        due_anchor_day: dayOfMonth(columns.due_date),
      };
      let { error } = await supabase.from("payments").insert(bill);
      // Duplicate id: an earlier try already added the bill, maybe with its assignees.
      // The user may have changed the form since, and someone may have paid the bill on
      // another phone.
      if (error?.code === "23505") {
        if (await hasPaymentHistory(bill.id)) throw new Error(MOVED_ON);
        ({ error } = await supabase.from("payments").update(bill).eq("id", bill.id));
        if (error) throw new Error(error.message);
        ({ error } = await supabase
          .from("payment_participants")
          .delete()
          .eq("payment_id", bill.id));
      }
      if (error) throw new Error(error.message);
      if (assignees) await changePaymentParticipants(familyId, bill.id, assignees);
    },
    onError: (error: Error) => {
      toast.error(error.message || "Greška pri dodavanju plaćanja");
    },
    // Also after an error, because the bill may have been added.
    onSettled: () => {
      invalidateAll(queryClient, familyId);
    },
  });
}

/**
 * Save an edited bill: only what the user changed (see `changedColumns`), and a
 * new date, repeat rule or pause only while the instalment they see is unpaid.
 *
 * The assignees go first and the bill last. The check compares the due date, so a
 * save that stopped halfway still passes it when the user tries again.
 */
export function useUpdatePayment() {
  const { familyId } = useProfile();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      payment,
      payload,
    }: {
      /** The bill as the form or sheet shows it. It may have changed since. */
      payment: Payment;
      payload: UpdatePaymentInput;
    }): Promise<Payment> => {
      const { assignees, ...fields } = payload;
      const columns = changedColumns(payment, fields);
      const newDueDate = columns.due_date;
      // A bill that was already paid when the user opened it can be edited.
      const mustBeUnpaid =
        !payment.is_paid &&
        ["due_date", "is_paused", ...REPEAT_COLUMNS].some((key) => key in columns);
      if (mustBeUnpaid) await assertPaymentUnpaid(payment.id, payment.due_date, newDueDate);
      if (assignees) {
        if (!familyId) throw new Error("Nema porodice");
        await changePaymentParticipants(familyId, payment.id, assignees);
      }
      let update = supabase
        .from("payments")
        .update({
          // Not a change. An update without columns is skipped, and the bill has
          // to show who edited it last even when only its assignees changed.
          id: payment.id,
          ...columns,
          // The form has no pause for a one-time bill. One set on another phone must
          // not stay behind, because a paused bill never shows as due.
          ...(columns.recurrence_period === "one-time" ? { is_paused: false } : null),
          // Re-picking the due date re-anchors the series: editing a bill onto the
          // 31st has to move the anchor too, otherwise the next advance would snap
          // back to the old day.
          ...(newDueDate != null ? { due_anchor_day: dayOfMonth(newDueDate) } : null),
        })
        .eq("id", payment.id);
      // The same check once more, as part of the write: the bill can be paid while
      // the assignees are being saved.
      if (mustBeUnpaid) {
        update = update
          .eq("is_paid", false)
          .in("due_date", [payment.due_date, newDueDate ?? payment.due_date]);
      }
      const { data, error } = await update.select().maybeSingle();
      if (error) throw new Error(error.message);
      if (!data) throw new Error(MOVED_ON);
      return data as Payment;
    },
    onSuccess: (saved) => {
      showSavedPayment(queryClient, familyId, saved);
    },
    onError: (error: Error) => {
      toast.error(error.message || "Greška pri izmeni plaćanja");
    },
    onSettled: () => {
      invalidateAll(queryClient, familyId);
    },
  });
}

export function useDeletePayment() {
  const { familyId } = useProfile();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string): Promise<void> => {
      const { error } = await supabase.from("payments").delete().eq("id", id);
      if (error) throw new Error(error.message);
    },
    onSuccess: () => {
      invalidateAll(queryClient, familyId);
    },
    onError: (error: Error) => {
      toast.error(error.message || "Greška pri brisanju plaćanja");
    },
  });
}

/**
 * Multi-step "mark as paid":
 *   1. Read the live `payments` row. Refuse if it is paid or has moved on from
 *      `dueDate`: this would pay the next instalment.
 *   2. Insert a `payment_history` row capturing the snapshot. For a variable-
 *      amount bill the caller passes the actual paid `amount`; otherwise the
 *      live `amount` is snapshotted. Either way the auto-expense trigger picks
 *      up whatever lands in `payment_history.amount`.
 *   3. Update the live row based on `recurrence_period` + `recurrence_interval`:
 *      - one-time / non-recurring → `is_paid: true, paid_date: today`.
 *      - monthly → roll `due_date` forward `interval` months.
 *      - weekly → roll `due_date` forward `interval * 7` days.
 *      - limited → decrement `remaining_occurrences`; if it hits 0, finalize
 *        with `is_paid: true, paid_date: today, remaining_occurrences: 0`
 *        (do NOT advance `due_date`); otherwise advance `due_date` by one
 *        month and keep `is_paid: false`. Limited ignores `recurrence_interval`.
 *
 * The live `amount` is never overwritten - for a variable bill it stays as the
 * rough default that drives next-month projections.
 *
 * Not transactional - supabase-js doesn't expose Postgres transactions.
 * If any step fails the toast surfaces it and realtime re-syncs state.
 */
export type MarkPaymentPaidInput = {
  id: string;
  /** Due date of the instalment the sheet shows, not the date it was moved to. */
  dueDate: string;
  /** Actual paid amount (RSD) for a variable bill or a foreign-currency
   *  occurrence. Omit to snapshot the live amount. */
  amount?: number;
  /** Frozen conversion for THIS occurrence (foreign payments confirm the
   *  amount + rate at pay time). Omit for RSD. */
  currency?: string;
  original_amount?: number | null;
  exchange_rate?: number | null;
};

export function useMarkPaymentPaid() {
  const { familyId } = useProfile();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      id,
      dueDate,
      amount,
      currency,
      original_amount,
      exchange_rate,
    }: MarkPaymentPaidInput): Promise<void> => {
      const { data: row, error: fetchErr } = await supabase
        .from("payments")
        .select("*")
        .eq("id", id)
        .single();
      if (fetchErr || !row) throw new Error(fetchErr?.message ?? "Nije pronađeno");
      assertUnpaid(row, dueDate);

      const now = new Date().toISOString();
      const period = row.recurrence_period as RecurrencePeriod | null;
      const isRecurring = row.is_recurring === true;
      const interval = Math.max(1, Number(row.recurrence_interval ?? 1));
      const anchorDay = anchorDayOf(row);

      // If this occurrence was rescheduled, log the payment under the moved
      // date (and clear the now-resolved override). The series anchor
      // (`row.due_date`) still drives the advance below, so the rest of the
      // series stays put.
      const { data: rescheduleOverride } = await supabase
        .from("payment_overrides")
        .select("override_date")
        .eq("payment_id", id)
        .eq("occurrence_date", row.due_date)
        .eq("action", "reschedule")
        .maybeSingle();
      const historyDueDate =
        (rescheduleOverride?.override_date as string | undefined) ?? row.due_date;

      // Insert into payment_history before updating. `name` + `amount` are
      // snapshotted here so a later rename / re-price on the live payment never
      // rewrites this occurrence's history.
      // Variable bills pass the actual paid amount; fixed ones snapshot the
      // live amount. A non-positive override would trip the expenses CHECK
      // (amount > 0) in the auto-expense trigger, so the UI validates first -
      // guard here too as a backstop.
      const historyAmount = amount != null && amount > 0 ? amount : row.amount;

      const { error: historyErr } = await supabase.from("payment_history").insert({
        payment_id: id,
        family_id: row.family_id,
        name: row.name,
        amount: historyAmount,
        // Foreign occurrences freeze THEIR OWN conversion (amount + rate
        // confirmed at pay time); the auto-expense trigger copies these.
        currency: currency ?? "RSD",
        original_amount: original_amount ?? null,
        exchange_rate: exchange_rate ?? null,
        due_date: historyDueDate,
        paid_date: now,
      });
      if (historyErr) throw new Error(historyErr.message);

      if (rescheduleOverride) {
        await supabase
          .from("payment_overrides")
          .delete()
          .eq("payment_id", id)
          .eq("occurrence_date", row.due_date);
      }

      if (!isRecurring || period === "one-time") {
        const { error } = await supabase
          .from("payments")
          .update({ is_paid: true, paid_date: now })
          .eq("id", id);
        if (error) throw new Error(error.message);
        return;
      }

      if (period === "monthly") {
        const { error } = await supabase
          .from("payments")
          .update({
            is_paid: false,
            paid_date: null,
            due_date: addMonthAnchored(row.due_date, anchorDay, interval),
          })
          .eq("id", id);
        if (error) throw new Error(error.message);
        return;
      }

      if (period === "weekly") {
        const { error } = await supabase
          .from("payments")
          .update({
            is_paid: false,
            paid_date: null,
            due_date: addWeek(row.due_date, interval),
          })
          .eq("id", id);
        if (error) throw new Error(error.message);
        return;
      }

      if (period === "limited") {
        const remaining = (row.remaining_occurrences ?? 1) - 1;
        if (remaining <= 0) {
          const { error } = await supabase
            .from("payments")
            .update({ is_paid: true, paid_date: now, remaining_occurrences: 0 })
            .eq("id", id);
          if (error) throw new Error(error.message);
          return;
        }
        const { error } = await supabase
          .from("payments")
          .update({
            is_paid: false,
            paid_date: null,
            due_date: addMonthAnchored(row.due_date, anchorDay),
            remaining_occurrences: remaining,
          })
          .eq("id", id);
        if (error) throw new Error(error.message);
        return;
      }

      // Fallback: treat as one-time (matches Vue source's tail behaviour).
      const { error } = await supabase
        .from("payments")
        .update({ is_paid: true, paid_date: now })
        .eq("id", id);
      if (error) throw new Error(error.message);
    },
    onError: (error: Error) => {
      toast.error(error.message || "Greška pri označavanju plaćanja");
    },
    onSettled: () => {
      invalidateAll(queryClient, familyId);
    },
  });
}

/**
 * Cancel (skip) the current occurrence of a RECURRING payment: record a
 * `status: 'canceled'` row in `payment_history` (with optional reason) and
 * advance the live `due_date` to the next occurrence - so the next one becomes
 * active and the skip stays visible in history. The advance branches mirror
 * `useMarkPaymentPaid`. One-time payments don't use this (they keep a
 * display-only cancel override). "Undo" of a canceled entry goes through the
 * same `useUndoLastPayment` as a paid one.
 *
 * Refuses a bill that is already paid: the skip would be the newest entry, so
 * undoing it would reopen the bill with its real payment still in history.
 * Also refuses once the bill has moved on from `dueDate`, the instalment the
 * sheet shows: the skip would hit the next one.
 */
export function useCancelPaymentOccurrence() {
  const { familyId } = useProfile();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (args: {
      id: string;
      dueDate: string;
      reason: string | null;
    }): Promise<void> => {
      const { data: row, error: fetchErr } = await supabase
        .from("payments")
        .select("*")
        .eq("id", args.id)
        .single();
      if (fetchErr || !row) throw new Error(fetchErr?.message ?? "Nije pronađeno");
      assertUnpaid(row, args.dueDate);

      const period = row.recurrence_period as RecurrencePeriod | null;
      const interval = Math.max(1, Number(row.recurrence_interval ?? 1));
      const anchorDay = anchorDayOf(row);

      // If this occurrence was rescheduled, log the cancellation under the
      // moved date and clear the now-resolved override.
      const { data: rescheduleOverride } = await supabase
        .from("payment_overrides")
        .select("override_date")
        .eq("payment_id", args.id)
        .eq("occurrence_date", row.due_date)
        .eq("action", "reschedule")
        .maybeSingle();
      const occurrenceDate =
        (rescheduleOverride?.override_date as string | undefined) ?? row.due_date;

      const { error: histErr } = await supabase.from("payment_history").insert({
        payment_id: args.id,
        family_id: row.family_id,
        name: row.name,
        amount: row.amount,
        due_date: occurrenceDate,
        paid_date: null,
        status: "canceled",
        note: args.reason,
      });
      if (histErr) throw new Error(histErr.message);

      if (rescheduleOverride) {
        await supabase
          .from("payment_overrides")
          .delete()
          .eq("payment_id", args.id)
          .eq("occurrence_date", row.due_date);
      }

      // Advance the series to the next occurrence (mirrors mark-paid).
      if (period === "monthly") {
        const { error } = await supabase
          .from("payments")
          .update({ due_date: addMonthAnchored(row.due_date, anchorDay, interval) })
          .eq("id", args.id);
        if (error) throw new Error(error.message);
      } else if (period === "weekly") {
        const { error } = await supabase
          .from("payments")
          .update({ due_date: addWeek(row.due_date, interval) })
          .eq("id", args.id);
        if (error) throw new Error(error.message);
      } else if (period === "limited") {
        const remaining = (row.remaining_occurrences ?? 1) - 1;
        if (remaining <= 0) {
          const { error } = await supabase
            .from("payments")
            .update({ is_paid: true, remaining_occurrences: 0 })
            .eq("id", args.id);
          if (error) throw new Error(error.message);
        } else {
          const { error } = await supabase
            .from("payments")
            .update({
              due_date: addMonthAnchored(row.due_date, anchorDay),
              remaining_occurrences: remaining,
            })
            .eq("id", args.id);
          if (error) throw new Error(error.message);
        }
      }
    },
    onError: (error: Error) => {
      toast.error(error.message || "Greška pri otkazivanju rate");
    },
    onSettled: () => {
      invalidateAll(queryClient, familyId);
    },
  });
}

/**
 * Pause or resume a recurring payment. The caller says which one: flipping the
 * live flag would do the opposite of the tapped button when the sheet was opened
 * before the same was done on another phone. Refuses a bill that is already paid:
 * undoing that payment would bring it back paused.
 *
 * Resuming a payment whose `due_date` is already in the past advances it to the
 * equivalent calendar day in the current month (via `dueDateInCurrentMonth`).
 * Pausing never touches the due date.
 */
export function useSetPaymentPaused() {
  const { familyId } = useProfile();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ id, paused }: { id: string; paused: boolean }): Promise<Payment> => {
      const { data: row, error: fetchErr } = await supabase
        .from("payments")
        .select("*")
        .eq("id", id)
        .single();
      if (fetchErr || !row) throw new Error(fetchErr?.message ?? "Nije pronađeno");

      assertUnpaid(row);
      if (row.is_paused === paused) return row as Payment;

      const updates: { is_paused: boolean; due_date?: string } = { is_paused: paused };
      if (!paused && isDateBeforeToday(row.due_date)) {
        updates.due_date = dueDateInCurrentMonth(row.due_date);
      }

      const { data, error } = await supabase
        .from("payments")
        .update(updates)
        .eq("id", id)
        .select()
        .single();
      if (error) throw new Error(error.message);
      return data as Payment;
    },
    onSuccess: (saved) => {
      showSavedPayment(queryClient, familyId, saved);
    },
    onError: (error: Error) => {
      toast.error(error.message || "Greška pri menjanju pauze");
    },
    onSettled: () => {
      invalidateAll(queryClient, familyId);
    },
  });
}

/** The history entry an undo is meant for - a history row, or its list item. */
export type UndoEntry = Pick<PaymentHistory, "id" | "payment_id">;

/**
 * Multi-step "undo last payment":
 *   1. Read the live `payments` row.
 *   2. Read the last `payment_history` row for this payment. Refuse if it is not
 *      `entry`, the one the sheet shows: that one was undone on another phone, or
 *      a newer one was recorded, so this would undo a different payment.
 *   3. Delete that history row.
 *   4. Put the live row back to what it was before that entry.
 *
 * Revert rules, first match wins:
 *   - `is_paid` → the entry closed the bill: a one-time one, or the last
 *     instalment of a limited one. Closing never moves `due_date`, so it reopens
 *     on the same date (a limited one also gets its instalment back).
 *   - the entry carries the live `due_date` → its payment stopped before the
 *     bill moved on, so there is nothing to roll back.
 *   - monthly → roll `due_date` back by the interval via `subtractMonthAnchored`,
 *     so an instalment undone out of March returns to the 31st, not the 28th.
 *   - weekly → roll `due_date` back by the interval.
 *   - limited → roll `due_date` back one month, increment `remaining_occurrences`.
 */
export function useUndoLastPayment() {
  const { familyId } = useProfile();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (entry: UndoEntry): Promise<Payment> => {
      // 1. Get payment details
      const { data: payment, error: paymentErr } = await supabase
        .from("payments")
        .select("*")
        .eq("id", entry.payment_id)
        .single();
      if (paymentErr || !payment) {
        throw new Error(paymentErr?.message ?? "Plaćanje nije pronađeno");
      }

      // 2. Get the last history entry
      const lastHistory = await getLastHistoryEntry(entry.payment_id);
      if (lastHistory?.id !== entry.id) throw new Error(MOVED_ON);

      // 3. Delete the history entry
      const { error: deleteErr } = await supabase
        .from("payment_history")
        .delete()
        .eq("id", lastHistory.id);
      if (deleteErr) throw new Error(deleteErr.message);

      // 4. Revert the live row (see the rules above)
      const period: RecurrencePeriod | null = payment.is_recurring
        ? payment.recurrence_period
        : "one-time";
      const interval = Math.max(1, Number(payment.recurrence_interval ?? 1));
      const anchorDay = anchorDayOf(payment);
      const remaining = (payment.remaining_occurrences ?? 0) + 1;

      let revert: Partial<Payment>;
      if (payment.is_paid) {
        revert = { is_paid: false, paid_date: null };
        if (period === "limited") revert.remaining_occurrences = remaining;
      } else if (lastHistory.due_date === payment.due_date) {
        return payment as Payment;
      } else if (period === "monthly") {
        revert = { due_date: subtractMonthAnchored(payment.due_date, anchorDay, interval) };
      } else if (period === "weekly") {
        revert = { due_date: subtractWeek(payment.due_date, interval) };
      } else if (period === "limited") {
        revert = {
          due_date: subtractMonthAnchored(payment.due_date, anchorDay),
          remaining_occurrences: remaining,
        };
      } else {
        return payment as Payment; // one-time and still open
      }

      const { data, error } = await supabase
        .from("payments")
        .update(revert)
        .eq("id", entry.payment_id)
        .select()
        .single();
      if (error) throw new Error(error.message);
      return data as Payment;
    },
    onSuccess: (saved) => {
      showSavedPayment(queryClient, familyId, saved);
    },
    onError: (error: Error) => {
      toast.error(error.message || "Greška pri poništavanju plaćanja");
    },
    onSettled: () => {
      invalidateAll(queryClient, familyId);
    },
  });
}
