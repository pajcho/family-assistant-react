// supabase/functions/_shared/mcp/bills.ts
//
// What the bill tools besides list_payments and mark_payment_paid check, write
// and answer (plan 019, 7.7): add_payment, change_payment, move_payment,
// skip_payment and list_payment_history. The shell (functions/mcp/billTools.ts)
// loads the rows and sends the writes planned here. Each write mirrors the app
// code that makes the same change: `useCreatePayment` and `useUpdatePayment`
// with the payment form, `useSetPaymentPaused`, `useUpsertPaymentOverride` and
// `useCancelPaymentOccurrence`.
//
// What deletes rows stays in the app: deleting a bill, undoing a payment or a
// skip, bringing back a moved or a cancelled instalment, and taking a member
// off a bill. How a bill repeats, and its day in the month, stay there too.
//
// Pure: no Supabase client and no Deno globals, so vitest runs it as is.

import { addDays } from "../agenda.ts";
import {
  dayOfMonth,
  dueDateInMonthOf,
  effectivePaymentDueDate,
  expandPaymentOccurrences,
  nextDueDateAfterPaying,
  type PaymentOverrideRow,
  paymentOverrideKey,
  paymentOverridesByKey,
  type PaymentSeries,
} from "../money.ts";
import { assertDate, belgradeToday, type Today } from "./dates.ts";
import {
  billMoney,
  billMovedOn,
  isOneTime,
  rateDay,
  waitingDueDate,
  whyClosed,
} from "./moneyChanges.ts";
import type { NewMoney, StoredBill } from "./moneyChanges.ts";
import { membersToAdd, type Named, nameList, resolveByName, sameName } from "./names.ts";
import { appLinks, money } from "./reads.ts";
import { MemberRefusal, ToolError } from "./results.ts";
import {
  assertEvery,
  assertReminderAhead,
  NO_REMINDER,
  noReminderLeft,
  PAYMENT_REPEAT_EVERY,
  paymentReminder,
  type ReminderColumns,
  reminderAudience,
  reminderMoment,
  repeatReminderText,
  srEvery,
} from "./schedule.ts";
import { because, PUSHED, quoted, sentence, srCount, srDate, srOnDate, wasNow } from "./serbian.ts";
import {
  assertAmount,
  changedText,
  cleanText,
  type Currency,
  type MoneyColumns,
  moneyPatch,
  oneLine,
  removeClash,
  srMoney,
  uniqueById,
} from "./writes.ts";

/** A bill with everything the tools here read or change. */
export interface BillRow extends StoredBill {
  description: string | null;
  remind_days_before: number | null;
}

/** One instalment moved or cancelled, with why. */
export interface BillOverrideRow extends PaymentOverrideRow {
  reason: string | null;
}

/** What `useUpsertPaymentOverride` writes besides the bill and the family. */
export type BillOverride = Omit<BillOverrideRow, "payment_id">;

// ──── A bill's reminder ────

/** Past the widest gap between two instalments (6 months) and the earliest notice (7 days). */
const REMINDER_HORIZON_DAYS = 400;

/**
 * How `done` says a new reminder. One that would never arrive is refused. On a
 * repeating bill it names the first one still ahead, unless the bill is paused:
 * then nothing goes out until it is resumed. Only the instalment that waits
 * reminds, so one for a later instalment hangs on this one being settled first.
 */
function newReminderText(
  bill: PaymentSeries & { name: string; is_paused: boolean },
  byKey: Map<string, PaymentOverrideRow>,
  reminder: ReminderColumns,
  oneTime: boolean,
  now: Today,
): string {
  if (oneTime) {
    const date = effectivePaymentDueDate(bill.id, bill.due_date, byKey);
    const moment = reminderMoment(reminder, { date, time: null }, now);
    assertReminderAhead(moment, bill.name);
    return `podsetnik ${moment?.when}`;
  }
  const text = repeatReminderText(reminder);
  if (bill.is_paused) return text;
  const start = bill.due_date > now.date ? bill.due_date : now.date;
  const ahead = expandPaymentOccurrences(
    bill,
    now.date,
    addDays(start, REMINDER_HORIZON_DAYS),
    byKey,
  ).sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
  for (const { occurrenceDate, effectiveDate } of ahead) {
    const moment = reminderMoment(reminder, { date: effectiveDate, time: null }, now);
    if (!moment || moment.past) continue;
    const settled =
      occurrenceDate === bill.due_date ? "" : ", ako se do tada plati ili preskoči rata koja čeka";
    return `${text}, prvi ${moment.when}${settled}`;
  }
  throw noReminderLeft(reminder, bill.name);
}

