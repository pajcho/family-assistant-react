// supabase/functions/mcp/billTools.ts
//
// The bill and income tools (plan 019, 7.7), besides list_payments (index.ts)
// and mark_payment_paid (moneyTools.ts). The rules and the answers are in
// _shared/mcp/bills.ts and _shared/mcp/incomes.ts; this file loads the rows and
// sends the planned writes. Nothing here deletes: undoing a payment or a skip,
// bringing back a moved or a cancelled bill, and the regular incomes themselves
// stay in the app.

import type { McpServer } from "npm:@modelcontextprotocol/server@2.6.0";
import { z } from "npm:zod@4.6.7";

import {
  type AddBillArgs,
  addBillResult,
  assertSkipped,
  BILL_REMOVABLE,
  type BillHistoryRow,
  billHistoryAnswer,
  type BillOverride,
  type BillPatch,
  type BillRow,
  type ChangeBillArgs,
  changeBillResult,
  type MoveBillArgs,
  moveBillResult,
  newBillColumns,
  planChangeBill,
  planMoveBill,
  planSkipBill,
  prepareAddBill,
  type SkipBillArgs,
  skipBillParams,
  skipBillResult,
} from "../_shared/mcp/bills.ts";
import { assertMonth, assertRange, belgradeToday } from "../_shared/mcp/dates.ts";
import {
  type AddIncomeArgs,
  alreadyConfirmed,
  assertIncomeEntryId,
  assertIncomeId,
  type ChangeIncomeArgs,
  changeIncomeResult,
  type ConfirmIncomeArgs,
  INCOME_REMOVABLE,
  incomeDay,
  type IncomeEntry,
  incomesAnswer,
  newIncomeResult,
  noSuchIncome,
  noSuchIncomeEntry,
  planChangeIncome,
  planConfirmIncome,
  prepareAddIncome,
  type RegularIncome,
} from "../_shared/mcp/incomes.ts";
import { assertBillId, billMovedOn, newMoney, noSuchBill } from "../_shared/mcp/moneyChanges.ts";
import type { Named } from "../_shared/mcp/names.ts";
import type { BillOverrideRow } from "../_shared/mcp/reads.ts";
import { READ_TOOL_TEXTS, WRITE_TOOL_TEXTS } from "../_shared/mcp/texts.ts";
import { CURRENCIES, namedMembers } from "../_shared/mcp/writes.ts";
import {
  allPages,
  assertOneUpdated,
  BILL_COLUMNS,
  type Db,
  type Deps,
  fetchRate,
  insertedId,
  loadCategories,
  loadMembers,
  row,
  rows,
  secondStep,
  today,
} from "./db.ts";
import { readTool, writeTool } from "./register.ts";

