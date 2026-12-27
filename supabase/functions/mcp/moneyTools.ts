// supabase/functions/mcp/moneyTools.ts
//
// The money tools besides the plain reads and add_expense: items and links of
// saved receipts, a change to an expense, paying a bill and saving a fiscal
// receipt. The rules and the answers are in _shared/mcp/moneyChanges.ts and
// _shared/mcp/receiptItems.ts; this file loads the rows and sends the planned
// writes. Deleting an expense and undoing a payment stay in the app.

import type { McpServer } from "npm:@modelcontextprotocol/server@2.6.0";
import { z } from "npm:zod@4.6.7";

import { assertDate, assertRange } from "../_shared/mcp/dates.ts";
import {
  addReceiptResult,
  assertBillId,
  assertExpenseId,
  billBookedOn,
  billMoney,
  type ChangeExpenseArgs,
  changeExpenseResult,
  EXPENSE_REMOVABLE,
  noSuchBill,
  noSuchExpense,
  type PayBillAnswer,
  type PayBillArgs,
  payBillParams,
  payBillResult,
  planChangeExpense,
  planPayBill,
  prepareChangeExpense,
  receiptAlreadySaved,
  receiptCategory,
  receiptFromParsed,
  receiptFromStored,
  receiptLink,
  receiptLinkPattern,
  receiptPartlySaved,
  type ReceiptToSave,
  sameReceipt,
  saveReceiptParams,
  type StoredBill,
  type StoredExpense,
  type StoredReceipt,
} from "../_shared/mcp/moneyChanges.ts";
import { resolveByName } from "../_shared/mcp/names.ts";
import {
  type ReceiptItemRow,
  receiptItemsAnswer,
  receiptLinkIds,
  type ReceiptLinkRow,
  receiptLinksAnswer,
} from "../_shared/mcp/receiptItems.ts";
import { MemberRefusal, ToolError } from "../_shared/mcp/results.ts";
import { READ_TOOL_TEXTS, WRITE_TOOL_TEXTS } from "../_shared/mcp/texts.ts";
import { namedMembers, oneLine } from "../_shared/mcp/writes.ts";
import type { PaymentOverrideRow } from "../_shared/money.ts";
import { loadReceipt, ReceiptFetchError, validateReceiptUrl } from "../_shared/receipt/fetch.ts";
import { ReceiptParseError } from "../_shared/receipt/parse.ts";
import {
  allPages,
  assertOneUpdated,
  DataError,
  type Db,
  type Deps,
  fetchRate,
  loadCategories,
  loadMembers,
  loadShopAliases,
  row,
  rows,
  today,
} from "./db.ts";
import { readTool, writeTool } from "./register.ts";

export function registerMoneyTools(server: McpServer, deps: Deps): void {
  const r = READ_TOOL_TEXTS;
  const w = WRITE_TOOL_TEXTS;

  readTool(
    server,
    deps,
    "list_receipt_items",
    z.object({
      from: z.string().describe(r.list_receipt_items.args.from),
      to: z.string().describe(r.list_receipt_items.args.to),
      words: z.array(z.string()).optional().describe(r.list_receipt_items.args.words),
      shop: z.string().optional().describe(r.list_receipt_items.args.shop),
    }),
    (family, args) => listReceiptItems(deps, family, args),
  );

  readTool(
    server,
    deps,
    "get_receipt_links",
    z.object({ expense_ids: z.array(z.string()).describe(r.get_receipt_links.args.expense_ids) }),
    (family, args) => getReceiptLinks(deps, family, args.expense_ids),
  );

  writeTool(
    server,
    deps,
    "change_expense",
    "change",
    z.object({
      expense_id: z.string().describe(w.change_expense.args.expense_id),
      new_amount: z.number().optional().describe(w.change_expense.args.new_amount),
      new_currency: z
        .enum(["RSD", "EUR", "USD"])
        .optional()
        .describe(w.change_expense.args.new_currency),
      new_date: z.string().optional().describe(w.change_expense.args.new_date),
      new_category: z.string().optional().describe(w.change_expense.args.new_category),
      new_person: z.string().optional().describe(w.change_expense.args.new_person),
      new_note: z.string().optional().describe(w.change_expense.args.new_note),
      remove: z.array(z.enum(EXPENSE_REMOVABLE)).optional().describe(w.change_expense.args.remove),
    }),
    (family, args) => changeExpense(deps, family, args.expense_id, args),
  );

  writeTool(
    server,
    deps,
    "mark_payment_paid",
    "change",
    z.object({
      payment_id: z.string().describe(w.mark_payment_paid.args.payment_id),
      due_date: z.string().describe(w.mark_payment_paid.args.due_date),
      amount: z.number().optional().describe(w.mark_payment_paid.args.amount),
    }),
    (family, args) => markPaymentPaid(deps, family, args.payment_id, args),
  );

  writeTool(
    server,
    deps,
    "add_receipt",
    "add",
    z.object({
      link: z.string().describe(w.add_receipt.args.link),
      category: z.string().optional().describe(w.add_receipt.args.category),
      person: z.string().optional().describe(w.add_receipt.args.person),
      note: z.string().optional().describe(w.add_receipt.args.note),
    }),
    (family, args) => addReceipt(deps, family, args),
  );
}