// ──── add_payment ────

export interface BillRepeatArgs {
  unit: "week" | "month";
  every?: number;
  /** How many monthly instalments there are, the first one included. */
  times?: number;
}

export interface AddBillArgs {
  name: string;
  amount: number;
  currency?: Currency;
  amount_changes?: boolean;
  due_date: string;
  repeat?: BillRepeatArgs;
  category?: string;
  for_members?: string[];
  description?: string;
  remind_days_before?: number;
}

/** The repeat columns, as `PaymentForm` sends them for the same choices. */
interface BillRepeatColumns {
  is_recurring: boolean;
  recurrence_period: "one-time" | "weekly" | "monthly" | "limited";
  recurrence_interval: number;
  remaining_occurrences: number | null;
}

export interface PlannedBill {
  name: string;
  description: string | null;
  /** In `currency`. */
  amount: number;
  currency: Currency;
  /** The day whose rate a foreign amount gets, null for RSD. */
  rateDate: string | null;
  isVariable: boolean;
  dueDate: string;
  repeat: BillRepeatColumns;
  category: Named | null;
  people: Named[];
  remindDays: number | null;
  /** How `done` says the reminder, null with none. */
  reminder: string | null;
}

function billRepeatColumns(repeat: BillRepeatArgs | undefined): BillRepeatColumns {
  if (!repeat) {
    return {
      is_recurring: false,
      recurrence_period: "one-time",
      recurrence_interval: 1,
      remaining_occurrences: null,
    };
  }
  const { unit, times } = repeat;
  const every = assertEvery(repeat.every ?? 1, unit, PAYMENT_REPEAT_EVERY[unit]);
  if (times === undefined) {
    return {
      is_recurring: true,
      recurrence_period: unit === "week" ? "weekly" : "monthly",
      recurrence_interval: every,
      remaining_occurrences: null,
    };
  }
  if (unit !== "month" || every !== 1) {
    throw new ToolError(
      'repeat.times goes only with {"unit":"month"}: the app counts only monthly instalments.',
    );
  }
  if (!Number.isInteger(times) || times < 1) {
    throw new ToolError("repeat.times must be a whole number of instalments.");
  }
  return {
    is_recurring: true,
    recurrence_period: "limited",
    recurrence_interval: 1,
    remaining_occurrences: times,
  };
}

/** "svaka 2 meseca" or "svakog meseca, ukupno 6 rata". */
function srBillRepeat(repeat: BillRepeatColumns): string {
  if (repeat.recurrence_period === "limited") {
    const count = srCount(repeat.remaining_occurrences ?? 1, ["rata", "rate", "rata"]);
    return `${srEvery("month", 1)}, ukupno ${count}`;
  }
  return srEvery(
    repeat.recurrence_period === "weekly" ? "week" : "month",
    repeat.recurrence_interval,
  );
}

/**
 * Checks add_payment. An unpaid bill with the same name is refused, so an AI app
 * that repeats a call after a timeout, or hears more about a bill that is there
 * already, does not make a second one. A cancelled one does not count.
 */