export function registerBillTools(server: McpServer, deps: Deps): void {
  const r = READ_TOOL_TEXTS;
  const w = WRITE_TOOL_TEXTS;

  readTool(
    server,
    deps,
    "list_payment_history",
    z.object({
      from: z.string().describe(r.list_payment_history.args.from),
      to: z.string().describe(r.list_payment_history.args.to),
      payment_id: z.string().optional().describe(r.list_payment_history.args.payment_id),
    }),
    (family, args) => listPaymentHistory(deps, family, args),
  );

  readTool(
    server,
    deps,
    "list_incomes",
    z.object({ month: z.string().optional().describe(r.list_incomes.args.month) }),
    (family, args) => listIncomes(deps, family, args.month),
  );

  writeTool(
    server,
    deps,
    "add_payment",
    "add",
    z.object({
      name: z.string().describe(w.add_payment.args.name),
      amount: z.number().describe(w.add_payment.args.amount),
      currency: z.enum(CURRENCIES).optional().describe(w.add_payment.args.currency),
      amount_changes: z.boolean().optional().describe(w.add_payment.args.amount_changes),
      due_date: z.string().describe(w.add_payment.args.due_date),
      repeat: z
        .strictObject({
          unit: z.enum(["week", "month"]),
          every: z.number().optional().describe(w.add_payment.args["repeat.every"]),
          times: z.number().optional().describe(w.add_payment.args["repeat.times"]),
        })
        .optional()
        .describe(w.add_payment.args.repeat),
      category: z.string().optional().describe(w.add_payment.args.category),
      for_members: z.array(z.string()).optional().describe(w.add_payment.args.for_members),
      description: z.string().optional().describe(w.add_payment.args.description),
      remind_days_before: z.number().optional().describe(w.add_payment.args.remind_days_before),
    }),
    (family, args) => addPayment(deps, family, args),
  );

  writeTool(
    server,
    deps,
    "change_payment",
    "change",
    z.object({
      payment_id: z.string().describe(w.change_payment.args.payment_id),
      new_name: z.string().optional().describe(w.change_payment.args.new_name),
      new_amount: z.number().optional().describe(w.change_payment.args.new_amount),
      new_currency: z.enum(CURRENCIES).optional().describe(w.change_payment.args.new_currency),
      new_category: z.string().optional().describe(w.change_payment.args.new_category),
      new_description: z.string().optional().describe(w.change_payment.args.new_description),
      remind_days_before: z.number().optional().describe(w.change_payment.args.remind_days_before),
      add_for_members: z
        .array(z.string())
        .optional()
        .describe(w.change_payment.args.add_for_members),
      paused: z.boolean().optional().describe(w.change_payment.args.paused),
      remove: z.array(z.enum(BILL_REMOVABLE)).optional().describe(w.change_payment.args.remove),
    }),
    (family, args) => changePayment(deps, family, args.payment_id, args),
  );

  writeTool(
    server,
    deps,
    "move_payment",
    "change",
    z.object({
      payment_id: z.string().describe(w.move_payment.args.payment_id),
      due_date: z.string().describe(w.move_payment.args.due_date),
      new_date: z.string().describe(w.move_payment.args.new_date),
      reason: z.string().optional().describe(w.move_payment.args.reason),
    }),
    (family, args) => movePayment(deps, family, args.payment_id, args),
  );

  writeTool(
    server,
    deps,
    "skip_payment",
    "change",
    z.object({
      payment_id: z.string().describe(w.skip_payment.args.payment_id),
      due_date: z.string().describe(w.skip_payment.args.due_date),
      reason: z.string().optional().describe(w.skip_payment.args.reason),
    }),
    (family, args) => skipPayment(deps, family, args.payment_id, args),
  );

  writeTool(
    server,
    deps,
    "confirm_income",
    "add",
    z.object({
      income_id: z.string().describe(w.confirm_income.args.income_id),
      amount: z.number().optional().describe(w.confirm_income.args.amount),
      received_on: z.string().optional().describe(w.confirm_income.args.received_on),
      month: z.string().optional().describe(w.confirm_income.args.month),
    }),
    (family, args) => confirmIncome(deps, family, args.income_id, args),
  );

  writeTool(
    server,
    deps,
    "add_income",
    "add",
    z.object({
      name: z.string().describe(w.add_income.args.name),
      amount: z.number().describe(w.add_income.args.amount),
      received_on: z.string().optional().describe(w.add_income.args.received_on),
      person: z.string().optional().describe(w.add_income.args.person),
    }),
    (family, args) => addIncome(deps, family, args),
  );

  writeTool(
    server,
    deps,
    "change_income",
    "change",
    z.object({
      entry_id: z.string().describe(w.change_income.args.entry_id),
      new_amount: z.number().optional().describe(w.change_income.args.new_amount),
      new_received_on: z.string().optional().describe(w.change_income.args.new_received_on),
      new_name: z.string().optional().describe(w.change_income.args.new_name),
      new_person: z.string().optional().describe(w.change_income.args.new_person),
      remove: z.array(z.enum(INCOME_REMOVABLE)).optional().describe(w.change_income.args.remove),
    }),
    (family, args) => changeIncome(deps, family, args.entry_id, args),
  );
}

// ──── Bills ────

const BILL_ROW_COLUMNS = `${BILL_COLUMNS}, description, remind_days_before`;
const BILL_OVERRIDE_COLUMNS = "payment_id, occurrence_date, action, override_date, reason";