/** The lines expenses claim, dated by their expense, as the ledger counts them. */
async function listReceiptItems(
  { db, appUrl }: Deps,
  familyId: string,
  args: { from: string; to: string; words?: string[]; shop?: string },
) {
  assertRange(args.from, args.to, 366);
  const [items, aliases] = await Promise.all([
    allPages<ReceiptItemRow>((start, end) =>
      db
        .from("receipt_items")
        .select("receipt_id, name, quantity, total, expenses!inner(id, spent_on, merchant)")
        .eq("family_id", familyId)
        .gte("expenses.spent_on", args.from)
        .lte("expenses.spent_on", args.to)
        .order("id")
        .range(start, end)
        .overrideTypes<ReceiptItemRow[], { merge: false }>(),
    ),
    loadShopAliases(db, familyId),
  ]);
  return receiptItemsAnswer({ ...args, appUrl, rows: items, aliases });
}

async function getReceiptLinks({ db }: Deps, familyId: string, expenseIds: string[]) {
  const ids = receiptLinkIds(expenseIds);
  const [found, aliases] = await Promise.all([
    db
      .from("expenses")
      .select("id, spent_on, amount, merchant, receipt_url, receipts(total_amount, issued_on)")
      .eq("family_id", familyId)
      .in("id", ids)
      .overrideTypes<ReceiptLinkRow[], { merge: false }>(),
    loadShopAliases(db, familyId),
  ]);
  return receiptLinksAnswer(ids, rows(found), aliases);
}

const EXPENSE_COLUMNS =
  "id, amount, currency, original_amount, exchange_rate, spent_on, category_id, person_id, note, merchant, source, payment_id, parent_expense_id";

/** `useUpdateExpense`, with only the columns that change. */
async function changeExpense(
  { db, appUrl, authorization }: Deps,
  familyId: string,
  expenseId: string,
  args: ChangeExpenseArgs,
) {
  const id = assertExpenseId(expenseId);
  const [found, allMembers, categories, aliases] = await Promise.all([
    db
      .from("expenses")
      .select(EXPENSE_COLUMNS)
      .eq("family_id", familyId)
      .eq("id", id)
      .maybeSingle(),
    loadMembers(db, familyId),
    loadCategories(db, familyId),
    loadShopAliases(db, familyId),
  ]);
  const expense = row(found) as StoredExpense | null;
  if (!expense) throw noSuchExpense(expenseId);

  const members = namedMembers(allMembers);
  const ctx = { categories, members, aliases, today: today() };
  const planned = prepareChangeExpense(expense, args, ctx);
  const rate = planned.money?.rateDate
    ? await fetchRate(
        authorization,
        planned.money.currency,
        planned.money.rateDate,
        "upiši iznos u RSD",
      )
    : null;
  const patch = planChangeExpense(expense, planned, rate);
  assertOneUpdated(
    "expenses",
    await db
      .from("expenses")
      .update(patch)
      .eq("family_id", familyId)
      .eq("id", expense.id)
      // One that got a receipt since the read belongs to the receipt now.
      .eq("source", expense.source)
      .select("id"),
  );
  return changeExpenseResult({ expense, patch, ...ctx, appUrl });
}

const BILL_COLUMNS =
  "id, name, amount, currency, original_amount, exchange_rate, due_date, due_anchor_day, is_recurring, recurrence_period, recurrence_interval, remaining_occurrences, is_variable_amount, is_paid, is_paused, category_id";

/** Like `useMarkPaymentPaid`, through the `pay_bill` database function. */
async function markPaymentPaid(
  { db, appUrl, authorization }: Deps,
  familyId: string,
  paymentId: string,
  args: PayBillArgs,
) {
  const id = assertBillId(paymentId);
  const dueDate = assertDate(args.due_date, "due_date");
  const [found, paidBefore, overrides, categories] = await Promise.all([
    db.from("payments").select(BILL_COLUMNS).eq("family_id", familyId).eq("id", id).maybeSingle(),
    db
      .from("payment_history")
      .select("id")
      .eq("family_id", familyId)
      .eq("payment_id", id)
      .eq("due_date", dueDate)
      .eq("status", "paid")
      .limit(1),
    db
      .from("payment_overrides")
      .select("payment_id, occurrence_date, action, override_date")
      .eq("family_id", familyId)
      .eq("payment_id", id),
    loadCategories(db, familyId),
  ]);
  const bill = row(found) as StoredBill | null;
  if (!bill) throw noSuchBill(paymentId);

  const day = today();
  const plan = planPayBill(
    bill,
    rows(overrides) as PaymentOverrideRow[],
    rows(paidBefore).length > 0,
    args,
    day,
  );
  const rate =
    plan.currency === "RSD"
      ? null
      : await fetchRate(
          authorization,
          plan.currency,
          day,
          "označi u aplikaciji, gde se kurs može upisati ručno",
        );
  const money = billMoney(plan, rate);
  const answer = row(await db.rpc("pay_bill", payBillParams(bill, plan, money)));
  return payBillResult({
    bill,
    plan,
    money,
    bookedOn: billBookedOn(bill, plan, answer as PayBillAnswer | null, day),
    category: categories.find((c) => c.id === bill.category_id)?.name ?? null,
    today: day,
    appUrl,
  });
}

