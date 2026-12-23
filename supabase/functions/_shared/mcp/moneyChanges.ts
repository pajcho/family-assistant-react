// supabase/functions/_shared/mcp/moneyChanges.ts
//
// What the money tools besides add_expense check, write and answer:
// change_expense, mark_payment_paid and add_receipt. The shell
// (functions/mcp/moneyTools.ts) loads the rows and sends the writes planned
// here. Each one mirrors the app code that makes the same change:
// `useUpdateExpense` with the expense form, `useMarkPaymentPaid`, and the
// receipt scan's `useSaveReceiptExpense`.
//
// Deleting an expense and undoing a payment stay in the app: both delete rows.
//
// Pure: no Supabase client and no Deno globals, so vitest runs it as is.

import {
  effectivePaymentDueDate,
  nextDueDateAfterPaying,
  type PaymentOverrideRow,
  paymentOverrideKey,
  paymentOverridesByKey,
  type PaymentSeries,
} from "../money.ts";
import type { ParsedReceipt } from "../receipt/parse.ts";
import { assertDate } from "./dates.ts";
import { type Named, resolveByName } from "./names.ts";
import { appLinks } from "./reads.ts";
import { MemberRefusal, ToolError } from "./results.ts";
import { sentence, srAmount, srCount, srDate, srDay } from "./serbian.ts";
import {
  assertAmount,
  assertId,
  assertSpentOn,
  cleanText,
  type ExpenseCurrency,
  type MoneyColumns,
  moneyColumns,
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
  new_currency?: ExpenseCurrency;
  new_date?: string;
  new_category?: string;
  new_person?: string;
  new_note?: string;
  remove?: (typeof EXPENSE_REMOVABLE)[number][];
}

