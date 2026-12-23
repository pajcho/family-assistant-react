// supabase/functions/_shared/mcp/receiptItems.ts
//
// What list_receipt_items answers: the single items on scanned receipts, for
// questions like "how much did we spend on beer each month". Item names are as
// the shop prints them, so a text match alone cannot know that "LAV PREMIUM
// LIM" is a beer. The answer therefore keeps every distinct name per month
// with its own total: the AI app drops the false matches and can still add up.
//
// Pure: no Supabase client and no Deno globals, so vitest runs it as is.

import { transliterateToLatin } from "../receipt/transliterate.ts";
import { foldLoose } from "./names.ts";
import { appLinks } from "./reads.ts";
import { ToolError } from "./results.ts";

/** A receipt line an expense claims; a line nobody claimed is not family spending. */
export interface ReceiptItemRow {
  receipt_id: string;
  name: string;
  quantity: number | null;
  total: number;
  expenses: { spent_on: string; merchant: string | null };
}

export interface ShopAliasRow {
  merchant: string;
  display_name: string;
}

/** At most this many item rows in one answer; every month's total still covers them all. */
export const RECEIPT_ITEM_LIMIT = 250;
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

export function receiptItemsAnswer(input: ReceiptItemsInput) {
  const words = foldedWords(input.words ?? []);
  const [shop] = input.shop ? foldedWords([input.shop]) : [null];
  const aliases = new Map(input.aliases.map((a) => [a.merchant, a.display_name]));
  const shopName = (row: ReceiptItemRow) =>
    aliases.get(row.expenses.merchant ?? "") ?? row.expenses.merchant ?? null;

  const inShop = input.rows.filter(
    (row) =>
      !shop || hasWord(shopName(row) ?? "", shop) || hasWord(row.expenses.merchant ?? "", shop),
  );
  const found = inShop.filter(
    (row) => words.length === 0 || words.some((word) => hasWord(row.name, word)),
  );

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
