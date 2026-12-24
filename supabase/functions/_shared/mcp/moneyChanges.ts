// supabase/functions/_shared/mcp/moneyChanges.ts
//
// What the money tools besides add_expense check, write and answer:
// change_expense, mark_payment_paid and add_receipt. The shell
// (functions/mcp/moneyTools.ts) loads the rows and sends the writes planned
// here. Each one mirrors the app code that makes the same change:
// `useUpdateExpense` with the expense form, `useMarkPaymentPaid`, and the
// receipt scan's `useSaveReceiptExpense`. The other bill tools are in bills.ts,
// on the bill checks here.
//
// Deleting an expense and undoing a payment stay in the app: both delete rows.
//
// Pure: no Supabase client and no Deno globals, so vitest runs it as is.

import {
  effectivePaymentDueDate,
  expandPaymentOccurrences,
  nextDueDateAfterPaying,
  type PaymentOverrideRow,
  paymentOverrideKey,
  paymentOverridesByKey,
  type PaymentSeries,
} from "../money.ts";
import type { ParsedReceipt } from "../receipt/parse.ts";
import { assertDate } from "./dates.ts";
import { type Named, resolveByName } from "./names.ts";
import { appLinks, type ShopAliasRow, shopNames } from "./reads.ts";
import { MemberRefusal, ToolError } from "./results.ts";
import { quoted, sentence, srAmount, srCount, srDate, srDay, srOnDate, wasNow } from "./serbian.ts";
import {
  assertAmount,
  assertId,
  assertSpentOn,
  changedText,
  type Currency,
  type MoneyColumns,
  moneyColumns,
  moneyPatch,
  oneLine,
  removeClash,
  srMoney,
} from "./writes.ts";

// ──── change_expense ────

/** An `expenses` row as change_expense reads it. */
export interface StoredExpense extends MoneyColumns {
  id: string;
  spent_on: string;
  category_id: string | null;
  person_id: string | null;
  note: string | null;
  merchant: string | null;
  source: string;
  payment_id: string | null;
  parent_expense_id: string | null;
}

export const EXPENSE_REMOVABLE = ["person", "note"] as const;

export interface ChangeExpenseArgs {
  new_amount?: number;
  new_currency?: Currency;
  new_date?: string;
  new_category?: string;
  new_person?: string;
  new_note?: string;
  remove?: (typeof EXPENSE_REMOVABLE)[number][];
}

/** A new amount, before its rate is known. */
export interface NewMoney {
  /** In `currency`. */
  amount: number;
  currency: string;
  /** Set when the currency changes to a foreign one: the rate of this day is needed. */
  rateDate: string | null;
}

/** The expense after the change, before its rate is known. */
export interface PlannedExpenseChange {
  /** Set when the call gives an amount or a currency; the saved money stays otherwise. */
  money: NewMoney | null;
  spent_on: string;
  category_id: string | null;
  person_id: string | null;
  note: string | null;
}

export function noSuchExpense(value: string): ToolError {
  return new ToolError(`No expense with expense_id "${value}". Take it from list_expenses.`);
}

export function assertExpenseId(value: string): string {
  return assertId(value, noSuchExpense);
}

/** The day whose rate an amount dated `date` gets: one still to come has no rate yet. */
export function rateDay(date: string, today: string): string {
  return date < today ? date : today;
}

/**
 * The amount a change gives an expense or a bill dated `date`, or null when it
 * gives none. The saved rate stays while the currency does, as in the app's forms.
 */
export function newMoney(
  saved: MoneyColumns,
  args: { new_amount?: number; new_currency?: Currency },
  date: string,
  today: string,
): NewMoney | null {
  if (args.new_amount === undefined && args.new_currency === undefined) return null;
  const currency = args.new_currency ?? saved.currency;
  return {
    // The number the member typed stays when only the currency was wrong.
    amount:
      args.new_amount === undefined
        ? (saved.original_amount ?? saved.amount)
        : assertAmount(args.new_amount, "new_amount"),
    currency,
    rateDate: currency !== saved.currency && currency !== "RSD" ? rateDay(date, today) : null,
  };
}

