import { describe, expect, it } from "vitest";

import {
  RECEIPT_ITEM_LIMIT,
  receiptItemsAnswer,
  type ReceiptItemRow,
  type ReceiptItemsInput,
} from "./receiptItems.ts";

const APP = "https://pajcho.github.io/family-assistant-react";

const line = (
  name: string,
  total: number,
  spentOn: string,
  extra: { quantity?: number | null; merchant?: string | null; receipt?: string } = {},
): ReceiptItemRow => ({
  receipt_id: extra.receipt ?? spentOn,
  name,
  quantity: extra.quantity === undefined ? 1 : extra.quantity,
  total,
  expenses: {
    spent_on: spentOn,
    merchant: extra.merchant === undefined ? "LIDL SRBIJA" : extra.merchant,
  },
});

const ROWS = [
  line("PIVO JELEN 0.5L", 539.94, "2026-11-28", { quantity: 6 }),
  line("PIVO JELEN 0.5L", 179.98, "2026-11-03", { quantity: 2, merchant: "STEFAN PRO 95" }),
  line("LAV PREMIUM LIM", 320, "2026-12-05", { quantity: 4 }),
  line("SLAVINA ZA KADU", 4500, "2026-12-05"),
  line("Šargarepa kg", 55.55, "2026-12-05", { quantity: 0.456 }),
  line("ĐUMBIR", 90, "2026-12-06", { quantity: null, merchant: null }),
];

const ask = (args: Partial<ReceiptItemsInput> = {}) =>
  receiptItemsAnswer({
    appUrl: APP,
    from: "2026-11-01",
    to: "2026-12-20",
    rows: ROWS,
    aliases: [{ merchant: "STEFAN PRO 95", display_name: "Market kod škole" }],
    ...args,
  });

describe("list_receipt_items", () => {
  it("adds up any of the words by month, each printed name on its own", () => {
    expect(ask({ words: ["pivo", "lav"] })).toEqual({
      from: "2026-11-01",
      to: "2026-12-20",
      receipts_with_items: 4,
      total_rsd: 1039.92,
      link: `${APP}/money?tab=expenses`,
      months: [
        {
          month: "2026-11",
          total_rsd: 719.92,
          items: [
            {
              name: "PIVO JELEN 0.5L",
              quantity: 8,
              total_rsd: 719.92,
              last_bought: "2026-11-28",
              shops: ["LIDL SRBIJA", "Market kod škole"],
            },
          ],
        },
        {
          month: "2026-12",
          total_rsd: 320,
          items: [
            {
              name: "LAV PREMIUM LIM",
              quantity: 4,
              total_rsd: 320,
              last_bought: "2026-12-05",
              shops: ["LIDL SRBIJA"],
            },
          ],
        },
      ],
    });
  });

  it.each([
    ["without diacritics", "sargarepa", "Šargarepa kg"],
    ["in Cyrillic", "шаргарепа", "Šargarepa kg"],
    ["with đ typed as d", "dumbir", "ĐUMBIR"],
  ])("finds a word written %s", (_label, word, name) => {
    const { months } = ask({ words: [word] });
    expect(months.flatMap((m) => m.items.map((i) => i.name))).toEqual([name]);
  });

  it("finds a shop by the family's name or the receipt's, and lists the shops when neither fits", () => {
    expect(ask({ shop: "market kod skole" }).total_rsd).toBe(179.98);
    expect(ask({ shop: "Stefan" }).total_rsd).toBe(179.98);
    expect(ask({ shop: "Maxi" })).toMatchObject({
      total_rsd: 0,
      shops_in_range: ["LIDL SRBIJA", "Market kod škole"],
      months: [],
    });
  });

  it("says when the list was cut, with the totals still whole", () => {
    const rows = Array.from({ length: RECEIPT_ITEM_LIMIT + 5 }, (_, i) =>
      line(`ARTIKAL ${i}`, i + 1, "2026-12-05"),
    );
    const answer = ask({ rows });
    expect(answer.truncated).toBe(true);
    expect(answer.months[0].items).toHaveLength(RECEIPT_ITEM_LIMIT);
    // The cheapest ones are left out.
    expect(answer.months[0].items.at(-1)).toMatchObject({ name: "ARTIKAL 5" });
    expect(answer.months[0].total_rsd).toBe((rows.length * (rows.length + 1)) / 2);
  });

  it("refuses a word that would match everything", () => {
    expect(() => ask({ words: ["pivo", "?"] })).toThrow('"?" is not a word to look for.');
  });
});