export function prepareAddBill(
  args: AddBillArgs,
  ctx: {
    /** The family's unpaid bills, with their moves and cancellations. */
    unpaid: BillRow[];
    overrides: PaymentOverrideRow[];
    categories: Named[];
    members: Named[];
    now: Today;
  },
): PlannedBill {
  const { now } = ctx;
  const name = oneLine(args.name);
  if (!name) throw new ToolError("name is empty.");
  const byKey = paymentOverridesByKey(ctx.overrides);
  const taken = ctx.unpaid.find(
    (bill) =>
      sameName(bill.name, name) &&
      byKey.get(paymentOverrideKey(bill.id, bill.due_date))?.action !== "cancel",
  );
  if (taken) {
    const due = effectivePaymentDueDate(taken.id, taken.due_date, byKey);
    const paused = taken.is_paused ? ", pauzirano" : "";
    const waits = `Plaćanje „${taken.name}" već čeka: ${srMoney(taken)}, rok ${srDate(due, now.date)}${paused}`;
    throw new MemberRefusal(
      `${sentence(waits)} Ako je to isto plaćanje, izmeni ga, pomeri ga ili ga označi kao plaćeno, a za drugo izaberi drugi naziv.`,
    );
  }

  const amount = assertAmount(args.amount, "amount");
  const currency = args.currency ?? "RSD";
  const dueDate = assertDate(args.due_date, "due_date");
  const repeat = billRepeatColumns(args.repeat);
  if (args.amount_changes && !repeat.is_recurring) {
    throw new ToolError("amount_changes goes only with repeat: a one-time bill has one amount.");
  }
  const people = uniqueById(
    (args.for_members ?? []).map((value) => resolveByName(ctx.members, value, "member")),
  );
  const category = args.category ? resolveByName(ctx.categories, args.category, "category") : null;

  const planned: PlannedBill = {
    name,
    description: oneLine(args.description),
    amount,
    currency,
    rateDate: currency === "RSD" ? null : rateDay(dueDate, now.date),
    isVariable: args.amount_changes === true,
    dueDate,
    repeat,
    category,
    people,
    remindDays: null,
    reminder: null,
  };
  if (args.remind_days_before === undefined) return planned;
  const reminder = paymentReminder(args.remind_days_before);
  const series = { id: "new", name, due_date: dueDate, is_paused: false, ...repeat };
  return {
    ...planned,
    remindDays: reminder.remind_days_before,
    reminder: newReminderText(series, new Map(), reminder, !repeat.is_recurring, now),
  };
}

/** The `payments` columns `useCreatePayment` writes, besides `family_id`, with no link. */
export function newBillColumns(planned: PlannedBill, rate: number | null) {
  return {
    name: planned.name,
    description: planned.description,
    ...billMoney(planned, rate),
    due_date: planned.dueDate,
    due_anchor_day: dayOfMonth(planned.dueDate),
    ...planned.repeat,
    is_variable_amount: planned.isVariable,
    remind_days_before: planned.remindDays,
    category_id: planned.category?.id ?? null,
  };
}

export function addBillResult(input: {
  planned: PlannedBill;
  money: MoneyColumns;
  paymentId: string;
  /** False when the bill landed but the members it is for did not. */
  peopleSaved: boolean;
  today: string;
  appUrl: string;
}) {
  const { planned, peopleSaved, today } = input;
  const { repeat, people, reminder } = planned;
  const due = srDate(planned.dueDate, today);
  const parts = [
    `${planned.isVariable ? "okvirno " : ""}${srMoney(input.money)}`,
    ...(repeat.is_recurring ? [srBillRepeat(repeat), `prvi rok ${due}`] : [`rok ${due}`]),
    planned.category ? `kategorija ${planned.category.name}` : "bez kategorije",
    ...(people.length > 0 && peopleSaved ? [`za koga: ${nameList(people)}`] : []),
    ...(planned.description ? [`opis ${quoted(planned.description)}`] : []),
    ...(reminder ? [reminder] : []),
  ];
  const unsaved =
    people.length > 0 && !peopleSaved
      ? ` Za koga je (${nameList(people)}) nije sačuvano: dodaj to u aplikaciji.`
      : "";
  const past = planned.dueDate < today ? " Pažnja: rok je u prošlosti." : "";
  const audience = reminder ? reminderAudience([{ personal: false }]) : "";
  return {
    done: `${sentence(`Dodato plaćanje „${planned.name}": ${parts.join(", ")}`)}${unsaved}${past}${audience}${PUSHED}`,
    fix_in_app: appLinks(input.appUrl).payments,
    payment_id: input.paymentId,
  };
}

// ──── change_payment ────

export const BILL_REMOVABLE = ["description", "category", "reminder"] as const;

export interface ChangeBillArgs {
  new_name?: string;
  new_description?: string;
  new_amount?: number;
  new_currency?: Currency;
  new_category?: string;
  remind_days_before?: number;
  add_for_members?: string[];
  paused?: boolean;
  remove?: (typeof BILL_REMOVABLE)[number][];
}

/** The `payments` columns change_payment can touch. */
export type BillPatch = Partial<
  MoneyColumns &
    Pick<
      BillRow,
      "name" | "description" | "category_id" | "remind_days_before" | "is_paused" | "due_date"
    >