/** What the member calls an expense, in the app's order (`expenseLabels`), with its day. */
function expenseName(
  expense: StoredExpense,
  ctx: { categories: Named[]; aliases: ShopAliasRow[]; today: string },
): string {
  const category = ctx.categories.find((c) => c.id === expense.category_id)?.name;
  const shop = shopNames(ctx.aliases)(expense.merchant)?.trim();
  const title = expense.note?.trim() || shop || category || "Trošak";
  return `„${title}" (${srDate(expense.spent_on, ctx.today)}, ${srAmount(expense.amount)} RSD)`;
}

/**
 * Checks change_expense against the row. An expense that stands on its own can
 * change in everything: typed by hand, added by an AI app, or left behind by a
 * deleted bill (`isDetachedPaymentExpense`). One from a fiscal receipt keeps
 * the receipt's amount and date, as in `ReceiptExpenseDialog`. One made by a
 * paid bill is changed on that bill, in the app.
 */
export function prepareChangeExpense(
  expense: StoredExpense,
  args: ChangeExpenseArgs,
  ctx: { categories: Named[]; members: Named[]; aliases: ShopAliasRow[]; today: string },
): PlannedExpenseChange {
  const name = expenseName(expense, ctx);
  if (
    expense.source === "receipt" &&
    (args.new_amount !== undefined || args.new_currency || args.new_date)
  ) {
    throw new MemberRefusal(
      `Trošak ${name} je sa fiskalnog računa: iznos i datum uzima od njega. Mogu da se promene samo kategorija, osoba i napomena. Za drugi iznos ili datum obriši ga u aplikaciji, pa ga upiši ručno.`,
    );
  }
  if (expense.source === "payment" && expense.payment_id) {
    throw new MemberRefusal(
      `Trošak ${name} je nastao iz plaćanja, pa se menja u aplikaciji, na tom plaćanju. Pogrešan iznos se ispravlja tako što se uplata poništi, pa se plati ponovo.`,
    );
  }

  const remove = new Set(args.remove ?? []);
  if (
    (remove.has("person") && args.new_person) ||
    (remove.has("note") && args.new_note !== undefined)
  ) {
    throw removeClash();
  }
  // An extra (a tip next to a receipt) takes the rest from what it belongs to.
  if (
    expense.parent_expense_id &&
    (args.new_currency ||
      args.new_date ||
      args.new_category ||
      args.new_person ||
      remove.has("person"))
  ) {
    throw new MemberRefusal(
      `Trošak ${name} je dodatak uz račun: datum, kategoriju i osobu uzima od njega. Ovde mogu da se promene samo iznos i napomena.`,
    );
  }

  const spentOn = args.new_date
    ? assertSpentOn(args.new_date, "new_date", ctx.today)
    : expense.spent_on;
  return {
    // A new date alone keeps the saved money and rate, as in the app's form.
    money: newMoney(expense, args, spentOn, ctx.today),
    spent_on: spentOn,
    category_id: args.new_category
      ? resolveByName(ctx.categories, args.new_category, "category").id
      : expense.category_id,
    person_id: remove.has("person")
      ? null
      : args.new_person
        ? resolveByName(ctx.members, args.new_person, "member").id
        : expense.person_id,
    note: remove.has("note") ? null : changedText("note", args.new_note, expense.note, oneLine),
  };
}

/** The `expenses` columns that differ, so two members changing different things do not collide. */
export type ExpensePatch = Partial<
  MoneyColumns & Pick<StoredExpense, "spent_on" | "category_id" | "person_id" | "note">
>;

/**
 * The update change_expense writes. `rate` is `rateDate`'s NBS rate, null when
 * none was needed: the saved one stays.
 */
export function planChangeExpense(
  expense: StoredExpense,
  change: PlannedExpenseChange,
  rate: number | null,
): ExpensePatch {
  const { money, ...rest } = change;
  const differs = ([column, value]: [string, unknown]) =>
    expense[column as keyof ExpensePatch] !== value;
  const columns =
    money &&
    moneyColumns(
      money.amount,
      money.currency,
      money.currency === "RSD" ? null : (rate ?? expense.exchange_rate),
    );
  const patch: ExpensePatch = {
    ...moneyPatch(expense, columns),
    ...Object.fromEntries(Object.entries(rest).filter(differs)),
  };
  if (Object.keys(patch).length === 0) throw new MemberRefusal("Trošak je već takav.");
  return patch;
}