/** The bill a call names, with its moved and cancelled instalments. */
async function loadBill(
  db: Db,
  familyId: string,
  paymentId: string,
): Promise<{ bill: BillRow; overrides: BillOverrideRow[] }> {
  const id = assertBillId(paymentId);
  const [found, overrides] = await Promise.all([
    db
      .from("payments")
      .select(BILL_ROW_COLUMNS)
      .eq("family_id", familyId)
      .eq("id", id)
      .maybeSingle(),
    db
      .from("payment_overrides")
      .select(BILL_OVERRIDE_COLUMNS)
      .eq("family_id", familyId)
      .eq("payment_id", id),
  ]);
  const bill = row(found) as BillRow | null;
  if (!bill) throw noSuchBill(paymentId);
  return { bill, overrides: rows(overrides) as BillOverrideRow[] };
}

/**
 * Changes a bill, unless somebody paid it or moved it on since the read. Its own
 * id is not a change: an update without columns is skipped, and the bill has to
 * show who edited it last even when only its members changed, as in
 * `useUpdatePayment`.
 */
async function updateBill(
  db: Db,
  familyId: string,
  bill: BillRow,
  patch: BillPatch & { due_anchor_day?: number },
): Promise<void> {
  const updated = await db
    .from("payments")
    .update({ id: bill.id, ...patch })
    .eq("family_id", familyId)
    .eq("id", bill.id)
    .eq("is_paid", bill.is_paid)
    .eq("due_date", bill.due_date)
    .select("id");
  if (rows(updated).length !== 1) throw billMovedOn(bill);
}

/** `useUpsertPaymentOverride`: one move or cancellation per instalment. */
async function saveOverride(db: Db, familyId: string, billId: string, override: BillOverride) {
  insertedId(
    await db
      .from("payment_overrides")
      .upsert(
        { payment_id: billId, family_id: familyId, ...override },
        { onConflict: "payment_id,occurrence_date" },
      )
      .select("id")
      .single(),
  );
}

/**
 * The added half of `changePaymentParticipants`. A member somebody else added
 * in the meantime stays as is, and the rest are still added.
 */
function addPeople(db: Db, familyId: string, billId: string, people: Named[]) {
  return db.from("payment_participants").upsert(
    people.map((p) => ({ payment_id: billId, family_id: familyId, person_id: p.id })),
    { onConflict: "payment_id,person_id", ignoreDuplicates: true },
  );
}

/** `useCreatePayment`, with the bill first and then the members it is for. */
async function addPayment(
  { db, appUrl, authorization }: Deps,
  familyId: string,
  args: AddBillArgs,
) {
  const [unpaid, overrides, categories, everyone] = await Promise.all([
    db.from("payments").select(BILL_ROW_COLUMNS).eq("family_id", familyId).eq("is_paid", false),
    db.from("payment_overrides").select(BILL_OVERRIDE_COLUMNS).eq("family_id", familyId),
    loadCategories(db, familyId),
    loadMembers(db, familyId),
  ]);
  const now = belgradeToday(new Date());
  const planned = prepareAddBill(args, {
    unpaid: rows(unpaid) as BillRow[],
    overrides: rows(overrides) as BillOverrideRow[],
    categories,
    members: namedMembers(everyone),
    now,
  });
  const rate = planned.rateDate
    ? await fetchRate(authorization, planned.currency, planned.rateDate, "upiši iznos u RSD")
    : null;
  const columns = newBillColumns(planned, rate);
  const paymentId = insertedId(
    await db
      .from("payments")
      .insert({ family_id: familyId, ...columns })
      .select("id")
      .single(),
  );
  const { people } = planned;
  const peopleSaved =
    people.length === 0 ||
    (await secondStep("payment_participants", addPeople(db, familyId, paymentId, people)));
  return addBillResult({
    planned,
    money: columns,
    paymentId,
    peopleSaved,
    today: now.date,
    appUrl,
  });
}