>;

/** A bill with everything change_payment looks at. */
export interface BillContext {
  bill: BillRow;
  overrides: PaymentOverrideRow[];
  /** Whom it is for. Nobody chosen means the whole family, as in the app. */
  people: Named[];
  categories: Named[];
  members: Named[];
  now: Today;
}

export interface PlannedBillChange {
  /** Only what differs, so two members changing different things do not collide. */
  patch: BillPatch;
  /** The members to add, without those the bill is for already. */
  added: Named[];
  /** It was for the whole family, and now is only for some of it. */
  narrowed: boolean;
  /** What changed, as `done` lists it. The members who are added come last, in `changeBillResult`. */
  said: string[];
  /** The sentences after that list. */
  ending: string;
}

/**
 * A paid bill keeps its amount, because what was paid is in its history and in
 * the expense. Its reminder and its pause stay as they are too: nothing waits.
 */
function fixedWhilePaid(bill: BillRow): MemberRefusal {
  const undo = bill.paid_date
    ? "Pogrešan iznos se ispravlja u aplikaciji: uplata se poništi, pa se plati ponovo."
    : "Preskočena rata se vraća u aplikaciji.";
  return new MemberRefusal(
    `${whyClosed(bill)}, pa se iznos, podsetnik i pauza više ne menjaju. ${undo}`,
  );
}

/**
 * Pauses or resumes a repeating bill, as `useSetPaymentPaused` does: resuming
 * one whose date has passed puts it on the same day of the current month.
 */
function pauseColumns(bill: BillRow, paused: boolean | undefined, today: string): BillPatch {
  if (paused === undefined) return {};
  if (isOneTime(bill)) {
    throw new MemberRefusal(
      `Pauzira se samo plaćanje koje se ponavlja, a „${bill.name}" je jednokratno. Može da se pomeri ili da se otkaže.`,
    );
  }
  if (!paused && bill.due_date < today) {
    return { is_paused: false, due_date: dueDateInMonthOf(today, bill.due_date) };
  }
  return { is_paused: paused };
}

/**
 * Checks change_payment and plans its update and the members to add. `asked` is
 * the new amount from `newMoney`, and `rate` its day's NBS rate, null when none
 * was needed: the saved one stays.
 */
