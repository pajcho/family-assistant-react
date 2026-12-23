// supabase/functions/_shared/receipt/fetch.ts
//
// Loads a Serbian fiscal receipt from its verification page
// (suf.purs.gov.rs/v/?vl=...), for `receipt-import` (the app's scan) and for
// `mcp` (an AI app's add_receipt).
//
// SSRF guard: only https://suf.purs.gov.rs/v/... is ever fetched. Protocol,
// exact host and path are checked before every request, also for each redirect,
// so neither function can be turned into a proxy for other addresses.
//
// No Deno APIs, so vitest runs it with a stubbed `fetch`.

import { type ParsedReceipt, parseReceiptHtml } from "./parse.ts";
import { transliterateReceipt } from "./transliterate.ts";

const ALLOWED_HOST = "suf.purs.gov.rs";
const ALLOWED_PATH_PREFIX = "/v/";
const FETCH_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
/** Real pages are around 60 KB. */
const MAX_BYTES = 2 * 1024 * 1024;
// A browser-ish UA - the PURS page has been known to vary its output for
// obvious bots. Keep it plausible without impersonating a specific version.
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

/** The page could not be loaded. The message is Serbian, for the member. */
export class ReceiptFetchError extends Error {
  /** 504 for a timeout, else 502. */
  readonly status: 502 | 504;
  constructor(message: string, status: 502 | 504 = 502) {
    super(message);
    this.name = "ReceiptFetchError";
    this.status = status;
  }
}

/** The receipt's address in its canonical form, or why it is not one (Serbian). */
export function validateReceiptUrl(raw: unknown): { url: string } | { error: string } {
  if (typeof raw !== "string" || raw.trim() === "") {
    return { error: "Nedostaje link računa." };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return { error: "Link računa nije ispravan." };
  }
  if (parsed.protocol !== "https:") {
    return { error: "Link mora počinjati sa https." };
  }
  // Exact host match (not endsWith) so e.g. "suf.purs.gov.rs.evil.com" is
  // rejected. `host` holds the port too, so another port is not allowed.
  if (parsed.host !== ALLOWED_HOST) {
    return { error: "Link mora biti sa suf.purs.gov.rs." };
  }
  if (!parsed.pathname.startsWith(ALLOWED_PATH_PREFIX)) {
    return { error: "Link računa nije ispravan." };
  }
  return { url: parsed.toString() };
}

/**
 * Fetches, parses and transliterates one receipt. `url` comes from
 * `validateReceiptUrl`. Throws ReceiptFetchError, or ReceiptParseError when
 * the page is not a receipt we can read.
 */
export async function loadReceipt(url: string): Promise<ParsedReceipt> {
  return transliterateReceipt(parseReceiptHtml(await fetchPage(url)));
}

async function fetchPage(url: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    let target = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await fetch(target, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "sr,en;q=0.8",
        },
      });
      const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      if (location) {
        const next = validateReceiptUrl(resolveUrl(location, target));
        if ("error" in next) throw new ReceiptFetchError("Nismo mogli da učitamo račun.");
        target = next.url;
        continue;
      }
      if (!res.ok) {
        throw new ReceiptFetchError(`Nismo mogli da učitamo račun (status ${res.status}).`);
      }
      return await readCapped(res);
    }
    throw new ReceiptFetchError("Nismo mogli da učitamo račun.");
  } catch (err) {
    if (err instanceof ReceiptFetchError) throw err;
    if (controller.signal.aborted) {
      throw new ReceiptFetchError("Učitavanje računa je isteklo. Pokušaj ponovo.", 504);
    }
    throw new ReceiptFetchError("Nismo mogli da se povežemo sa poreskom stranicom.");
  } finally {
    clearTimeout(timer);
  }
}

function resolveUrl(location: string, base: string): string | null {
  try {
    return new URL(location, base).toString();
  } catch {
    return null;
  }
}

/** The body as text, given up on once it is far bigger than any receipt. */
async function readCapped(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new ReceiptFetchError("Nismo mogli da učitamo račun.");
    }
    text += decoder.decode(value, { stream: true });
  }
}