/** Names the old and the new value of everything, so the member can ask for the old one back. */
export function changeExpenseResult(input: {
  expense: StoredExpense;
  patch: ExpensePatch;
  categories: Named[];
  members: Named[];
  aliases: ShopAliasRow[];
  today: string;
  appUrl: string;
}) {
  const { expense, patch, today } = input;
  const after = { ...expense, ...patch };
  const nameOf = (items: Named[], id: string | null) =>
    items.find((item) => item.id === id)?.name ?? null;

  const said: string[] = [];
  if (srMoney(after) !== srMoney(expense)) {
    said.push(wasNow("iznos", srMoney(expense), srMoney(after), "bio"));
  }
  if (patch.spent_on !== undefined) {
    said.push(
      wasNow("datum", srDate(expense.spent_on, today), srDate(after.spent_on, today), "bio"),
    );
  }
  if (patch.category_id !== undefined) {
    const [was, now] = [expense, after].map((e) => nameOf(input.categories, e.category_id));
    said.push(wasNow("kategorija", was, now, "bila"));
  }
  if (patch.person_id !== undefined) {
    const [was, now] = [expense, after].map((e) => nameOf(input.members, e.person_id));
    said.push(wasNow("osoba", was, now, "bila"));
  }
  if (patch.note !== undefined) {
    said.push(wasNow("napomena", quoted(expense.note), quoted(after.note), "bila"));
  }
  return {
    done: sentence(`Izmenjen trošak ${expenseName(expense, input)}: ${said.join("; ")}`),
    fix_in_app: appLinks(input.appUrl).expenses,
    expense_id: expense.id,
  };
}

// ──── mark_payment_paid ────

/** A `payments` row as the bill tools read it. */
export interface StoredBill extends PaymentSeries, MoneyColumns {
  name: string;
  category_id: string | null;
  is_recurring: boolean | null;
  is_variable_amount: boolean;
  is_paid: boolean;
  /** Null on a paid bill too, when its last instalment was skipped: see `whyClosed`. */
  paid_date: string | null;
  is_paused: boolean;
}

export interface PayBillArgs {
  /** The due date `list_payments` shows. */
  due_date: string;
  amount?: number;
}

export interface PlannedBillPayment {
  /** The row's own due date: the database refuses when the bill has left it. */
  instalment: string;
  /** Where that instalment falls after a move. The expense is dated on it. */
  dueDate: string;
  /** In `currency`. */
  amount: number;
  currency: string;
  /** What the bill itself says, when the member paid another amount. */
  usualAmount: number | null;
  /** The series' next date. Null when this payment closes the bill. */
  nextDueDate: string | null;
  /** The same instalment on the day it was already moved to, as the app shows it. */
  nextShown: string | null;
}

/** `amount` of a bill and of its history is NUMERIC(10, 2), smaller than an expense's. */
const MAX_BILL_RSD = 1e8;

/** One payment closes it, as in `useMarkPaymentPaid` and `pay_bill`. */
export function isOneTime(bill: StoredBill): boolean {
  return !bill.is_recurring || (bill.recurrence_period ?? "one-time") === "one-time";
}

export function noSuchBill(value: string): ToolError {
  return new ToolError(`No bill with payment_id "${value}". Take it from list_payments.`);
}

export function assertBillId(value: string): string {
  return assertId(value, noSuchBill);
}

/**
 * Why nothing waits on a bill with `is_paid`. Skipping the last instalment sets
 * it too, with no `paid_date`, and that one must not be told as paid.
 */
export function whyClosed(bill: StoredBill): string {
  return bill.paid_date
    ? `Plaćanje „${bill.name}" je već plaćeno`
    : `Plaćanje „${bill.name}" je završeno, jer je poslednja rata preskočena`;
}

/** Said when the bill was paid or changed between the read and the write. */
export function billMovedOn(bill: StoredBill): MemberRefusal {
  return new MemberRefusal(
    `Plaćanje „${bill.name}" je upravo neko platio ili izmenio. Pogledaj ponovo šta čeka na plaćanje.`,
  );
}