/** What the scan dialog does with a link: the stored receipt first, then the tax office's page. */
async function addReceipt(
  { db, appUrl }: Deps,
  familyId: string,
  args: { link: string; category?: string; person?: string; note?: string },
) {
  const valid = validateReceiptUrl(args.link);
  const link = "url" in valid ? receiptLink(valid.url) : null;
  if (!link) {
    throw new ToolError(
      "link must be the whole address in the receipt's QR code: https://suf.purs.gov.rs/v/?vl=... Without it, use add_expense, or the member scans the receipt in the app.",
    );
  }
  const anySpelling = receiptLinkPattern(link);
  const [stored, holders, members, categories] = await Promise.all([
    db
      .from("receipts")
      .select(
        "receipt_url, merchant, pib, company_name, store_name, total_amount, issued_on, receipt_items(idx, name, expense_id), expenses(id, spent_on)",
      )
      .eq("family_id", familyId)
      .like("receipt_url", anySpelling)
      .limit(10),
    db
      .from("expenses")
      .select("receipt_url, spent_on")
      .eq("family_id", familyId)
      .like("receipt_url", anySpelling)
      .limit(10),
    loadMembers(db, familyId),
    loadCategories(db, familyId),
  ]);
  const known = (rows(stored) as StoredReceipt[]).find((r) => sameReceipt(r.receipt_url, link));
  const holder = rows(holders).find((e) => sameReceipt(e.receipt_url as string, link));
  // Also when `known` lost its expenses: one receipt can be stored under two spellings.
  if (holder && !known?.expenses.length) throw receiptAlreadySaved(holder.spent_on);
  // The names first: a wrong one must not cost a request to the tax office.
  const person = args.person ? resolveByName(namedMembers(members), args.person, "member") : null;
  if (args.category) resolveByName(categories, args.category, "category");

  // One stored with no lines is read again, and saved under the link it has.
  const receipt =
    (known && receiptFromStored(known)) ?? (await fetchReceipt(db, known?.receipt_url ?? link));
  const [remembered, aliases] = receipt.merchant
    ? await Promise.all([
        lastShopCategory(db, familyId, receipt.merchant),
        loadShopAliases(db, familyId, receipt.merchant),
      ])
    : [null, []];
  const category = receiptCategory({ receipt, asked: args.category, remembered, categories });
  const note = oneLine(args.note);

  const saved = await db.rpc(
    "save_receipt_expense",
    saveReceiptParams({ receipt, category, person, note }),
  );
  // Somebody saved the same receipt since the read, whole or in part.
  if (saved.error?.code === "23505") throw receiptAlreadySaved(null);
  if (saved.error?.code === "PT409") throw receiptPartlySaved();
  const answer = row(saved) as { status?: string; expense_id?: string } | null;
  if (answer?.status === "duplicate") throw receiptAlreadySaved(null);
  if (answer?.status !== "saved" || !answer.expense_id) {
    throw new DataError("save_receipt_expense saved nothing");
  }
  return addReceiptResult({
    receipt,
    expenseId: answer.expense_id,
    category,
    person,
    note,
    shopAlias: aliases[0]?.display_name ?? null,
    today: today(),
    appUrl,
  });
}

/** `useMerchantCategory`: the category of the shop's latest expense that has one. */
async function lastShopCategory(
  db: Db,
  familyId: string,
  merchant: string,
): Promise<string | null> {
  const [latest] = rows(
    await db
      .from("expenses")
      .select("category_id")
      .eq("family_id", familyId)
      .eq("merchant", merchant)
      .not("category_id", "is", null)
      .order("created_at", { ascending: false })
      .limit(1),
  );
  return latest?.category_id ?? null;
}

/**
 * The receipt from the tax office's page, counted against the AI apps' own
 * limit, so an AI app that keeps trying does not use up the member's scans.
 */
async function fetchReceipt(db: Db, url: string): Promise<ReceiptToSave> {
  if (row(await db.rpc("bump_ai_receipt_rate")) !== true) {
    throw new MemberRefusal("Previše računa za kratko vreme. Pokušaj ponovo za desetak minuta.");
  }
  try {
    return receiptFromParsed(await loadReceipt(url), url);
  } catch (error) {
    if (error instanceof ReceiptFetchError || error instanceof ReceiptParseError) {
      throw new MemberRefusal(error.message);
    }
    throw error;
  }
}
