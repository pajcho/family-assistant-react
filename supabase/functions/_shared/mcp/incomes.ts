// supabase/functions/_shared/mcp/incomes.ts
//
// What the income tools check, write and answer (plan 019, 7.7): list_incomes,
// confirm_income, add_income and change_income. The shell
// (functions/mcp/billTools.ts) loads the rows and sends the writes planned here.
// Each write mirrors the incomes sheet (src/components/budget/IncomesSheet.tsx)
// with its hooks: `useConfirmIncome`, `useAddOneTimeIncome` and
// `useUpdateIncomeEntry`.
//
// What stays in the app: deleting an income, and the regular incomes themselves
// (`incomes`: what comes every month, how much and to whom). Those are only read.
//
// Pure: no Supabase client and no Deno globals, so vitest runs it as is.

import { addMonthAnchored, type BudgetIncome } from "../money.ts";
import { assertDate, assertMonth, belgradeToday } from "./dates.ts";
import { type Named, resolveByName, sameName } from "./names.ts";
import { appLinks, type MemberRow, namesById } from "./reads.ts";
import { MemberRefusal, ToolError } from "./results.ts";
import { sentence, srDate, srMonth, srOnDate, wasNow } from "./serbian.ts";
import {
  assertAmount,
  assertId,
  changedName,
  moneyColumns,
  oneLine,
  removeClash,
  srMoney,
} from "./writes.ts";

/** An `incomes` row: an income the family expects every month. */
export interface RegularIncome extends BudgetIncome {
  name: string;
  day_of_month: number;
  person_id: string | null;
}

/** An `income_entries` row: an income that came, and the month it counts in. */
export interface IncomeEntry {
  id: string;
  /** The regular income it confirms. Null for a one-off, and once that one is deleted. */
  income_id: string | null;
  person_id: string | null;
  name: string;
  amount: number;
  month: string;
  received_on: string | null;
  /** Stays false for a regular one after its source is deleted, which clears `income_id`. */
  is_one_time: boolean;
}

/** The incomes sheet's "Za potvrdu": active, and not confirmed among the month's `entries`. */
function waitingIncomes(incomes: RegularIncome[], entries: IncomeEntry[]): RegularIncome[] {
  const confirmed = new Set(entries.map((e) => e.income_id));
  return incomes.filter((i) => i.active && !confirmed.has(i.id));
}

/** The day a regular income usually comes in `month`, at most its last day. */
function usualDay(income: RegularIncome, month: string): string {
  return addMonthAnchored(`${month}-01`, income.day_of_month, 0);
}

const sum = (items: { amount: number }[]) => items.reduce((total, i) => total + i.amount, 0);

/** Incomes are in RSD only, as in the app. */
function incomeAmount(value: number, field: string): number {
  return moneyColumns(assertAmount(value, field), "RSD", null).amount;
}

function srRsd(amount: number): string {
  return srMoney(moneyColumns(amount, "RSD", null));
}

/** The day an income came, today when the call does not say. Never a day to come. */
export function incomeDay(value: string | undefined, field: string, today: string): string {
  if (value === undefined) return today;
  const date = assertDate(value, field);
  if (date > today) {
    throw new ToolError(`${field} is in the future. An income is written down once it has come.`);
  }
  return date;
}

// ──── list_incomes ────

export function incomesAnswer(input: {
  now: Date;
  appUrl: string;
  callerId: string;
  month: string;
  members: MemberRow[];
  /** Every regular income, paused ones included. */
  incomes: RegularIncome[];
  /** The month's entries, by the day they came. */
  entries: IncomeEntry[];
}) {
  const { month, entries } = input;
  const names = namesById(input.members);
  const person = (id: string | null) => (id ? (names.get(id) ?? null) : null);
  const expected = waitingIncomes(input.incomes, entries);
  return {
    month,
    today: belgradeToday(input.now).date,
    you: person(input.callerId),
    received_rsd: sum(entries),
    received: entries.map((e) => ({
      entry_id: e.id,
      name: e.name,
      amount_rsd: e.amount,
      received_on: e.received_on,
      person: person(e.person_id),
      kind: e.is_one_time ? "one_off" : "regular",
    })),
    expected_rsd: sum(expected),
    expected: expected.map((i) => ({
      income_id: i.id,
      name: i.name,
      amount_rsd: i.amount,
      expected_on: usualDay(i, month),
      person: person(i.person_id),
    })),
    link: appLinks(input.appUrl).budget,
  };
}

// ──── confirm_income ────

export interface ConfirmIncomeArgs {
  amount?: number;
  received_on?: string;
  month?: string;
}

/** The `income_entries` columns `useConfirmIncome` and `useAddOneTimeIncome` write, besides `family_id`. */
export type NewIncome = Omit<IncomeEntry, "id">;

