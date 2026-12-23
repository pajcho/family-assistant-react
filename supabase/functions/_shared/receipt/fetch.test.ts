import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadReceipt, ReceiptFetchError, validateReceiptUrl } from "./fetch.ts";

const URL_OK = "https://suf.purs.gov.rs/v/?vl=A1B2";
const PAGE = readFileSync(
  join(process.cwd(), "supabase/functions/_shared/receipt/__fixtures__/zara.html"),
  "utf8",
);

/** Answers each request in turn, and records what was asked for. */
function stubFetch(...answers: Array<() => Response>) {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(url);
    const answer = answers[asked.length - 1];
    if (!answer) throw new Error("unexpected request");
    return answer();
  });
  return asked;
}

const redirect = (to: string) => () =>
  new Response(null, { status: 302, headers: { location: to } });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("validateReceiptUrl", () => {
  it("takes the address from the QR code and trims it", () => {
    expect(validateReceiptUrl(`  ${URL_OK}\n`)).toEqual({ url: URL_OK });
  });

  it.each([
    ["nothing", ""],
    ["not a string", 7],
    ["plain http", "http://suf.purs.gov.rs/v/?vl=A1B2"],
    ["a host that only starts the same", "https://suf.purs.gov.rs.evil.com/v/?vl=A1B2"],
    ["another port", "https://suf.purs.gov.rs:8443/v/?vl=A1B2"],
    ["the host as a user name", "https://suf.purs.gov.rs@evil.com/v/?vl=A1B2"],
    ["another page of the same site", "https://suf.purs.gov.rs/admin"],
  ])("refuses %s", (_label, raw) => {
    expect(validateReceiptUrl(raw)).toHaveProperty("error");
  });
});

describe("loadReceipt", () => {
  it("returns the receipt in Latin script", async () => {
    stubFetch(() => new Response(PAGE));
    const receipt = await loadReceipt(URL_OK);
    expect(receipt.merchant).toMatch(/^[\x20-\x7ečćžšđČĆŽŠĐ]+$/);
    expect(receipt.items.length).toBeGreaterThan(0);
  });

  it("follows a redirect on the same page and never one that leaves it", async () => {
    const same = stubFetch(redirect("/v/?vl=A1B2&lang=sr"), () => new Response(PAGE));
    await expect(loadReceipt(URL_OK)).resolves.toHaveProperty("totalAmount");
    expect(same).toEqual([URL_OK, `${URL_OK}&lang=sr`]);

    const away = stubFetch(redirect("https://169.254.169.254/v/"), () => new Response("secret"));
    await expect(loadReceipt(URL_OK)).rejects.toThrow(ReceiptFetchError);
    expect(away).toEqual([URL_OK]);
  });

  it("gives up on an endless redirect, a failed page and a huge one", async () => {
    const loop = stubFetch(...Array.from({ length: 9 }, () => redirect(URL_OK)));
    await expect(loadReceipt(URL_OK)).rejects.toThrow("Nismo mogli da učitamo račun.");
    expect(loop).toHaveLength(4);

    stubFetch(() => new Response("down", { status: 503 }));
    await expect(loadReceipt(URL_OK)).rejects.toThrow("(status 503)");

    stubFetch(() => new Response("x".repeat(3 * 1024 * 1024)));
    await expect(loadReceipt(URL_OK)).rejects.toThrow("Nismo mogli da učitamo račun.");
  });

  it("says the tax office is unreachable when the request fails", async () => {
    stubFetch(() => {
      throw new TypeError("connection refused");
    });
    await expect(loadReceipt(URL_OK)).rejects.toThrow(
      "Nismo mogli da se povežemo sa poreskom stranicom.",
    );
  });
});
