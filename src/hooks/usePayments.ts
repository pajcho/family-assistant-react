import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import type { Payment, PaymentHistory, RecurrencePeriod } from "@/types/database";
import { supabase } from "@/lib/supabase";
import { useProfile } from "@/hooks/useProfile";
import { changePaymentParticipants, type AssigneeChanges } from "@/hooks/usePaymentParticipants";
import { dayOfMonth, dueDateInCurrentMonth, isDateBeforeToday } from "@/utils/date";
import { nextPaymentOccurrenceDate } from "@/utils/payment";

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
 *   - `useMarkPaymentPaid()`                         - pay one instalment
 *   - `useCancelPaymentOccurrence()`                 - skip one instalment
 *   - `useSetPaymentPaused()`                        - pause or resume
 *   - `useUndoLastPayment()`                         - undo the last pay or skip
 *   - `hasPaymentHistory(paymentId)`                 - imperative async helper
 *   - `assertPaymentUnpaid(paymentId, dueDate)`      - imperative async helper
 *
 * Paying, skipping and undoing each touch several rows, so each runs as one
 * database function that writes all of them or none, see `callBillFunction`.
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

const ALREADY_PAID = "Ovo plaćanje je već plaćeno";
const MOVED_ON = "Ovo plaćanje je u međuvremenu plaćeno ili izmenjeno";
// Two instalments were moved to one day, or an older version of the app was cut off
// while paying this one. Only the member knows which. The sheet of a moved
// instalment offers "Vrati datum" and no other day, so that is what this says.
const ALREADY_BOOKED =
  "Ovo plaćanje već ima uplatu za taj dan. Ako je to ova rata, poništi je u istoriji plaćanja, pa označi ponovo. Ako su dve rate pomerene na isti dan, vrati ovoj prvobitni datum, pa je označi.";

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
 * Invalidate every query that a change of a bill touches: the lists, the
 * family-wide and per-payment history (the partial-key form for
 * `payment_history` covers both shapes), and also the moves and the expenses,
 * because paying deletes the row that moved the instalment and books an expense.
 *
 * Mutations call this on success. The ones that can be refused call it on an
 * error too: a refusal means that the screen is outdated, and after a lost answer
 * it may be.
 */
function invalidateAll(
  queryClient: ReturnType<typeof useQueryClient>,
  familyId: string | null,
): void {
  void queryClient.invalidateQueries({ queryKey: ["payments", familyId] });
  void queryClient.invalidateQueries({ queryKey: ["payment_history"] });
  void queryClient.invalidateQueries({ queryKey: ["payment_participants", familyId] });
  void queryClient.invalidateQueries({ queryKey: ["payment_overrides", familyId] });
  void queryClient.invalidateQueries({ queryKey: ["expenses", familyId] });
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
 * The bill as it is now, and the date it moves on to after the instalment due on
 * `dueDate`: null when paying or skipping that one closes it. The sheet's own
 * copy may be older than the bill. Refuses like `assertUnpaid`, and a bill that
 * was deleted on another phone too.
 */
async function readInstalment(
  paymentId: string,
  dueDate: string,
): Promise<{ bill: Payment; nextDueDate: string | null }> {
  const { data, error } = await supabase
    .from("payments")
    .select("*")
    .eq("id", paymentId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error(MOVED_ON);
  const bill = data as Payment;
  assertUnpaid(bill, dueDate);
  return { bill, nextDueDate: bill.is_recurring ? nextPaymentOccurrenceDate(bill) : null };
}

/** What the functions below answer. Undoing also gives the bill as it is after it. */
type BillAnswer = { status: string; bill?: Payment };

/**
 * Runs one of the functions that pay, skip and undo in the database. It locks the
 * bill, looks at it again, and then writes everything or nothing: a dropped
 * connection leaves nothing half done, and of two phones paying in the same
 * second one gets `MOVED_ON`.
 *
 * `done` is the status that says it did the job. Throws on any other one.
 */
async function callBillFunction(
  name: "pay_bill" | "skip_bill" | "undo_bill_entry",
  args: Record<string, unknown>,
  done: "paid" | "skipped" | "undone",
): Promise<BillAnswer> {
  const { data, error } = await supabase.rpc(name, args);
  if (error) throw new Error(error.message);
  const answer = data as BillAnswer | null;
  if (answer?.status === done) return answer;
  if (answer?.status === "changed") throw new Error(MOVED_ON);
  if (answer?.status === "booked") throw new Error(ALREADY_BOOKED);
  // An answer nobody expects: the mutation's own error text is shown.
  throw new Error("");
}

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

/**
 * Pay one instalment. `pay_bill` adds the history entry (whose trigger books the
 * expense) on the instalment's date, or on the one it was moved to, and moves the
 * bill on to its next date. A one-time bill and the last instalment of a limited
 * one close instead, on the date they have.
 *
 * The live `amount` is never overwritten - for a variable bill it stays as the
 * rough default that drives next-month projections.
 */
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
      const { bill, nextDueDate } = await readInstalment(id, dueDate);
      await callBillFunction(
        "pay_bill",
        {
          p_payment_id: id,
          p_due_date: dueDate,
          p_next_due_date: nextDueDate,
          // The expense CHECK wants an amount above 0. The UI validates first,
          // this is the backstop.
          p_amount: amount != null && amount > 0 ? amount : bill.amount,
          p_currency: currency ?? "RSD",
          p_original_amount: original_amount ?? null,
          p_exchange_rate: exchange_rate ?? null,
        },
        "paid",
      );
    },
    onError: (error: Error) => {
      toast.error(error.message || "Greška pri označavanju plaćanja", {
        // Three sentences that say what to do next need more than the usual 4 s.
        duration: error.message === ALREADY_BOOKED ? 12_000 : undefined,
      });
    },
    onSettled: () => {
      invalidateAll(queryClient, familyId);
    },
  });
}

/**
 * Cancel (skip) the current occurrence of a RECURRING payment: `skip_bill` adds
 * a `status: 'canceled'` row to `payment_history` (with optional reason) and
 * moves the bill on like a payment does, so the next one becomes active and the
 * skip stays visible in history. One-time payments don't use this (they keep a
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
      const { nextDueDate } = await readInstalment(args.id, args.dueDate);
      await callBillFunction(
        "skip_bill",
        {
          p_payment_id: args.id,
          p_due_date: args.dueDate,
          p_next_due_date: nextDueDate,
          p_reason: args.reason,
        },
        "skipped",
      );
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
export type UndoEntry = Pick<PaymentHistory, "id">;

/**
 * Undo the last payment or skip of a bill: `undo_bill_entry` deletes the entry
 * (a trigger deletes a payment's expense) and opens the bill again on the
 * instalment it settled. A closed bill that was given another date since keeps
 * that one.
 *
 * Refuses if `entry`, the one the sheet shows, is no longer the bill's newest:
 * it was undone on another phone, or a newer one was recorded.
 */
export function useUndoLastPayment() {
  const { familyId } = useProfile();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (entry: UndoEntry): Promise<Payment> => {
      const args = { p_history_id: entry.id };
      const { bill } = await callBillFunction("undo_bill_entry", args, "undone");
      return bill as Payment;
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