/**
 * The due date of the instalment a bill waits for, when the call names that one.
 * Every tool that touches one instalment takes the date `list_payments` shows,
 * so an AI app that repeats a call after a timeout does not touch the next one
 * too. The app hides these actions on a paid, paused or cancelled bill; here
 * each is refused with its reason.
 */
export function waitingDueDate(input: {
  bill: StoredBill;
  byKey: Map<string, PaymentOverrideRow>;
  /** The due date the call names. */
  asked: string;
  /** Whether the history already has a payment for that date. */
  paidBefore?: boolean;
  /** What the member wants, as a refusal ends: "pa se onda <plati>". */
  verb: string;
  today: string;
}): string {
  const { bill, byKey, verb, today } = input;
  if (bill.is_paid) throw new MemberRefusal(`${whyClosed(bill)}.`);
  const dueDate = effectivePaymentDueDate(bill.id, bill.due_date, byKey);
  const asked = assertDate(input.asked, "due_date");
  const nextUnpaid = `Sledeći neplaćen rok je ${srDate(dueDate, today)}`;
  if (input.paidBefore && asked !== dueDate) {
    throw new MemberRefusal(
      sentence(
        `Plaćanje „${bill.name}" sa rokom ${srOnDate(asked, today)} je već plaćeno. ${nextUnpaid}`,
      ),
    );
  }
  if (bill.is_paused) {
    throw new MemberRefusal(
      `Plaćanje „${bill.name}" je pauzirano. Prvo se nastavi, pa se onda ${verb}.`,
    );
  }
  if (byKey.get(paymentOverrideKey(bill.id, bill.due_date))?.action === "cancel") {
    throw new MemberRefusal(
      `Plaćanje „${bill.name}" sa rokom ${srOnDate(dueDate, today)} je otkazano. Prvo se vrati u aplikaciji, pa se onda ${verb}.`,
    );
  }
  if (asked < dueDate) {
    throw new MemberRefusal(
      sentence(
        `Plaćanje „${bill.name}" nema neplaćen rok ${srOnDate(asked, today)}. ${nextUnpaid}`,
      ),
    );
  }
  if (asked > dueDate) {
    // A later instalment, as get_agenda shows it. Told to send the date of the one
    // that waits, an AI app would touch an instalment the member did not name.
    if (expandPaymentOccurrences(bill, asked, asked, byKey).length > 0) {
      throw new MemberRefusal(
        sentence(
          `Plaćanje „${bill.name}" sa rokom ${srOnDate(asked, today)} još nije na redu. Prvo čeka ${srDate(dueDate, today)}, pa tek kad se taj rok plati ili preskoči dolazi sledeći`,
        ),
      );
    }
    throw new ToolError(
      `"${bill.name}" is now due on ${dueDate}, not on ${asked}. One due date at a time: pass the one list_payments shows.`,
    );
  }
  return dueDate;
}

/** Checks mark_payment_paid and works out what it writes. */
export function planPayBill(
  bill: StoredBill,
  overrides: PaymentOverrideRow[],
  /** Whether the history already has a payment for `args.due_date`. */
  paidBefore: boolean,
  args: PayBillArgs,
  today: string,
): PlannedBillPayment {
  const byKey = paymentOverridesByKey(overrides);
  const asked = args.due_date;
  const dueDate = waitingDueDate({ bill, byKey, asked, paidBefore, verb: "plati", today });

  const usual = bill.original_amount ?? bill.amount;
  if (args.amount === undefined && bill.is_variable_amount) {
    throw new ToolError(
      `The amount of "${bill.name}" differs every time. Ask the member how much it was, and pass it as amount.`,
    );
  }
  const amount = args.amount === undefined ? usual : assertAmount(args.amount, "amount");
  const nextDueDate = isOneTime(bill) ? null : nextDueDateAfterPaying(bill);
  return {
    instalment: bill.due_date,
    dueDate,
    amount,
    currency: bill.currency,
    usualAmount: !bill.is_variable_amount && amount !== usual ? usual : null,
    nextDueDate,
    nextShown: nextDueDate && effectivePaymentDueDate(bill.id, nextDueDate, byKey),
  };
}

