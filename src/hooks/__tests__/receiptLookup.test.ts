import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Before it saves a scanned or pasted receipt, the scan dialog looks whether
 * the family has it. AI apps give a receipt's link percent-encoded, so one that
 * was scanned with a plain link has to be found by that one too.
 */

const mocks = vi.hoisted(() => ({ stored: [] as { receipt_url: string }[] }));

/** Answers a query with the first stored row that every filter on receipt_url lets through. */
function table() {
  let rows = mocks.stored;
  const keep = (column: string, links: string[]) => {
    if (column === "receipt_url") rows = rows.filter((row) => links.includes(row.receipt_url));
    return query;
  };
  const query = {
    select: () => query,
    eq: (column: string, link: string) => keep(column, [link]),
    in: keep,
    limit: () => query,
    maybeSingle: () => Promise.resolve({ data: rows[0] ?? null, error: null }),
  };
  return query;
}

vi.mock("@/lib/supabase", () => ({ supabase: { from: table } }));
vi.mock("@/hooks/useProfile", () => ({ useProfile: () => ({ familyId: "fam-1" }) }));

import { fetchExpenseByReceiptUrl, fetchReceiptByUrl } from "@/hooks/useExpenses";

const PAGE = "https://suf.purs.gov.rs/v/?vl=";
const PLAIN = `${PAGE}A1+b/2=`;
const ENCODED = `${PAGE}A1%2Bb%2F2%3D`;

describe("looking for a receipt by its link", () => {
  beforeEach(() => {
    mocks.stored = [];
  });

  it.each([
    ["the link as it was scanned", PLAIN, PLAIN],
    ["the percent-encoded link of one scanned plain", ENCODED, PLAIN],
    ["the plain link of one scanned percent-encoded", PLAIN, ENCODED],
    ["a link of a till that encodes in lower case", ENCODED, `${PAGE}A1%2bb%2f2%3d`],
  ])("finds it by %s", async (_label, given, stored) => {
    mocks.stored = [{ receipt_url: `${PAGE}B7+c/9=` }, { receipt_url: stored }];
    expect((await fetchReceiptByUrl(given))?.receipt.receipt_url).toBe(stored);
    expect((await fetchExpenseByReceiptUrl("fam-1", given))?.receipt_url).toBe(stored);
  });

  it("finds nothing for a receipt the family does not have", async () => {
    mocks.stored = [{ receipt_url: `${PAGE}B7+c/9=` }];
    expect(await fetchReceiptByUrl(PLAIN)).toBeNull();
    expect(await fetchExpenseByReceiptUrl("fam-1", PLAIN)).toBeNull();
  });
});