export function planChangeBill(
  ctx: BillContext,
  args: ChangeBillArgs,
  asked: NewMoney | null,
  rate: number | null,
): PlannedBillChange {
  const { bill, now } = ctx;
  const byKey = paymentOverridesByKey(ctx.overrides);
  const cancelled = byKey.get(paymentOverrideKey(bill.id, bill.due_date))?.action === "cancel";
  const remove = new Set(args.remove ?? []);
  const clash =
    (remove.has("description") && args.new_description !== undefined) ||
    (remove.has("category") && args.new_category !== undefined) ||
    (remove.has("reminder") && args.remind_days_before !== undefined);
  if (clash) throw removeClash();
  // AI apps send values that are there already too. Those are no change, so they
  // are no reason to refuse the rest of the call either.
  const days =
    args.remind_days_before === bill.remind_days_before ? undefined : args.remind_days_before;
  const paused = args.paused === bill.is_paused ? undefined : args.paused;
  if (bill.is_paid && (asked || days !== undefined || paused !== undefined)) {
    throw fixedWhilePaid(bill);
  }
  const name = args.new_name === undefined ? bill.name : oneLine(args.new_name);
  if (!name) throw new ToolError("new_name is empty.");
  if (days !== undefined && cancelled) {
    throw new MemberRefusal(
      `Plaćanje „${bill.name}" je otkazano, pa podsetnik ne bi stigao. Otkazano plaćanje se vraća u aplikaciji.`,
    );
  }

  const description = cleanText(bill.description);
  const after = {
    name,
    description: remove.has("description")
      ? null
      : changedText("description", args.new_description, description, oneLine),
    category_id: remove.has("category")
      ? null
      : args.new_category
        ? resolveByName(ctx.categories, args.new_category, "category").id
        : bill.category_id,
    remind_days_before: remove.has("reminder")
      ? null
      : days === undefined
        ? bill.remind_days_before
        : paymentReminder(days).remind_days_before,
    ...pauseColumns(bill, paused, now.date),
  };
  const before: BillPatch = { ...bill, description };
  const differs = ([column, value]: [string, unknown]) =>
    before[column as keyof BillPatch] !== value;
  const columns =
    asked && billMoney(asked, asked.currency === "RSD" ? null : (rate ?? bill.exchange_rate));
  const patch: BillPatch = {
    ...Object.fromEntries(Object.entries(after).filter(differs)),
    ...moneyPatch(bill, columns),
  };

  const { added, narrowed } = membersToAdd(args.add_for_members, ctx.people, ctx.members);

  const said: string[] = [];
  let ending = "";
  if (patch.name !== undefined) said.push(`novi naziv je „${name}"`);
  if (patch.amount !== undefined) {
    const what = bill.is_variable_amount ? "okvirni iznos" : "iznos";
    said.push(wasNow(what, srMoney(bill), srMoney({ ...bill, ...patch }), "bio"));
    if (nextDueDateAfterPaying(bill)) {
      ending += bill.is_variable_amount
        ? " To je sada okvirni iznos i za sledeće rate."
        : " Novi iznos važi i za sledeće rate.";
    }
  }
  if (patch.category_id !== undefined) {
    const categoryName = (id: string | null) =>
      ctx.categories.find((c) => c.id === id)?.name ?? null;
    said.push(
      wasNow("kategorija", categoryName(bill.category_id), categoryName(patch.category_id), "bila"),
    );
    // `budget_expense_sync_payment` copies it to what the bill already paid.
    if (!isOneTime(bill) || bill.is_paid) {
      ending += " Kategorija je promenjena i na troškovima iz ranijih uplata, ako ih ima.";
    }
  }
  if (patch.description !== undefined) {
    said.push(wasNow("opis", quoted(description), quoted(patch.description), "bio"));
  }
  if (patch.is_paused) said.push("pauzirano je, pa ne dospeva dok se ne nastavi");
  if (patch.is_paused === false) {
    const due = effectivePaymentDueDate(bill.id, patch.due_date ?? bill.due_date, byKey);
    said.push(`ponovo je aktivno, a rok koji čeka je ${srDate(due, now.date)}`);
  }
  if (days !== undefined) {
    const reminder = paymentReminder(days);
    said.push(newReminderText({ ...bill, ...patch, name }, byKey, reminder, isOneTime(bill), now));
    ending += reminderAudience([{ personal: false }]);
    if (patch.is_paused ?? bill.is_paused) ending += " Dok je plaćanje pauzirano, ne stiže.";
  } else if (patch.remind_days_before === null) {
    said.push("podsetnik je skinut");
  }

  if (Object.keys(patch).length === 0 && added.length === 0) {
    throw new MemberRefusal(`Plaćanje „${bill.name}" je već takvo.`);
  }
  // Someone asked for who is there already: said, so nobody reads it as added.
  if (args.add_for_members?.length && added.length === 0) {
    said.push(`za koga je i dalje: ${nameList(ctx.people)}`);
  }
  if (cancelled) ending += " Plaćanje je i dalje otkazano.";
  return { patch, added, narrowed, said, ending };
}

export function changeBillResult(input: {
  ctx: BillContext;
  change: PlannedBillChange;
  /** False when the rest landed but the new members did not. */
  peopleSaved: boolean;
  appUrl: string;
}) {
  const { bill, people } = input.ctx;
  const { added, narrowed, ending } = input.change;
  const said = [...input.change.said];
  if (added.length > 0 && input.peopleSaved) {
    const before = narrowed ? " (pre je bilo za celu porodicu)" : "";
    said.push(`za koga je sada: ${nameList([...people, ...added])}${before}`);
  }
  // Taking a member off deletes a row, which only the app does.
  let after = "";
  if (added.length > 0) {
    after = input.peopleSaved
      ? " Član se skida samo u aplikaciji."
      : ` Za koga je (${nameList(added)}) nije sačuvano: dodaj to u aplikaciji.`;
  }
  return {
    done: `${sentence(`Izmenjeno plaćanje „${bill.name}": ${said.join("; ")}`)}${after}${ending}`,
    fix_in_app: appLinks(input.appUrl).payments,
    payment_id: bill.id,
  };
}

// ──── move_payment ────

export interface MoveBillArgs {
  /** The due date `list_payments` shows. */
  due_date: string;
  new_date: string;
  reason?: string;
}

