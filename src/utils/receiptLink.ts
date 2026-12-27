/**
 * Every spelling of a fiscal receipt's link, the given one first. Tills print
 * "+", "/" and "=" of its code as they are, as "%2B" or as "%2b", AI apps give
 * them as "%2B", and the tax office opens each. So a receipt the family already
 * has is looked for under all of them, or it would be saved a second time.
 *
 * `receiptLinkPattern` in supabase/functions/_shared/mcp/moneyChanges.ts is the
 * same rule for AI apps.
 */
export function receiptLinkSpellings(link: string): string[] {
  const start = link.indexOf("vl=") + "vl=".length;
  const page = link.slice(0, start);
  const plain = link.slice(start).replace(/%(2b|2f|3d)/gi, decodeURIComponent);
  const encoded = plain.replace(/[+/=]/g, encodeURIComponent);
  const lowerCase = encoded.replace(/%../g, (char) => char.toLowerCase());
  return [...new Set([link, page + plain, page + encoded, page + lowerCase])];
}
