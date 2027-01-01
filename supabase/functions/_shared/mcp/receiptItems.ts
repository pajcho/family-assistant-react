// supabase/functions/_shared/mcp/receiptItems.ts
//
// What list_receipt_items answers: the single items on scanned receipts, for
// questions like "how much did we spend on beer each month". Item names are as
// the shop prints them, so a text match alone cannot know that "LAV PREMIUM
// LIM" is a beer. The answer therefore keeps every distinct name per month
// with its own total: the AI app drops the false matches and can still add up.
//
// And what get_receipt_links answers: the link of a receipt found that way. A
// link is about 800 characters, so a list of items or expenses never holds one.
//
// Pure: no Supabase client and no Deno globals, so vitest runs it as is.

import { transliterateToLatin } from "../receipt/transliterate.ts";
import { assertExpenseId, noSuchExpense, receiptLinkToCopy } from "./moneyChanges.ts";
import { foldLoose } from "./names.ts";
import { appLinks, type ShopAliasRow, shopNames } from "./reads.ts";
import { ToolError } from "./results.ts";

/** A receipt line an expense claims; a line nobody claimed is not family spending. */
export interface ReceiptItemRow {
  receipt_id: string;
  name: string;
  quantity: number | null;
  total: number;
  expenses: { id: string; spent_on: string; merchant: string | null };
}

/** At most this many item rows in one answer; every month's total still covers them all. */
export const RECEIPT_ITEM_LIMIT = 250;
/**
 * At most this many links in one answer. A search by words that finds items of
 * this many expenses or fewer also says which ones they are.
 */
export const RECEIPT_LINK_LIMIT = 10;
/** And at most this many lines, since the ids make each item half as long again. */
export const LINES_WITH_IDS = 100;
/** Room for a long list of brands: an AI app asked for beer sent 52. */
const MAX_WORDS = 100;

export interface ReceiptItemsInput {
  appUrl: string;
  from: string;
  to: string;
  /** An item counts when its name has any of these. All items when left out. */
  words?: string[];
  shop?: string;
  rows: ReceiptItemRow[];
  aliases: ShopAliasRow[];
}

/** Whether `text` has `wanted` at the start of a word: "lav" finds "LAV PREMIUM", not "SLAVINA". */
function hasWord(text: string, wanted: string): boolean {
  return ` ${foldLoose(text)}`.includes(` ${wanted}`);
}

/** Search words the way item names are stored: Latin script, case and diacritics ignored. */
function foldedWords(words: string[]): string[] {
  if (words.length > MAX_WORDS) {
    throw new ToolError(`At most ${MAX_WORDS} words per call; this call has ${words.length}.`);
  }
  return words.map((word) => {
    const folded = foldLoose(transliterateToLatin(word));
    if (!folded) throw new ToolError(`"${word}" is not a word to look for.`);
    return folded;
  });
}

const cents = (value: number) => Math.round(value * 100) / 100;

/** The expenses these lines are on, each once, the newest first. */
function expenseIds(rows: ReceiptItemRow[]): string[] {
  const newestFirst = [...rows].sort((a, b) =>
    b.expenses.spent_on.localeCompare(a.expenses.spent_on),
  );
  return [...new Set(newestFirst.map((row) => row.expenses.id))];
}