/**
 * A one-time bill gets a new due date (`patch`). One instalment of a repeating
 * bill gets a move of its own (`override`), and the others stay.
 */
export type PlannedBillMove = { from: string; to: string } & (
  | { patch: { due_date: string; due_anchor_day: number }; override: null }
  | { patch: null; override: BillOverride }
);

/** Checks move_payment and plans what the bill sheet's "Pomeri" writes. */
export function planMoveBill(
  bill: BillRow,
  overrides: BillOverrideRow[],
  args: MoveBillArgs,
  today: string,
): PlannedBillMove {
  const byKey = paymentOverridesByKey(overrides);
  const from = waitingDueDate({ bill, byKey, asked: args.due_date, verb: "pomeri", today });
  const to = assertDate(args.new_date, "new_date");
  if (to === from) {
    throw new MemberRefusal(
      sentence(`Rok za plaćanje „${bill.name}" je već ${srDate(from, today)}`),
    );
  }
  if (isOneTime(bill)) {
    return {
      from,
      to,
      patch: { due_date: to, due_anchor_day: dayOfMonth(to) },
      override: null,
    };
  }
  // Back on its own date it is not moved any more: the app deletes the move.
  if (to === bill.due_date) {
    throw new MemberRefusal(
      `Plaćanje „${bill.name}" se na svoj redovni rok vraća u aplikaciji, dugmetom „Vrati datum".`,
    );
  }
  const next = nextDueDateAfterPaying(bill);
  if (next && to >= next) {
    throw new MemberRefusal(
      sentence(
        `Rata za „${bill.name}" ne može toliko da se pomeri: najkasniji rok je ${srDate(addDays(next, -1), today)}, jer sledeća dospeva ${srOnDate(next, today)}`,
      ),
    );
  }
  const saved = overrides.find((o) => o.occurrence_date === bill.due_date);
  return {
    from,
    to,
    patch: null,
    override: {
      occurrence_date: bill.due_date,
      action: "reschedule",
      override_date: to,
      // Moving it once more keeps the reason, unless the call gives another.
      reason: cleanText(args.reason) ?? saved?.reason ?? null,
    },
  };
}

export function moveBillResult(input: {
  bill: BillRow;
  move: PlannedBillMove;
  reason: string | undefined;
  now: Today;
  appUrl: string;
}) {
  const { bill, move, now } = input;
  const today = now.date;
  const others =
    move.override && nextDueDateAfterPaying(bill) ? " Ostale rate ostaju po rasporedu." : "";
  // The app has a place for it only on an instalment.
  const why = move.override
    ? because(move.override.reason)
    : cleanText(input.reason)
      ? " Razlog se ne čuva uz jednokratno plaćanje."
      : "";
  // The reminder goes with the new date, and one whose morning is gone never comes.
  const reminder = reminderMoment(
    { ...NO_REMINDER, remind_days_before: bill.remind_days_before },
    { date: move.to, time: null },
    now,
  );
  const warning =
    move.to < today
      ? " Pažnja: rok je u prošlosti."
      : reminder?.past
        ? " Podsetnik za novi rok neće stići, jer je njegovo vreme već prošlo."
        : "";
  return {
    done: `${sentence(`Pomeren rok za „${bill.name}": bio je ${srDate(move.from, today)}, sada je ${srDate(move.to, today)}`)}${others}${why}${warning}`,
    fix_in_app: appLinks(input.appUrl).payments,
    payment_id: bill.id,
  };
}

// ──── skip_payment ────

export interface SkipBillArgs {
  /** The due date `list_payments` shows. */
  due_date: string;
  reason?: string;
}

export interface PlannedBillSkip {
  dueDate: string;
  reason: string | null;
  /** A one-time bill is cancelled where it stands. Null for an instalment: `skip_bill`. */
  override: BillOverride | null;
  /** The series' next date. Null when nothing is left. */
  nextDueDate: string | null;
  /** The same instalment on the day it was already moved to, as the app shows it. */
  nextShown: string | null;
}

