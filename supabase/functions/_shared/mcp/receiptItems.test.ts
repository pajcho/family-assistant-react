import { describe, expect, it } from "vitest";

import {
  LINES_WITH_IDS,
  RECEIPT_ITEM_LIMIT,
  RECEIPT_LINK_LIMIT,
  receiptItemsAnswer,
  type ReceiptItemRow,
  type ReceiptItemsInput,
  receiptLinkIds,
  type ReceiptLinkRow,
  receiptLinksAnswer,
} from "./receiptItems.ts";

const APP = "https://pajcho.github.io/family-assistant-react";

const line = (
  name: string,
  total: number,
  spentOn: string,
  extra: {
    quantity?: number | null;
    merchant?: string | null;
    receipt?: string;
    expense?: string;
  } = {},
): ReceiptItemRow => ({
  receipt_id: extra.receipt ?? spentOn,
  name,
  quantity: extra.quantity === undefined ? 1 : extra.quantity,
  total,
  expenses: {
    id: extra.expense ?? `expense of ${spentOn}`,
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
              expense_ids: ["expense of 2026-11-28", "expense of 2026-11-03"],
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
              expense_ids: ["expense of 2026-12-05"],
            },
          ],
        },
      ],
    });
  });

  it("says which expenses the words are on, newest first, when one call gives all their links", () => {
    const beer = (count: number) =>
      Array.from({ length: count }, (_, i) =>
        line("PIVO JELEN 0.5L", 80, `2026-12-${String(i + 1).padStart(2, "0")}`),
      );
    const most = beer(RECEIPT_LINK_LIMIT);
    // Neither of these counts: another item, and the same one from another shop.
    const others = [
      line("HLEB", 70, "2026-12-19"),
      line("PIVO JELEN 0.5L", 80, "2026-12-20", { merchant: "MAXI" }),
    ];
    const lidlBeer = { words: ["pivo"], shop: "Lidl" };

    // Every line twice, as a receipt prints one item in two places.
    const answer = ask({ ...lidlBeer, rows: [...most, ...others, ...most] });
    expect(answer.months[0].items[0].expense_ids).toEqual(
      most.map((row) => row.expenses.id).reverse(),
    );
    expect(answer).not.toHaveProperty("expense_ids_left_out");

    const tooMany = ask({ ...lidlBeer, rows: beer(RECEIPT_LINK_LIMIT + 1) });
    expect(tooMany.months[0].items[0]).not.toHaveProperty("expense_ids");
    expect(tooMany.expense_ids_left_out).toContain("11 lines on 11 of them");
  });

  it("leaves the expenses out of a long answer, and of one about every item", () => {
    const oneReceipt = (count: number) =>
      Array.from({ length: count }, (_, i) => line(`HLEB ${i}`, 70, "2026-12-05"));
    const items = (answer: ReturnType<typeof ask>) => answer.months[0].items;

    const words = ["hleb"];
    expect(items(ask({ words, rows: oneReceipt(LINES_WITH_IDS) }))[0].expense_ids).toHaveLength(1);
    const long = ask({ words, rows: oneReceipt(LINES_WITH_IDS + 1) });
    expect(items(long)[0]).not.toHaveProperty("expense_ids");
    expect(long.expense_ids_left_out).toContain("101 lines on 1 of them");

    const everything = ask({ rows: oneReceipt(1) });
    expect(items(everything)[0]).not.toHaveProperty("expense_ids");
    expect(everything).not.toHaveProperty("expense_ids_left_out");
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

describe("get_receipt_links", () => {
  const TOYS = "aaaaaaaa-0000-4000-8000-000000000001";
  const BARBER = "aaaaaaaa-0000-4000-8000-000000000002";
  const PAGE = "https://suf.purs.gov.rs/v/?vl=";
  const TOYS_LINK = `${PAGE}A1+b/2=`;
  const EXPENSES: ReceiptLinkRow[] = [
    {
      id: BARBER,
      spent_on: "2026-12-10",
      amount: 1200,
      merchant: null,
      receipt_url: null,
      receipts: null,
    },
    {
      id: TOYS,
      spent_on: "2026-12-12",
      amount: 4990,
      merchant: "DEXY CO",
      receipt_url: TOYS_LINK,
      receipts: { total_amount: 4990, issued_on: "2026-12-12" },
    },
  ];

  it("gives each link with its shop, date and amount, in the order asked", () => {
    const aliases = [{ merchant: "DEXY CO", display_name: "Prodavnica igračaka" }];
    expect(receiptLinksAnswer([TOYS, BARBER], EXPENSES, aliases)).toEqual({
      receipts: [
        {
          expense_id: TOYS,
          date: "2026-12-12",
          shop: "Prodavnica igračaka",
          amount_rsd: 4990,
          receipt_link: `${PAGE}A1%2Bb%2F2%3D`,
        },
        // Typed by hand, so there is no receipt to open.
        {
          expense_id: BARBER,
          date: "2026-12-10",
          shop: null,
          amount_rsd: 1200,
          receipt_link: null,
        },
      ],
    });
  });

  it("adds the day and total of the receipt itself when the expense has others", () => {
    // One part of a split receipt, on an expense typed for another day.
    const receipts = { total_amount: 6480, issued_on: "2026-12-11" };
    expect(receiptLinksAnswer([TOYS], [{ ...EXPENSES[1], receipts }], []).receipts[0]).toEqual({
      expense_id: TOYS,
      date: "2026-12-12",
      shop: "DEXY CO",
      amount_rsd: 4990,
      receipt_date: "2026-12-11",
      receipt_total_rsd: 6480,
      receipt_link: `${PAGE}A1%2Bb%2F2%3D`,
    });
  });

  it("leaves a link that was scanned percent-encoded as it is", () => {
    const scanned = `${PAGE}A1%2bb%2F2%3D`;
    const rows = [{ ...EXPENSES[1], receipt_url: scanned }];
    expect(receiptLinksAnswer([TOYS], rows, []).receipts[0].receipt_link).toBe(scanned);
  });

  it("refuses the whole call for an expense the family does not have", () => {
    expect(() => receiptLinksAnswer([TOYS, BARBER], [EXPENSES[0]], [])).toThrow(
      `No expense with expense_id "${TOYS}".`,
    );
  });

  it("takes 1 to 10 ids and loads each once", () => {
    expect(receiptLinkIds([TOYS, TOYS.toUpperCase(), BARBER])).toEqual([TOYS, BARBER]);
    expect(() => receiptLinkIds([])).toThrow("expense_ids is empty: pass 1 to 10 ids.");
    expect(() => receiptLinkIds(Array(11).fill(TOYS))).toThrow(
      "At most 10 expense_ids per call; this call has 11.",
    );
    expect(() => receiptLinkIds(["račun od subote"])).toThrow(
      'No expense with expense_id "račun od subote".',
    );
  });
});