/** `useUpdatePayment` and `useSetPaymentPaused`; taking a member off is a delete, so in the app only. */
async function changePayment(
  { db, appUrl, authorization }: Deps,
  familyId: string,
  paymentId: string,
  args: ChangeBillArgs,
) {
  const [{ bill, overrides }, categories, everyone] = await Promise.all([
    loadBill(db, familyId, paymentId),
    loadCategories(db, familyId),
    loadMembers(db, familyId),
  ]);
  const chosen = rows(
    await db
      .from("payment_participants")
      .select("person_id")
      .eq("family_id", familyId)
      .eq("payment_id", bill.id),
  );
  const members = namedMembers(everyone);
  const people = members.filter((m) => chosen.some((c) => c.person_id === m.id));
  const now = belgradeToday(new Date());
  const ctx = { bill, overrides, people, categories, members, now };
  // The app's form takes the rate of the bill's own date for a new currency.
  const asked = newMoney(bill, args, bill.due_date, now.date);
  const rate = asked?.rateDate
    ? await fetchRate(authorization, asked.currency, asked.rateDate, "upiši iznos u RSD")
    : null;
  const change = planChangeBill(ctx, args, asked, rate);

  const patched = Object.keys(change.patch).length > 0;
  await updateBill(db, familyId, bill, change.patch);
  let peopleSaved = true;
  if (change.added.length > 0) {
    const insert = addPeople(db, familyId, bill.id, change.added);
    // With nothing else to change, a member who was not added is an error, not a half.
    if (patched) peopleSaved = await secondStep("payment_participants", insert);
    else rows(await insert);
  }
  return changeBillResult({ ctx, change, peopleSaved, appUrl });
}

/** The bill sheet's "Pomeri ratu" and "Pomeri datum dospeća". */
async function movePayment(
  { db, appUrl }: Deps,
  familyId: string,
  paymentId: string,
  args: MoveBillArgs,
) {
  const { bill, overrides } = await loadBill(db, familyId, paymentId);
  const now = belgradeToday(new Date());
  const move = planMoveBill(bill, overrides, args, now.date);
  if (move.patch) await updateBill(db, familyId, bill, move.patch);
  else await saveOverride(db, familyId, bill.id, move.override);
  return moveBillResult({ bill, move, reason: args.reason, now, appUrl });
}

/** "Otkaži ratu" through the `skip_bill` database function, or "Otkaži plaćanje". */
async function skipPayment(
  { db, appUrl }: Deps,
  familyId: string,
  paymentId: string,
  args: SkipBillArgs,
) {
  const { bill, overrides } = await loadBill(db, familyId, paymentId);
  const day = today();
  const plan = planSkipBill(bill, overrides, args, day);
  if (plan.override) {
    await saveOverride(db, familyId, bill.id, plan.override);
  } else {
    const answer = row(await db.rpc("skip_bill", skipBillParams(bill, plan)));
    assertSkipped(bill, answer as { status?: string } | null);
  }
  return skipBillResult({ bill, plan, today: day, appUrl });
}

/**
 * "Istorija plaćanja": what was paid and what was skipped, by due date. A moved
 * instalment is found by its usual date too: a rent that was due on 30 November
 * and paid on 2 December is still November's.
 */
async function listPaymentHistory(
  { db, appUrl }: Deps,
  familyId: string,
  args: { from: string; to: string; payment_id?: string },
) {
  assertRange(args.from, args.to, 366);
  const bill = args.payment_id ? (await loadBill(db, familyId, args.payment_id)).bill : null;
  const inRange = (column: string) => `and(${column}.gte.${args.from},${column}.lte.${args.to})`;
  const history = await allPages<BillHistoryRow>((start, end) => {
    const query = db
      .from("payment_history")
      .select(
        "payment_id, name, amount, currency, original_amount, exchange_rate, due_date, occurrence_date, status, note, paid_date, payments(name)",
      )
      .eq("family_id", familyId)
      .or(`${inRange("due_date")},${inRange("occurrence_date")}`);
    return (bill ? query.eq("payment_id", bill.id) : query)
      .order("due_date", { ascending: false })
      .order("id")
      .range(start, end)
      .overrideTypes<BillHistoryRow[], { merge: false }>();
  });
  return billHistoryAnswer({ appUrl, from: args.from, to: args.to, rows: history });
}

// ──── Incomes ────

const INCOME_COLUMNS = "id, name, amount, day_of_month, person_id, active";
const INCOME_ENTRY_COLUMNS =
  "id, income_id, person_id, name, amount, month, received_on, is_one_time";