/** Checks skip_payment: "Otkaži ratu" on a repeating bill, "Otkaži plaćanje" on a one-time one. */
export function planSkipBill(
  bill: BillRow,
  overrides: PaymentOverrideRow[],
  args: SkipBillArgs,
  today: string,
): PlannedBillSkip {
  const byKey = paymentOverridesByKey(overrides);
  if (byKey.get(paymentOverrideKey(bill.id, bill.due_date))?.action === "cancel") {
    throw new MemberRefusal(`Plaćanje „${bill.name}" je već otkazano. Vraća se u aplikaciji.`);
  }
  const dueDate = waitingDueDate({ bill, byKey, asked: args.due_date, verb: "preskoči", today });
  const reason = cleanText(args.reason);
  if (isOneTime(bill)) {
    const override: BillOverride = {
      occurrence_date: bill.due_date,
      action: "cancel",
      override_date: null,
      reason,
    };
    return { dueDate, reason, override, nextDueDate: null, nextShown: null };
  }
  const nextDueDate = nextDueDateAfterPaying(bill);
  return {
    dueDate,
    reason,
    override: null,
    nextDueDate,
    nextShown: nextDueDate && effectivePaymentDueDate(bill.id, nextDueDate, byKey),
  };
}

/** The arguments of the `skip_bill` database function. */
export function skipBillParams(bill: BillRow, plan: PlannedBillSkip) {
  return {
    p_payment_id: bill.id,
    p_due_date: bill.due_date,
    p_next_due_date: plan.nextDueDate,
    p_reason: plan.reason,
  };
}

/** Throws unless `skip_bill` skipped it: it locks the bill and looks again. */
export function assertSkipped(bill: BillRow, answer: { status?: string } | null): void {
  if (answer?.status === "changed") throw billMovedOn(bill);
  if (answer?.status !== "skipped") throw new Error("skip_bill answered an unknown status");
}

export function skipBillResult(input: {
  bill: BillRow;
  plan: PlannedBillSkip;
  today: string;
  appUrl: string;
}) {
  const { bill, plan, today } = input;
  const what = `„${bill.name}", ${srMoney(bill)}, rok ${srDate(plan.dueDate, today)}`;
  const text = plan.override
    ? `${sentence(`Otkazano plaćanje: ${what}`)} Više ne čeka na plaćanje, a može da se vrati u aplikaciji.`
    : `${sentence(`Preskočena rata: ${what}`)} ${
        plan.nextShown
          ? sentence(`Sledeći rok je ${srDate(plan.nextShown, today)}`)
          : "To je bila poslednja rata."
      } Preskočena rata se vraća u aplikaciji.`;
  return {
    done: `${text}${because(plan.reason)}`,
    fix_in_app: appLinks(input.appUrl).payments,
    payment_id: bill.id,
  };
}

// ──── list_payment_history ────

/** The list's cap; the total covers everything in the range. */
export const HISTORY_ROW_LIMIT = 200;

/** A `payment_history` row, with the bill's own name for rows older than the snapshot. */
export interface BillHistoryRow extends MoneyColumns {
  payment_id: string;
  name: string | null;
  /** The day it was due on in the end, after a move. */
  due_date: string;
  /** The day the series had it on. Null on rows older than this column. */
  occurrence_date: string | null;
  status: "paid" | "canceled";
  note: string | null;
  paid_date: string | null;
  payments: { name: string } | null;
}

export function billHistoryAnswer(input: {
  appUrl: string;
  from: string;
  to: string;
  /** Every row due in the range, newest first. */
  rows: BillHistoryRow[];
}) {
  const { rows } = input;
  const paid = rows.filter((r) => r.status === "paid");
  return {
    from: input.from,
    to: input.to,
    total_paid_rsd: paid.reduce((sum, r) => sum + r.amount, 0),
    paid_count: paid.length,
    ...(rows.length > HISTORY_ROW_LIMIT ? { truncated: true } : {}),
    link: appLinks(input.appUrl).payments,
    history: rows.slice(0, HISTORY_ROW_LIMIT).map((r) => ({
      payment_id: r.payment_id,
      name: r.name ?? r.payments?.name ?? null,
      due_date: r.due_date,
      ...(r.occurrence_date && r.occurrence_date !== r.due_date
        ? { moved_from: r.occurrence_date }
        : {}),
      ...(r.status === "paid"
        ? {
            status: "paid",
            ...money(r),
            ...(r.paid_date ? { marked_paid_on: belgradeToday(new Date(r.paid_date)).date } : {}),
          }
        : { status: "skipped", ...(r.note ? { reason: r.note } : {}) }),
    })),
  };
}