export function noSuchIncome(value: string): ToolError {
  return new ToolError(`No regular income with id "${value}". Find it with list_incomes.`);
}

export function assertIncomeId(value: string): string {
  return assertId(value, noSuchIncome);
}

/** The refusal for a regular income somebody confirmed for that month already. */
export function alreadyConfirmed(
  name: string,
  month: string,
  /** Null when it got in between the read and the write. */
  saved: Pick<IncomeEntry, "amount" | "received_on"> | null,
  today: string,
): MemberRefusal {
  const day = saved?.received_on ? `, ${srDate(saved.received_on, today)}` : "";
  const what = saved ? `: ${srRsd(saved.amount)}${day}` : "";
  return new MemberRefusal(
    `${sentence(`Prihod „${name}" je već upisan za ${srMonth(month)}${what}`)} Ako nešto nije tačno, ispravi ga. Ako je ovo prihod za neki drugi mesec, reci za koji, a ako je još jedan, upiši ga kao jednokratan.`,
  );
}

/**
 * Checks confirm_income. The app's form writes over what is there; here a
 * second confirmation is refused, so an AI app that repeats a call, or hears
 * about another income, does not change the first one.
 */
export function planConfirmIncome(
  /** With what is confirmed for it already. */
  income: RegularIncome & {
    income_entries: Pick<IncomeEntry, "month" | "amount" | "received_on">[];
  },
  args: ConfirmIncomeArgs,
  today: string,
): NewIncome {
  if (!income.active) {
    throw new MemberRefusal(
      `Redovni prihod „${income.name}" je pauziran. Prvo se uključi u aplikaciji, ili se ovaj prihod upiše kao jednokratan.`,
    );
  }
  const came = incomeDay(args.received_on, "received_on", today);
  const month = args.month === undefined ? came.slice(0, 7) : assertMonth(args.month, "month");
  const saved = income.income_entries.find((e) => e.month === month);
  if (saved) throw alreadyConfirmed(income.name, month, saved, today);
  // The form offers the usual day of a month that is over, for the member to check.
  // Here nobody would see it before it is saved.
  if (args.received_on === undefined && month < today.slice(0, 7)) {
    throw new ToolError(
      `${month} is over, so pass received_on too: the day "${income.name}" came. Ask the member when they did not say.`,
    );
  }
  return {
    income_id: income.id,
    person_id: income.person_id,
    name: income.name,
    amount: args.amount === undefined ? income.amount : incomeAmount(args.amount, "amount"),
    month,
    received_on: came,
    is_one_time: false,
  };
}

/** What confirm_income and add_income answer. */
export function newIncomeResult(input: {
  income: NewIncome;
  entryId: string;
  /** The regular income's own amount, null for a one-off. */
  expected: number | null;
  members: Named[];
  today: string;
  appUrl: string;
}) {
  const { income, expected, today } = input;
  const person = input.members.find((m) => m.id === income.person_id);
  const parts = [
    srRsd(income.amount),
    ...(income.received_on ? [`stigao ${srOnDate(income.received_on, today)}`] : []),
    ...(person ? [person.name] : []),
  ];
  const what = income.is_one_time ? "Upisan jednokratni prihod" : "Upisan redovni prihod";
  const other =
    expected !== null && expected !== income.amount
      ? ` Očekivano je bilo ${srRsd(expected)}, i to ostaje za sledeće mesece dok se ne promeni u aplikaciji.`
      : "";
  return {
    done: `${sentence(`${what} „${income.name}": ${parts.join(", ")}`)} ${sentence(`Računa se u budžet za ${srMonth(income.month)}`)}${other} Može da se ispravi i ovde, a briše se u aplikaciji.`,
    fix_in_app: appLinks(input.appUrl).budget,
    entry_id: input.entryId,
  };
}

// ──── add_income ────

export interface AddIncomeArgs {
  name: string;
  amount: number;
  person?: string;
}

/**
 * Checks add_income, a one-off that came on `day` and counts in its month. One
 * that is really a regular income still waiting there is sent to
 * confirm_income, and the same one twice is refused.
 */