/** Every regular income, and what came for one month, as the incomes sheet loads them. */
async function loadIncomes(db: Db, familyId: string, month: string) {
  const [incomes, entries] = await Promise.all([
    db
      .from("incomes")
      .select(INCOME_COLUMNS)
      .eq("family_id", familyId)
      .order("day_of_month")
      .order("created_at"),
    db
      .from("income_entries")
      .select(INCOME_ENTRY_COLUMNS)
      .eq("family_id", familyId)
      .eq("month", month)
      .order("received_on", { nullsFirst: false })
      .order("created_at"),
  ]);
  return { incomes: rows(incomes) as RegularIncome[], entries: rows(entries) as IncomeEntry[] };
}

async function listIncomes(
  { db, callerId, appUrl }: Deps,
  familyId: string,
  asked: string | undefined,
) {
  const now = new Date();
  const month = asked ? assertMonth(asked, "month") : belgradeToday(now).date.slice(0, 7);
  const [members, loaded] = await Promise.all([
    loadMembers(db, familyId),
    loadIncomes(db, familyId, month),
  ]);
  return incomesAnswer({ now, appUrl, callerId, month, members, ...loaded });
}

/** `useConfirmIncome`, but never over an income that is confirmed already. */
async function confirmIncome(
  { db, appUrl }: Deps,
  familyId: string,
  incomeId: string,
  args: ConfirmIncomeArgs,
) {
  const [found, everyone] = await Promise.all([
    db
      .from("incomes")
      .select(`${INCOME_COLUMNS}, income_entries(month, amount, received_on)`)
      .eq("family_id", familyId)
      .eq("id", assertIncomeId(incomeId))
      .maybeSingle(),
    loadMembers(db, familyId),
  ]);
  const regular = row(found) as Parameters<typeof planConfirmIncome>[0] | null;
  if (!regular) throw noSuchIncome(incomeId);
  const day = today();
  const income = planConfirmIncome(regular, args, day);
  const saved = await db
    .from("income_entries")
    .insert({ family_id: familyId, ...income })
    .select("id")
    .single();
  // Somebody confirmed it since the read.
  if (saved.error?.code === "23505") {
    throw alreadyConfirmed(regular.name, income.month, null, day);
  }
  return newIncomeResult({
    income,
    entryId: insertedId(saved),
    expected: regular.amount,
    members: namedMembers(everyone),
    today: day,
    appUrl,
  });
}

/** `useAddOneTimeIncome`. */
async function addIncome(
  { db, appUrl }: Deps,
  familyId: string,
  args: AddIncomeArgs & { received_on?: string },
) {
  const day = today();
  const came = incomeDay(args.received_on, "received_on", day);
  const [everyone, loaded] = await Promise.all([
    loadMembers(db, familyId),
    loadIncomes(db, familyId, came.slice(0, 7)),
  ]);
  const members = namedMembers(everyone);
  const income = prepareAddIncome(args, came, { ...loaded, members, today: day });
  const entryId = insertedId(
    await db
      .from("income_entries")
      .insert({ family_id: familyId, ...income })
      .select("id")
      .single(),
  );
  return newIncomeResult({ income, entryId, expected: null, members, today: day, appUrl });
}

/** `useUpdateIncomeEntry`, with only the columns that change. */
async function changeIncome(
  { db, appUrl }: Deps,
  familyId: string,
  entryId: string,
  args: ChangeIncomeArgs,
) {
  const [found, everyone] = await Promise.all([
    db
      .from("income_entries")
      .select(INCOME_ENTRY_COLUMNS)
      .eq("family_id", familyId)
      .eq("id", assertIncomeEntryId(entryId))
      .maybeSingle(),
    loadMembers(db, familyId),
  ]);
  const entry = row(found) as IncomeEntry | null;
  if (!entry) throw noSuchIncomeEntry(entryId);
  const members = namedMembers(everyone);
  const day = today();
  const patch = planChangeIncome(entry, args, { members, today: day });
  assertOneUpdated(
    "income_entries",
    await db
      .from("income_entries")
      .update(patch)
      .eq("family_id", familyId)
      .eq("id", entry.id)
      .select("id"),
  );
  return changeIncomeResult({ entry, patch, members, today: day, appUrl });
}