/** The expense after the change, before its rate is known. */
export interface PlannedExpenseChange {
  /** Set when the call gives an amount or a currency; the saved money stays otherwise. */
  money: {
    /** In `currency`. */
    amount: number;
    currency: string;
    /** Set when the currency changes to a foreign one: this day's rate is needed. */
    rateDate: string | null;
  } | null;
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

/** What the member calls an expense, in the app's order (`expenseLabels`), with its day. */
function expenseName(expense: StoredExpense, categories: Named[], today: string): string {
  const category = categories.find((c) => c.id === expense.category_id)?.name;
  const title = expense.note?.trim() || expense.merchant?.trim() || category || "Trošak";
  return `„${title}" (${srDate(expense.spent_on, today)}, ${srAmount(expense.amount)} RSD)`;
}

/**
 * Checks change_expense against the row. Only an expense that stands on its
 * own can be changed here: typed by hand, added by an AI app, or left behind
 * by a deleted bill (`isDetachedPaymentExpense`). The app opens the others on
 * the receipt or the bill that made them.
 */
export function prepareChangeExpense(
  expense: StoredExpense,
  args: ChangeExpenseArgs,
  ctx: { categories: Named[]; members: Named[]; today: string },
): PlannedExpenseChange {
  const name = expenseName(expense, ctx.categories, ctx.today);
  if (expense.source === "receipt") {
    throw new MemberRefusal(
      `Trošak ${name} je sa fiskalnog računa, pa se menja u aplikaciji, na tom računu.`,
    );
  }
  if (expense.source === "payment" && expense.payment_id) {
    throw new MemberRefusal(
      `Trošak ${name} je nastao iz plaćanja, pa se menja u aplikaciji, na tom plaćanju. Pogrešan iznos se ispravlja tako što se uplata poništi, pa se plati ponovo.`,
    );
  }

  const remove = new Set(args.remove ?? []);
  const newNote = args.new_note === undefined ? null : cleanText(args.new_note);
  if (args.new_note !== undefined && !newNote) {
    throw new ToolError('new_note is empty. To take the note off, pass remove: ["note"].');
  }
  if ((remove.has("person") && args.new_person) || (remove.has("note") && newNote)) {
    throw new ToolError("remove names something this call also sets. Pass one of the two.");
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
  const currency = args.new_currency ?? expense.currency;
  return {
    // A new date alone keeps the saved money and rate, as in the app's form.
    money:
      args.new_amount === undefined && args.new_currency === undefined
        ? null
        : {
            // The number the member typed stays when only the currency was wrong.
            amount:
              args.new_amount === undefined
                ? (expense.original_amount ?? expense.amount)
                : assertAmount(args.new_amount, "new_amount"),
            currency,
            rateDate: currency !== expense.currency && currency !== "RSD" ? spentOn : null,
          },
    spent_on: spentOn,
    category_id: args.new_category
      ? resolveByName(ctx.categories, args.new_category, "category").id
      : expense.category_id,
    person_id: remove.has("person")
      ? null
      : args.new_person
        ? resolveByName(ctx.members, args.new_person, "member").id
        : expense.person_id,
    note: remove.has("note") ? null : (newNote ?? expense.note),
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
  const after: ExpensePatch = {
    ...(money &&
      moneyColumns(
        money.amount,
        money.currency,
        money.currency === "RSD" ? null : (rate ?? expense.exchange_rate),
      )),
    ...rest,
  };
  const patch: ExpensePatch = Object.fromEntries(
    Object.entries(after).filter(
      ([column, value]) => expense[column as keyof ExpensePatch] !== value,
    ),
  );
  if (Object.keys(patch).length === 0) throw new MemberRefusal("Trošak je već takav.");
  return patch;
}

/** "kategorija je bila Hrana, sada je Kuća", with either half left out when empty. */
function wasNow(what: string, was: string | null, now: string | null, gender: "bio" | "bila") {
  if (was && now) return `${what} je ${gender} ${was}, sada je ${now}`;
  return now ? `${what} je sada ${now}` : `${what} je sklonjena (${gender} je ${was})`;
}

/** Names the old and the new value of everything, so the member can ask for the old one back. */
export function changeExpenseResult(input: {
  expense: StoredExpense;
  patch: ExpensePatch;
  categories: Named[];
  members: Named[];
  today: string;
  appUrl: string;
}) {
  const { expense, patch, today } = input;
  const after = { ...expense, ...patch };
  const nameOf = (items: Named[], id: string | null) =>
    items.find((item) => item.id === id)?.name ?? null;
  const quoted = (text: string | null) => (text ? `„${text}"` : null);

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
    done: sentence(
      `Izmenjen trošak ${expenseName(expense, input.categories, today)}: ${said.join("; ")}`,
    ),
    fix_in_app: appLinks(input.appUrl).expenses,
    expense_id: expense.id,
  };
}

// ──── mark_payment_paid ────

/** A `payments` row as mark_payment_paid reads it. */
export interface StoredBill extends PaymentSeries, MoneyColumns {
  name: string;
  category_id: string | null;
  is_recurring: boolean | null;
  is_variable_amount: boolean;
  is_paid: boolean;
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
  /** Null when this payment closes the bill. */
  nextDueDate: string | null;
}

export function noSuchBill(value: string): ToolError {
  return new ToolError(`No bill with payment_id "${value}". Take it from list_payments.`);
}

export function assertBillId(value: string): string {
  return assertId(value, noSuchBill);
}

/**
 * Checks mark_payment_paid and works out what it writes. The call names the
 * due date it pays, so an AI app that repeats a call after a timeout does not
 * pay the next instalment too. The app hides "Označi kao plaćeno" on a paid,
 * paused or cancelled bill; here each is refused with its reason.
 */
export function planPayBill(
  bill: StoredBill,
  overrides: PaymentOverrideRow[],
  args: PayBillArgs,
  today: string,
): PlannedBillPayment {
  if (bill.is_paid) throw new MemberRefusal(`Plaćanje „${bill.name}" je već plaćeno.`);
  if (bill.is_paused) {
    throw new MemberRefusal(
      `Plaćanje „${bill.name}" je pauzirano. Prvo se nastavi u aplikaciji, pa se onda plati.`,
    );
  }
  const byKey = paymentOverridesByKey(overrides);
  const dueDate = effectivePaymentDueDate(bill.id, bill.due_date, byKey);
  if (byKey.get(paymentOverrideKey(bill.id, bill.due_date))?.action === "cancel") {
    throw new MemberRefusal(
      `Plaćanje „${bill.name}" sa rokom ${srDate(dueDate, today)} je otkazano. Prvo se vrati u aplikaciji, pa se onda plati.`,
    );
  }
  const asked = assertDate(args.due_date, "due_date");
  if (asked < dueDate) {
    throw new MemberRefusal(
      sentence(
        `Plaćanje „${bill.name}" sa rokom ${srDate(asked, today)} više ne čeka: već je plaćeno ili izmenjeno. Sledeći rok je ${srDate(dueDate, today)}`,
      ),
    );
  }
  if (asked > dueDate) {
    throw new ToolError(
      `"${bill.name}" is now due on ${dueDate}, not on ${asked}. A bill is paid one due date at a time: pass the one list_payments shows.`,
    );
  }

  const usual = bill.original_amount ?? bill.amount;
  if (args.amount === undefined && bill.is_variable_amount) {
    throw new ToolError(
      `The amount of "${bill.name}" differs every time. Ask the member how much it was, and pass it as amount.`,
    );
  }
  const amount = args.amount === undefined ? usual : assertAmount(args.amount, "amount");
  return {
    instalment: bill.due_date,
    dueDate,
    amount,
    currency: bill.currency,
    usualAmount: !bill.is_variable_amount && amount !== usual ? usual : null,
    nextDueDate: bill.is_recurring ? nextDueDateAfterPaying(bill) : null,
  };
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

/**
 * What `pay_bill` answered. It locks the bill and looks again, so a payment,
 * a pause or a move made since the read is refused here, with nothing written.
 */
export function assertBillPaid(bill: StoredBill, status: unknown): void {
  if (status === "paid") return;
  if (status === "changed") {
    throw new MemberRefusal(
      `Plaćanje „${bill.name}" je upravo neko platio ili izmenio. Pogledaj ponovo šta čeka na plaćanje.`,
    );
  }
  throw new Error("pay_bill answered an unknown status");
}

export function payBillResult(input: {
  bill: StoredBill;
  plan: PlannedBillPayment;
  money: MoneyColumns;
  category: string | null;
  today: string;
  appUrl: string;
}) {
  const { bill, plan, today } = input;
  const category = input.category ? `, kategorija ${input.category}` : "";
  const usual =
    plan.usualAmount === null
      ? ""
      : ` U plaćanju i dalje stoji ${srAmount(plan.usualAmount)} ${plan.currency}, a ovaj iznos važi samo za ovaj put.`;
  const next = plan.nextDueDate
    ? ` ${sentence(`Sledeći rok je ${srDate(plan.nextDueDate, today)}`)}`
    : bill.is_recurring
      ? " To je bila poslednja rata."
      : "";
  return {
    done: `${sentence(`Označeno kao plaćeno: „${bill.name}", ${srMoney(input.money)}, rok ${srDate(plan.dueDate, today)}`)} Trošak je upisan na taj datum${category}.${usual}${next} Uplata se poništava u aplikaciji.`,
    fix_in_app: appLinks(input.appUrl).payments,
    payment_id: bill.id,
  };
}

// ──── add_receipt ────

/** A receipt the family already has, with who claimed its lines. */
export interface StoredReceipt {
  receipt_url: string;
  merchant: string | null;
  pib: string | null;
  company_name: string | null;
  store_name: string | null;
  total_amount: number;
  issued_on: string;
  receipt_items: { name: string; expense_id: string | null }[];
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
  /** How many lines the expense gets. */
  itemCount: number;
  /** The lines to store. Empty when the family already has them, or none came yet. */
  items: ParsedReceipt["items"];
  /** The shop has not sent the lines to the tax office yet. */
  itemsPending: boolean;
}

/** Said when the receipt is already among the expenses. */
export function receiptAlreadySaved(spentOn: string | null): MemberRefusal {
  const which = spentOn ? ` (trošak od ${srDay(spentOn)})` : "";
  return new MemberRefusal(`Taj račun je već sačuvan${which}.`);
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
    if (free > 0) {
      throw new MemberRefusal(
        "Deo stavki sa tog računa je već u troškovima. Ostatak se dodaje u aplikaciji, skeniranjem istog računa.",
      );
    }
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
    itemCount: lines.length,
    items: [],
    itemsPending: false,
  };
}

/** A freshly fetched receipt, already in Latin script. */
export function receiptFromParsed(parsed: ParsedReceipt, url: string): ReceiptToSave {
  return {
    url,
    merchant: parsed.merchant,
    pib: parsed.pib,
    companyName: parsed.companyName,
    storeName: parsed.storeName,
    total: parsed.totalAmount,
    date: parsed.issuedAt.slice(0, 10),
    itemCount: parsed.items.length,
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
  const names = receipt.items.slice(0, 12).map((item) => item.name);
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
    p_claim_idxs: null,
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
    receipt.itemCount > 0 ? `, ${srCount(receipt.itemCount, ["stavka", "stavke", "stavki"])}` : "";
  const who = input.person ? `, ${input.person.name}` : "";
  const note = input.note ? `, „${input.note}"` : "";
  const missing = receipt.itemsPending
    ? ' Prodavac još nije poslao stavke poreskoj upravi, pa je račun sačuvan bez njih. U aplikaciji ih kasnije dodaje „Osveži stavke".'
    : receipt.itemCount === 0
      ? " Stavke nisu mogle da se pročitaju, pa je sačuvan samo iznos."
      : "";
  return {
    done: `Sačuvan račun: ${shop}, ${srAmount(receipt.total)} RSD, ${srDate(receipt.date, today)}, kategorija ${input.category.name}${items}${who}${note}.${missing} Menja se i briše u aplikaciji.`,
    fix_in_app: appLinks(input.appUrl).expenses,
    expense_id: input.expenseId,
  };
}