export function prepareAddIncome(
  args: AddIncomeArgs,
  day: string,
  ctx: { incomes: RegularIncome[]; entries: IncomeEntry[]; members: Named[]; today: string },
): NewIncome {
  const name = oneLine(args.name);
  if (!name) throw new ToolError("name is empty.");
  const amount = incomeAmount(args.amount, "amount");
  const person = args.person ? resolveByName(ctx.members, args.person, "member") : null;
  const month = day.slice(0, 7);

  const waiting = waitingIncomes(ctx.incomes, ctx.entries).filter(
    (i) => sameName(i.name, name) && (!person || !i.person_id || i.person_id === person.id),
  );
  if (waiting.length > 0) {
    const ids = waiting.map((i) => {
      const owner = ctx.members.find((m) => m.id === i.person_id);
      return `income_id ${i.id}${owner ? ` of ${owner.name}` : ""}`;
    });
    // Two members can each have a "Plata".
    const whose = waiting.length > 1 ? "; ask the member whose it is when they did not say" : "";
    throw new ToolError(
      `"${waiting[0].name}" is a regular income that nobody has confirmed for ${month} yet. If this is that income, use confirm_income with ${ids.join(" or ")}${whose}. If it is another one, give it another name.`,
    );
  }
  const same = ctx.entries.find(
    (e) => sameName(e.name, name) && e.amount === amount && e.received_on === day,
  );
  if (same) {
    throw new MemberRefusal(
      `${sentence(`Prihod „${same.name}" je već upisan: ${srRsd(amount)}, ${srDate(day, ctx.today)}`)} Ako je ovo još jedan, upiši ga pod drugim nazivom.`,
    );
  }
  return {
    income_id: null,
    person_id: person?.id ?? null,
    name,
    amount,
    month,
    received_on: day,
    is_one_time: true,
  };
}

// ──── change_income ────

export const INCOME_REMOVABLE = ["person"] as const;

export interface ChangeIncomeArgs {
  new_name?: string;
  new_amount?: number;
  new_received_on?: string;
  new_person?: string;
  remove?: (typeof INCOME_REMOVABLE)[number][];
}

export type IncomePatch = Partial<
  Pick<IncomeEntry, "name" | "amount" | "received_on" | "person_id">
>;

export function noSuchIncomeEntry(value: string): ToolError {
  return new ToolError(`No income with entry_id "${value}". Find it with list_incomes.`);
}

export function assertIncomeEntryId(value: string): string {
  return assertId(value, noSuchIncomeEntry);
}

/**
 * Checks change_income and plans its update, with only what differs. A
 * confirmed regular income keeps the name and the member of its source, as in
 * the app's form, and every income keeps the month it counts in.
 */
export function planChangeIncome(
  entry: IncomeEntry,
  args: ChangeIncomeArgs,
  ctx: { members: Named[]; today: string },
): IncomePatch {
  const { new_name, new_amount, new_received_on, new_person } = args;
  const offPerson = args.remove?.includes("person") === true;
  if (offPerson && new_person !== undefined) {
    throw removeClash();
  }
  const after: Required<IncomePatch> = {
    name: changedName(new_name, entry.name),
    amount: new_amount === undefined ? entry.amount : incomeAmount(new_amount, "new_amount"),
    received_on:
      // The app can save a day still ahead, and that one sent back is no change.
      new_received_on === undefined || new_received_on === entry.received_on
        ? entry.received_on
        : incomeDay(new_received_on, "new_received_on", ctx.today),
    person_id: offPerson
      ? null
      : new_person === undefined
        ? entry.person_id
        : resolveByName(ctx.members, new_person, "member").id,
  };
  const patch: IncomePatch = Object.fromEntries(
    Object.entries(after).filter(([column, value]) => entry[column as keyof IncomePatch] !== value),
  );
  if (entry.income_id && ("name" in patch || "person_id" in patch)) {
    throw new MemberRefusal(
      `„${entry.name}" je redovni prihod, pa se ovde ispravljaju samo iznos i datum. Naziv i član se menjaju u aplikaciji: prvo u redovnim prihodima, pa se ovaj upis obriše i ponovo potvrdi.`,
    );
  }
  if (Object.keys(patch).length === 0) {
    throw new MemberRefusal(`Prihod „${entry.name}" je već takav.`);
  }
  return patch;
}

export function changeIncomeResult(input: {
  entry: IncomeEntry;
  patch: IncomePatch;
  members: Named[];
  today: string;
  appUrl: string;
}) {
  const { entry, patch, today } = input;
  const memberName = (id: string | null) => input.members.find((m) => m.id === id)?.name ?? null;
  const day = (date: string | null) => (date ? srDate(date, today) : null);
  const said: string[] = [];
  if (patch.name !== undefined) said.push(`novi naziv je „${patch.name}"`);
  if (patch.amount !== undefined) {
    said.push(wasNow("iznos", srRsd(entry.amount), srRsd(patch.amount), "bio"));
  }
  if (patch.received_on !== undefined) {
    said.push(wasNow("datum", day(entry.received_on), day(patch.received_on), "bio"));
  }
  if (patch.person_id !== undefined) {
    said.push(wasNow("član", memberName(entry.person_id), memberName(patch.person_id), "bio"));
  }
  const month =
    patch.received_on && patch.received_on.slice(0, 7) !== entry.month
      ? ` ${sentence(`I dalje se računa u budžet za ${srMonth(entry.month)}`)}`
      : "";
  return {
    done: `${sentence(`Izmenjen prihod „${entry.name}": ${said.join("; ")}`)}${month}`,
    fix_in_app: appLinks(input.appUrl).budget,
    entry_id: entry.id,
  };
}