/** A bill's or a payment's amount as its columns. `rate` is an NBS rate, null for RSD. */
export function billMoney(
  given: { amount: number; currency: string },
  rate: number | null,
): MoneyColumns {
  const money = moneyColumns(given.amount, given.currency, rate);
  if (money.amount >= MAX_BILL_RSD) throw new ToolError("amount is too large.");
  return money;
}

/** The arguments of the `pay_bill` database function. */
export function payBillParams(bill: StoredBill, plan: PlannedBillPayment, money: MoneyColumns) {
  return {
    p_payment_id: bill.id,
    p_due_date: plan.instalment,
    p_next_due_date: plan.nextDueDate,
    p_amount: money.amount,
    p_currency: money.currency,
    p_original_amount: money.original_amount,
    p_exchange_rate: money.exchange_rate,
  };
}

/** What the `pay_bill` database function answers. */
export interface PayBillAnswer {
  status?: string;
  /** The day it booked the payment on. */
  due_date?: string;
}

/**
 * The day `pay_bill` booked the payment on, or why it paid nothing. It locks
 * the bill and looks again, so a payment or a pause made since the read is
 * refused here, and a move made since then is followed.
 */
export function billBookedOn(
  bill: StoredBill,
  plan: PlannedBillPayment,
  answer: PayBillAnswer | null,
  today: string,
): string {
  switch (answer?.status) {
    case "paid":
      return answer.due_date ?? plan.dueDate;
    case "changed":
      throw billMovedOn(bill);
    // The bill has an expense on that day and still waits. Either a payment in
    // an older version of the app was cut off half way, or two instalments were
    // moved to one day. The rows do not say which, so the member does.
    case "booked":
      throw new MemberRefusal(
        sentence(
          `Plaćanje „${bill.name}" već ima upisanu uplatu i trošak ${srOnDate(plan.dueDate, today)}. Ako je to ova rata, poništi tu uplatu u aplikaciji, pa je označi ponovo. Ako su dve rate pomerene na isti dan, pomeri ovu na drugi dan, pa je onda označi`,
        ),
      );
    default:
      throw new Error("pay_bill answered an unknown status");
  }
}

export function payBillResult(input: {
  bill: StoredBill;
  plan: PlannedBillPayment;
  money: MoneyColumns;
  /** From `billBookedOn`. */
  bookedOn: string;
  category: string | null;
  today: string;
  appUrl: string;
}) {
  const { bill, plan, today } = input;
  const category = input.category ? `, kategorija ${input.category}` : "";
  // pay_bill gives a one-time bill the paid amount, and leaves a series as it
  // is. The app's undo does not know the old amount, so the member has to.
  const newAmount = plan.usualAmount !== null && isOneTime(bill);
  const usual =
    plan.usualAmount === null
      ? ""
      : newAmount
        ? ` U plaćanju je do sada stajalo ${srAmount(plan.usualAmount)} ${plan.currency}, a sada stoji plaćeni iznos.`
        : ` U plaćanju i dalje stoji ${srAmount(plan.usualAmount)} ${plan.currency}, a ovaj iznos važi samo za ovaj put.`;
  const undo = newAmount ? ", a stari iznos se tada vraća ručno" : "";
  const next = plan.nextShown
    ? ` ${sentence(`Sledeći rok je ${srDate(plan.nextShown, today)}`)}`
    : isOneTime(bill)
      ? ""
      : " To je bila poslednja rata.";
  return {
    done: `${sentence(`Označeno kao plaćeno: „${bill.name}", ${srMoney(input.money)}, rok ${srDate(input.bookedOn, today)}`)} Trošak je upisan na taj datum${category}.${usual}${next} Uplata se poništava u aplikaciji${undo}.`,
    fix_in_app: appLinks(input.appUrl).payments,
    payment_id: bill.id,
  };
}

// ──── add_receipt ────

const RECEIPT_PAGE = "https://suf.purs.gov.rs/v/?vl=";

/**
 * The address to open and store for the link an AI app passed: its code, with
 * any other parameter dropped. Null when it has none.
 */
export function receiptLink(url: string): string | null {
  const code = /[?&]vl=([^&]+)/.exec(new URL(url).search)?.[1];
  // The code is base64, so a space is a "+" that was decoded on the way.
  return code ? RECEIPT_PAGE + code.replaceAll("%20", "+") : null;
}