export function receiptItemsAnswer(input: ReceiptItemsInput) {
  const words = foldedWords(input.words ?? []);
  const [shop] = input.shop ? foldedWords([input.shop]) : [null];
  const nameOf = shopNames(input.aliases);
  const shopName = (row: ReceiptItemRow) => nameOf(row.expenses.merchant);

  const inShop = input.rows.filter(
    (row) =>
      !shop || hasWord(shopName(row) ?? "", shop) || hasWord(row.expenses.merchant ?? "", shop),
  );
  const found = inShop.filter(
    (row) => words.length === 0 || words.some((word) => hasWord(row.name, word)),
  );
  // Not without words, which is a question about every item, not about some receipts.
  const onExpenses = words.length > 0 ? expenseIds(found).length : 0;
  const withIds =
    onExpenses > 0 && onExpenses <= RECEIPT_LINK_LIMIT && found.length <= LINES_WITH_IDS;
  // Without a word about it an AI app takes the receipts by their shop instead.
  const idsLeftOut =
    onExpenses > 0 && !withIds
      ? {
          expense_ids_left_out: `Too much to name the expenses: ${found.length} lines on ${onExpenses} of them. To know which ones, ask again with shorter dates, or with fewer or more exact words. list_expenses does not say what was bought.`,
        }
      : {};

  const months = new Map<string, Map<string, ReceiptItemRow[]>>();
  for (const row of found) {
    const month = row.expenses.spent_on.slice(0, 7);
    const names = months.get(month) ?? new Map<string, ReceiptItemRow[]>();
    names.set(row.name, [...(names.get(row.name) ?? []), row]);
    months.set(month, names);
  }
  const all = [...months.entries()].flatMap(([month, names]) =>
    [...names.entries()].map(([name, rows]) => ({
      month,
      item: {
        name,
        quantity: Math.round(rows.reduce((sum, r) => sum + (r.quantity ?? 1), 0) * 1000) / 1000,
        total_rsd: cents(rows.reduce((sum, r) => sum + r.total, 0)),
        last_bought: rows.map((r) => r.expenses.spent_on).sort()[rows.length - 1],
        shops: [...new Set(rows.map(shopName).filter((s) => s !== null))],
        ...(withIds ? { expense_ids: expenseIds(rows) } : {}),
      },
    })),
  );
  const shown = all
    .sort((a, b) => b.item.total_rsd - a.item.total_rsd)
    .slice(0, RECEIPT_ITEM_LIMIT);

  // Nothing from that shop: the names to pick from, since a receipt says
  // "NICEFOODS DOO" where the member says McDonald's.
  const otherShops =
    shop && inShop.length === 0
      ? { shops_in_range: [...new Set(input.rows.map(shopName).filter((s) => s !== null))].sort() }
      : {};
  return {
    from: input.from,
    to: input.to,
    receipts_with_items: new Set(input.rows.map((row) => row.receipt_id)).size,
    total_rsd: cents(found.reduce((sum, row) => sum + row.total, 0)),
    ...(all.length > shown.length ? { truncated: true } : {}),
    ...idsLeftOut,
    ...otherShops,
    link: appLinks(input.appUrl).expenses,
    months: [...months.keys()].sort().map((month) => ({
      month,
      total_rsd: cents(
        [...(months.get(month)?.values() ?? [])].flat().reduce((sum, row) => sum + row.total, 0),
      ),
      items: shown.filter((entry) => entry.month === month).map((entry) => entry.item),
    })),
  };
}

export interface ReceiptLinkRow {
  id: string;
  spent_on: string;
  amount: number;
  merchant: string | null;
  receipt_url: string | null;
  receipts: { total_amount: number; issued_on: string } | null;
}

/** The ids get_receipt_links loads, each once. */
export function receiptLinkIds(ids: string[]): string[] {
  if (ids.length === 0) {
    throw new ToolError(`expense_ids is empty: pass 1 to ${RECEIPT_LINK_LIMIT} ids.`);
  }
  if (ids.length > RECEIPT_LINK_LIMIT) {
    throw new ToolError(
      `At most ${RECEIPT_LINK_LIMIT} expense_ids per call; this call has ${ids.length}.`,
    );
  }
  return [...new Set(ids.map(assertExpenseId))];
}

/**
 * The link behind the app's "Otvori račun", for each expense asked for. An
 * expense that is a part of its receipt, or got it later, has an amount or a
 * day of its own, so the receipt's then stand next to them.
 */
export function receiptLinksAnswer(ids: string[], rows: ReceiptLinkRow[], aliases: ShopAliasRow[]) {
  const nameOf = shopNames(aliases);
  return {
    receipts: ids.map((id) => {
      const expense = rows.find((row) => row.id === id);
      if (!expense) throw noSuchExpense(id);
      const receipt = expense.receipts;
      return {
        expense_id: id,
        date: expense.spent_on,
        shop: nameOf(expense.merchant),
        amount_rsd: expense.amount,
        ...(receipt && receipt.issued_on !== expense.spent_on
          ? { receipt_date: receipt.issued_on }
          : {}),
        ...(receipt && receipt.total_amount !== expense.amount
          ? { receipt_total_rsd: receipt.total_amount }
          : {}),
        // Null for an expense without a fiscal receipt.
        receipt_link: expense.receipt_url && receiptLinkToCopy(expense.receipt_url),
      };
    }),
  };
}