/**
 * A LIKE pattern for every spelling of that address. Tills print "+", "/" and
 * "=" as they are, as "%2B" or as "%2b", and the tax office opens each, so a
 * receipt the family has is looked for under all of them, as in the app
 * (`receiptLinkSpellings`). What is stored stays as it came.
 */
export function receiptLinkPattern(link: string): string {
  const code = link.slice(RECEIPT_PAGE.length);
  return RECEIPT_PAGE + code.replaceAll("_", "\\_").replace(/%[0-9a-f]{2}|[+/=]/gi, "%");
}

/** Whether two addresses are one receipt: the pattern can also find another one. */
export function sameReceipt(a: string, b: string): boolean {
  const code = (link: string) =>
    link.slice(RECEIPT_PAGE.length).replace(/%(2b|2f|3d)/gi, (char) => decodeURIComponent(char));
  return code(a) === code(b);
}

/**
 * That address the way an AI app copies it best: "+", "/" and "=" of its code
 * percent-encoded. A smaller model now and then leaves out a plain "=" at the
 * end of the 800 characters, but not "%3D".
 */
export function receiptLinkToCopy(link: string): string {
  return link.replace(/(?<=[?&]vl=)[^&]+/, (code) => code.replace(/[+/=]/g, encodeURIComponent));
}

/** A receipt the family already has, with who claimed its lines. */
export interface StoredReceipt {
  receipt_url: string;
  merchant: string | null;
  pib: string | null;
  company_name: string | null;
  store_name: string | null;
  total_amount: number;
  issued_on: string;
  receipt_items: { idx: number; name: string; expense_id: string | null }[];
  expenses: { id: string; spent_on: string }[];
}

/** One receipt as add_receipt saves it. */
export interface ReceiptToSave {
  url: string;
  merchant: string | null;
  pib: string | null;
  companyName: string | null;
  storeName: string | null;
  total: number;
  /** The day on the receipt. */
  date: string;
  /** The lines the expense gets, stored already or stored now. */
  lines: { idx: number; name: string }[];
  /** The lines to store. Empty when the family already has them, or none came yet. */
  items: ParsedReceipt["items"];
  /** The shop has not sent the lines to the tax office yet. */
  itemsPending: boolean;
}

/** Said when the receipt is already among the expenses. */
export function receiptAlreadySaved(spentOn: string | null): MemberRefusal {
  const which = spentOn ? ` (trošak od ${srDay(spentOn)})` : "";
  return new MemberRefusal(sentence(`Taj račun je već sačuvan${which}`));
}

/** Said when some of its lines are, by an earlier save or by one made meanwhile. */
export function receiptPartlySaved(): MemberRefusal {
  return new MemberRefusal(
    "Deo stavki sa tog računa je već u troškovima. Ostatak se dodaje u aplikaciji, skeniranjem istog računa.",
  );
}

/**
 * What to do with a receipt the family already stored, as the scan dialog's
 * fast path decides: saved or partly saved is refused, one whose expenses were
 * deleted is saved again from its stored lines, and one without lines is
 * fetched afresh (null).
 */
export function receiptFromStored(stored: StoredReceipt): ReceiptToSave | null {
  const lines = stored.receipt_items;
  const free = lines.filter((line) => !line.expense_id).length;
  if (stored.expenses.length > 0 || free < lines.length) {
    if (free > 0) throw receiptPartlySaved();
    throw receiptAlreadySaved(stored.expenses[0]?.spent_on ?? null);
  }
  if (lines.length === 0) return null;
  return {
    url: stored.receipt_url,
    merchant: stored.merchant,
    pib: stored.pib,
    companyName: stored.company_name,
    storeName: stored.store_name,
    total: stored.total_amount,
    date: stored.issued_on,
    lines,
    items: [],
    itemsPending: false,
  };
}

/** A freshly fetched receipt, already in Latin script. */
export function receiptFromParsed(parsed: ParsedReceipt, url: string): ReceiptToSave {
  // An expense is more than 0, by the database's own check.
  if (!(parsed.totalAmount > 0)) {
    throw new MemberRefusal("Na tom računu nema iznosa koji bi se upisao kao trošak.");
  }
  return {
    url,
    merchant: parsed.merchant,
    pib: parsed.pib,
    companyName: parsed.companyName,
    storeName: parsed.storeName,
    total: parsed.totalAmount,
    date: parsed.issuedAt.slice(0, 10),
    lines: parsed.items.map(({ name }, idx) => ({ idx, name })),
    items: parsed.items,
    itemsPending: parsed.journalPending === true,
  };
}

/**
 * The expense's category: the one the call names, else the shop's last one,
 * as the app preselects it. With neither, a refusal that shows the AI app what
 * was bought, so it can pick one or ask.
 */
export function receiptCategory(input: {
  receipt: ReceiptToSave;
  asked: string | undefined;
  remembered: string | null;
  categories: Named[];
}): Named {
  const { receipt, categories } = input;
  if (input.asked) return resolveByName(categories, input.asked, "category");
  const known = categories.find((c) => c.id === input.remembered);
  if (known) return known;
  const names = receipt.lines.slice(0, 12).map((line) => line.name);
  const bought = names.length > 0 ? ` Items: ${names.join(", ")}.` : "";
  throw new ToolError(
    `Nothing is saved yet: the family has no category for "${receipt.merchant ?? "this shop"}" (${srAmount(receipt.total)} RSD, ${receipt.date}).${bought} Call again with category, one of: ${categories.map((c) => c.name).join(", ")}. If none clearly fits, ask the member.`,
  );
}

/** The arguments of `save_receipt_expense`, as `useSaveReceiptExpense` sends them for a whole receipt. */
export function saveReceiptParams(input: {
  receipt: ReceiptToSave;
  category: Named;
  person: Named | null;
  note: string | null;
}) {
  const { receipt } = input;
  return {
    p_receipt: {
      receipt_url: receipt.url,
      merchant: receipt.merchant,
      pib: receipt.pib,
      company_name: receipt.companyName,
      store_name: receipt.storeName,
      total_amount: receipt.total,
      issued_on: receipt.date,
    },
    p_expense: {
      amount: receipt.total,
      spent_on: receipt.date,
      category_id: input.category.id,
      person_id: input.person?.id ?? null,
      note: input.note,
      activity_id: null,
      event_id: null,
      birthday_id: null,
      extras: [],
    },
    p_items: receipt.items.map((item, idx) => ({
      idx,
      name: item.name,
      quantity: item.quantity,
      unit_price: item.unitPrice,
      total: item.total,
    })),
    // Every line by its number, so a receipt somebody saved in part since the
    // read is refused (PT409): with null this expense would take what is left
    // of the lines and still hold the whole total.
    p_claim_idxs: receipt.lines.length > 0 ? receipt.lines.map((line) => line.idx) : null,
  };
}

export function addReceiptResult(input: {
  receipt: ReceiptToSave;
  expenseId: string;
  category: Named;
  person: Named | null;
  note: string | null;
  /** The family's own name for the shop, when it has one. */
  shopAlias: string | null;
  today: string;
  appUrl: string;
}) {
  const { receipt, today } = input;
  const shop = input.shopAlias ?? receipt.merchant ?? "prodavnica bez imena";
  const items =
    receipt.lines.length > 0
      ? `, ${srCount(receipt.lines.length, ["stavka", "stavke", "stavki"])}`
      : "";
  const who = input.person ? `, ${input.person.name}` : "";
  const note = input.note ? `, „${input.note}"` : "";
  const missing = receipt.itemsPending
    ? ' Prodavac još nije poslao stavke poreskoj upravi, pa je račun sačuvan bez njih. U aplikaciji ih kasnije dodaje „Osveži stavke".'
    : receipt.lines.length === 0
      ? " Stavke nisu mogle da se pročitaju, pa je sačuvan samo iznos."
      : "";
  return {
    done: `${sentence(`Sačuvan račun: ${shop}, ${srAmount(receipt.total)} RSD, ${srDate(receipt.date, today)}, kategorija ${input.category.name}${items}${who}${note}`)}${missing} Kategorija, osoba i napomena mogu da se isprave i ovde, a briše se u aplikaciji.`,
    fix_in_app: appLinks(input.appUrl).expenses,
    expense_id: input.expenseId,
  };
}
