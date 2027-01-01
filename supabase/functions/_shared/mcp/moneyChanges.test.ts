import { describe, expect, it } from "vitest";

import type { ParsedReceipt } from "../receipt/parse.ts";
import {
  addReceiptResult,
  billBookedOn,
  billMoney,
  type ChangeExpenseArgs,
  changeExpenseResult,
  payBillParams,
  payBillResult,
  planChangeExpense,
  planPayBill,
  prepareChangeExpense,
  receiptCategory,
  receiptFromParsed,
  receiptFromStored,
  receiptLink,
  receiptLinkPattern,
  type ReceiptToSave,
  sameReceipt,
  saveReceiptParams,
  type StoredBill,
  type StoredExpense,
  type StoredReceipt,
} from "./moneyChanges.ts";
import { receiptLinkSpellings } from "@/utils/receiptLink";

const APP = "https://pajcho.github.io/family-assistant-react";
/** A Sunday. */
const TODAY = "2026-12-20";

const JELENA = { id: "0c3f4b7e-1111-4a1a-9a1a-000000000002", name: "Jelena" };
const LUCA = { id: "0c3f4b7e-1111-4a1a-9a1a-000000000003", name: "Luca" };
const MEMBERS = [JELENA, LUCA];
const GROCERIES = { id: "c1", name: "Namirnice" };
const HOME = { id: "c2", name: "Kuća" };
const CATEGORIES = [GROCERIES, HOME];

const EXPENSE: StoredExpense = {
  id: "e1",
  amount: 3200,
  currency: "RSD",
  original_amount: null,
  exchange_rate: null,
  spent_on: "2026-12-19",
  category_id: GROCERIES.id,
  person_id: null,
  note: "Pica",
  merchant: null,
  source: "manual",
  payment_id: null,
  parent_expense_id: null,
};
const IN_EUR: StoredExpense = {
  ...EXPENSE,
  amount: 5868.76,
  currency: "EUR",
  original_amount: 50,
  exchange_rate: 117.3751,
};

/** The money columns of an amount in dinars, besides the amount. */
const RSD = { currency: "RSD", original_amount: null, exchange_rate: null };

const ALIASES = [{ merchant: "STEFAN PRO 95", display_name: "Market kod škole" }];
const CTX = { categories: CATEGORIES, members: MEMBERS, aliases: ALIASES, today: TODAY };

/** The whole change as the shell runs it: the patch, `done`, and the rate it asked for. */
function change(expense: StoredExpense, args: ChangeExpenseArgs, rate: number | null = null) {
  const planned = prepareChangeExpense(expense, args, CTX);
  const patch = planChangeExpense(expense, planned, rate);
  const { done } = changeExpenseResult({ expense, patch, ...CTX, appUrl: APP });
  return { patch, done, rateDate: planned.money?.rateDate ?? null };
}

describe("change_expense", () => {
  it("writes only what differs and names the old and the new value", () => {
    const planned = prepareChangeExpense(EXPENSE, { new_amount: 2300 }, CTX);
    const patch = planChangeExpense(EXPENSE, planned, null);
    // The columns of one amount go together, so two corrections at once never mix.
    expect(patch).toEqual({ ...RSD, amount: 2300 });
    expect(changeExpenseResult({ expense: EXPENSE, patch, ...CTX, appUrl: APP })).toEqual({
      done: 'Izmenjen trošak „Pica" (subota 19. decembra, 3200 RSD): iznos je bio 3200 RSD, sada je 2300 RSD.',
      fix_in_app: `${APP}/money?tab=expenses`,
      expense_id: "e1",
    });

    expect(
      change(EXPENSE, {
        new_date: "2026-12-18",
        new_category: "kuca",
        new_person: "Luca",
        new_note: " Pica\nza rođendan ",
      }),
    ).toMatchObject({
      patch: {
        spent_on: "2026-12-18",
        category_id: HOME.id,
        person_id: LUCA.id,
        note: "Pica za rođendan",
      },
      done: 'Izmenjen trošak „Pica" (subota 19. decembra, 3200 RSD): datum je bio subota 19. decembra, sada je petak 18. decembra; kategorija je bila Namirnice, sada je Kuća; osoba je sada Luca; napomena je bila „Pica", sada je „Pica za rođendan".',
    });
  });

  it("corrects a foreign amount at the saved rate, and asks for a rate only when the currency changes", () => {
    expect(change(IN_EUR, { new_amount: 45 })).toEqual({
      patch: {
        amount: 5281.88,
        currency: "EUR",
        original_amount: 45,
        exchange_rate: 117.3751,
      },
      done: 'Izmenjen trošak „Pica" (subota 19. decembra, 5868,76 RSD): iznos je bio 50 EUR (5868,76 RSD po kursu 117,3751), sada je 45 EUR (5281,88 RSD po kursu 117,3751).',
      rateDate: null,
    });
    // A new day alone leaves the money as it was saved.
    expect(change(IN_EUR, { new_date: "2026-12-01" })).toMatchObject({
      patch: { spent_on: "2026-12-01" },
      rateDate: null,
    });
    // "It was euros, not dinars": the number stays, at the rate of its day.
    const inRsd = { ...EXPENSE, amount: 50 };
    expect(change(inRsd, { new_currency: "EUR", new_date: "2026-12-18" }, 117.3751)).toMatchObject({
      patch: {
        amount: 5868.76,
        currency: "EUR",
        original_amount: 50,
        exchange_rate: 117.3751,
        spent_on: "2026-12-18",
      },
      rateDate: "2026-12-18",
    });
    expect(change(IN_EUR, { new_currency: "RSD" })).toMatchObject({
      patch: { ...RSD, amount: 50 },
      rateDate: null,
    });
    // A bill paid ahead, then deleted, leaves an expense on a day that has no rate yet.
    const ahead = { ...inRsd, spent_on: "2027-01-15" };
    expect(change(ahead, { new_currency: "EUR" }, 117.3751).rateDate).toBe(TODAY);
  });

  it("takes off the person and the note", () => {
    const withPerson = { ...EXPENSE, person_id: JELENA.id };
    expect(change(withPerson, { remove: ["person", "note"] })).toMatchObject({
      patch: { person_id: null, note: null },
      done: expect.stringContaining(
        'osoba je sklonjena (bila je Jelena); napomena je sklonjena (bila je „Pica").',
      ),
    });
  });

  it("changes the category, person and note of a receipt's expense, never its amount or date", () => {
    const fromReceipt = { ...EXPENSE, source: "receipt", merchant: "Lidl", note: null };
    expect(
      change(fromReceipt, { new_category: "Kuća", new_person: "Luca", new_note: "Za slavu" }),
    ).toMatchObject({
      patch: { category_id: HOME.id, person_id: LUCA.id, note: "Za slavu" },
      done: 'Izmenjen trošak „Lidl" (subota 19. decembra, 3200 RSD): kategorija je bila Namirnice, sada je Kuća; osoba je sada Luca; napomena je sada „Za slavu".',
    });
    for (const args of [
      { new_amount: 1 },
      { new_currency: "EUR" },
      { new_date: "2026-12-18", new_category: "Kuća" },
    ] satisfies ChangeExpenseArgs[]) {
      expect(() => change(fromReceipt, args)).toThrow(
        'Trošak „Lidl" (subota 19. decembra, 3200 RSD) je sa fiskalnog računa: iznos i datum uzima od njega. Mogu da se promene samo kategorija, osoba i napomena. Za drugi iznos ili datum obriši ga u aplikaciji, pa ga upiši ručno. Ništa nije promenjeno.',
      );
    }
  });

  it("calls the shop what the family calls it, as list_expenses does", () => {
    const renamed = { ...EXPENSE, source: "receipt", merchant: "STEFAN PRO 95", note: null };
    expect(change(renamed, { new_category: "Kuća" }).done).toMatch(
      /^Izmenjen trošak „Market kod škole"/,
    );
    expect(() => change(renamed, { new_amount: 1 })).toThrow('Trošak „Market kod škole"');
  });

  it("leaves an expense made by a bill to the app, but not one whose bill is gone", () => {
    const fromBill = { ...EXPENSE, source: "payment", payment_id: "p1", note: "Struja" };
    expect(() => change(fromBill, { new_amount: 1 })).toThrow("je nastao iz plaćanja");
    expect(change({ ...fromBill, payment_id: null }, { new_amount: 1 }).patch.amount).toBe(1);
  });

  it("changes only the amount and the note of an extra next to a receipt", () => {
    const tip = { ...EXPENSE, amount: 300, note: "bakšiš", parent_expense_id: "e0" };
    expect(change(tip, { new_amount: 400, new_note: "napojnica" }).patch).toEqual({
      ...RSD,
      amount: 400,
      note: "napojnica",
    });
    for (const args of [
      { new_date: "2026-12-18" },
      { new_category: "Kuća" },
      { new_person: "Luca" },
      { new_currency: "EUR" },
      { remove: ["person"] },
    ] satisfies ChangeExpenseArgs[]) {
      expect(() => change(tip, args)).toThrow("je dodatak uz račun");
    }
  });

  it("refuses a change that changes nothing, or that cannot be right", () => {
    expect(() => change(EXPENSE, { new_amount: 3200, new_category: "Namirnice" })).toThrow(
      "Trošak je već takav. Ništa nije promenjeno.",
    );
    expect(() => change(EXPENSE, { new_amount: 0 })).toThrow("new_amount must be more than 0.");
    expect(() => change(EXPENSE, { new_date: "2026-12-21" })).toThrow("new_date is in the future.");
    expect(() => change(EXPENSE, { new_note: " " })).toThrow("new_note is empty.");
    expect(() => change(EXPENSE, { new_note: "x", remove: ["note"] })).toThrow(
      "remove names something this call also sets.",
    );
  });
});

const BILL: StoredBill = {
  id: "p1",
  name: "Internet",
  amount: 3000,
  currency: "RSD",
  original_amount: null,
  exchange_rate: null,
  due_date: "2026-12-15",
  due_anchor_day: 15,
  is_recurring: true,
  recurrence_period: "monthly",
  recurrence_interval: 1,
  remaining_occurrences: null,
  is_variable_amount: false,
  is_paid: false,
  paid_date: null,
  is_paused: false,
  category_id: HOME.id,
};

function pay(
  bill: StoredBill,
  args: { due_date?: string; amount?: number } = {},
  overrides: Parameters<typeof planPayBill>[1] = [],
  rate: number | null = null,
) {
  const plan = planPayBill(bill, overrides, false, { due_date: bill.due_date, ...args }, TODAY);
  const money = billMoney(plan, rate);
  const bookedOn = billBookedOn(bill, plan, { status: "paid", due_date: plan.dueDate }, TODAY);
  const said = { bill, plan, money, bookedOn, category: "Kuća", today: TODAY, appUrl: APP };
  return { params: payBillParams(bill, plan, money), result: payBillResult(said) };
}

const reschedule = (occurrence_date: string, override_date: string) => ({
  payment_id: "p1",
  occurrence_date,
  action: "reschedule" as const,
  override_date,
});

describe("mark_payment_paid", () => {
  it("pays the instalment that waits and says where the bill goes next", () => {
    expect(pay(BILL)).toEqual({
      params: {
        p_payment_id: "p1",
        p_due_date: "2026-12-15",
        p_next_due_date: "2027-01-15",
        p_amount: 3000,
        p_currency: "RSD",
        p_original_amount: null,
        p_exchange_rate: null,
      },
      result: {
        done: 'Označeno kao plaćeno: „Internet", 3000 RSD, rok utorak 15. decembra. Trošak je upisan na taj datum, kategorija Kuća. Sledeći rok je petak 15. januara 2027. Uplata se poništava u aplikaciji.',
        fix_in_app: `${APP}/money?tab=payments`,
        payment_id: "p1",
      },
    });
  });

  it("closes a one-time bill and the last instalment", () => {
    // The app reads a repeating bill with no period, or with "one-time", as one-time too.
    for (const kind of [
      { is_recurring: false, recurrence_period: "one-time" },
      { is_recurring: true, recurrence_period: "one-time" },
      { is_recurring: true, recurrence_period: null },
    ]) {
      const oneTime = pay({ ...BILL, ...kind }, { amount: 3200 });
      expect(oneTime.params.p_next_due_date).toBeNull();
      expect(oneTime.result.done).not.toContain("rata");
      expect(oneTime.result.done).toContain(
        "U plaćanju je do sada stajalo 3000 RSD, a sada stoji plaćeni iznos. Uplata se poništava u aplikaciji, a stari iznos se tada vraća ručno.",
      );
    }

    const last = { ...BILL, recurrence_period: "limited", remaining_occurrences: 1 };
    expect(pay(last).params.p_next_due_date).toBeNull();
    expect(pay(last).result.done).toContain("To je bila poslednja rata.");
    expect(pay({ ...last, remaining_occurrences: 2 }).params.p_next_due_date).toBe("2027-01-15");
  });

  it("refuses the same call sent twice, instead of paying the next instalment", () => {
    const afterPaying = { ...BILL, due_date: "2027-01-15" };
    const again = (bill: StoredBill, overrides: Parameters<typeof planPayBill>[1] = []) =>
      planPayBill(bill, overrides, true, { due_date: "2026-12-15" }, TODAY);
    const paid =
      'Plaćanje „Internet" sa rokom u utorak 15. decembra je već plaćeno. Sledeći neplaćen rok je';
    expect(() => again(afterPaying)).toThrow(`${paid} petak 15. januara 2027. Ništa`);
    expect(() => again({ ...afterPaying, is_paused: true })).toThrow(paid);
    // The next one was moved to before the one just paid.
    expect(() => again(afterPaying, [reschedule("2027-01-15", "2026-12-10")])).toThrow(
      `${paid} četvrtak 10. decembra. Ništa`,
    );
  });

  it("refuses a due date the bill does not wait on", () => {
    const afterPaying = { ...BILL, due_date: "2027-01-15" };
    expect(() => pay(afterPaying, { due_date: "2026-12-15" })).toThrow(
      'Plaćanje „Internet" nema neplaćen rok u utorak 15. decembra. Sledeći neplaćen rok je petak 15. januara 2027. Ništa nije promenjeno.',
    );
    // A later instalment is the member's to hear about: December's is not the one they named.
    expect(() => pay(BILL, { due_date: "2027-01-15" })).toThrow(
      'Plaćanje „Internet" sa rokom u petak 15. januara 2027. još nije na redu. Prvo čeka utorak 15. decembra, pa tek kad se taj rok plati ili preskoči dolazi sledeći. Ništa nije promenjeno.',
    );
    expect(() => pay(BILL, { due_date: "2027-01-16" })).toThrow(
      '"Internet" is now due on 2026-12-15, not on 2027-01-16.',
    );
    const closed = { ...BILL, is_paid: true };
    expect(() => pay({ ...closed, paid_date: "2026-12-15T10:00:00Z" })).toThrow(
      'Plaćanje „Internet" je već plaćeno.',
    );
    expect(() => pay(closed)).toThrow(
      'Plaćanje „Internet" je završeno, jer je poslednja rata preskočena.',
    );
  });

  it("pays a moved instalment by the date it was moved to, and locks on the row's own", () => {
    const { params, result } = pay(BILL, { due_date: "2026-12-22" }, [
      reschedule("2026-12-15", "2026-12-22"),
    ]);
    expect(params).toMatchObject({ p_due_date: "2026-12-15", p_next_due_date: "2027-01-15" });
    expect(result.done).toContain("rok utorak 22. decembra. Trošak je upisan na taj datum");

    // The next one was moved already: the member hears its day, the row gets the series' own.
    const next = pay(BILL, {}, [reschedule("2027-01-15", "2027-01-20")]);
    expect(next.params.p_next_due_date).toBe("2027-01-15");
    expect(next.result.done).toContain("Sledeći rok je sreda 20. januara 2027.");
  });

  it("refuses a paused bill and a cancelled instalment", () => {
    expect(() => pay({ ...BILL, is_paused: true })).toThrow(
      'Plaćanje „Internet" je pauzirano. Prvo se nastavi, pa se onda plati. Ništa nije promenjeno.',
    );
    const canceled = {
      payment_id: "p1",
      occurrence_date: "2026-12-15",
      action: "cancel" as const,
      override_date: null,
    };
    expect(() => pay(BILL, {}, [canceled])).toThrow(
      'Plaćanje „Internet" sa rokom u utorak 15. decembra je otkazano. Prvo se vrati u aplikaciji, pa se onda plati.',
    );
  });

  it("needs the amount when it differs every time, and records another amount for this payment only", () => {
    const power = { ...BILL, name: "Struja", is_variable_amount: true };
    expect(() => pay(power)).toThrow('The amount of "Struja" differs every time.');
    expect(pay(power, { amount: 4350.5 }).params.p_amount).toBe(4350.5);
    expect(pay(power, { amount: 4350.5 }).result.done).not.toContain("U plaćanju i dalje stoji");

    const other = pay(BILL, { amount: 3200 });
    expect(other.params.p_amount).toBe(3200);
    expect(other.result.done).toContain(
      "U plaćanju i dalje stoji 3000 RSD, a ovaj iznos važi samo za ovaj put.",
    );
    expect(() => pay(BILL, { amount: 1e8 })).toThrow("amount is too large.");
  });

  it("pays a foreign bill in its own currency, at the rate of the day of payment", () => {
    const rent = {
      ...BILL,
      name: "Kirija",
      currency: "EUR",
      original_amount: 350,
      exchange_rate: 117,
      amount: 40950,
    };
    expect(pay(rent, {}, [], 117.3751).params).toMatchObject({
      p_amount: 41081.29,
      p_currency: "EUR",
      p_original_amount: 350,
      p_exchange_rate: 117.3751,
    });
  });

  it("goes by the day the database booked it on, or says why nothing was paid", () => {
    const plan = planPayBill(BILL, [], false, { due_date: "2026-12-15" }, TODAY);
    const booked = (answer: Parameters<typeof billBookedOn>[2]) =>
      billBookedOn(BILL, plan, answer, TODAY);
    // Somebody moved the instalment after it was read.
    expect(booked({ status: "paid", due_date: "2026-12-18" })).toBe("2026-12-18");
    expect(() => booked({ status: "changed" })).toThrow("je upravo neko platio ili izmenio");
    expect(() => booked({ status: "booked" })).toThrow(
      'Plaćanje „Internet" već ima upisanu uplatu i trošak u utorak 15. decembra. Ako je to ova rata, poništi tu uplatu',
    );
    expect(() => booked(null)).toThrow("unknown status");
  });
});

const LINK = "https://suf.purs.gov.rs/v/?vl=A1B2";
const PARSED: ParsedReceipt = {
  merchant: "LIDL SRBIJA",
  companyName: "LIDL SRBIJA KD",
  storeName: "1034-Zemun",
  pib: "100000001",
  issuedAt: "2026-12-19T18:20:11+01:00",
  totalAmount: 1289.97,
  items: [
    { name: "PIVO JELEN 0.5L", quantity: 6, unitPrice: 89.99, total: 539.94 },
    { name: "HLEB", quantity: 1, unitPrice: 750.03, total: 750.03 },
  ],
  warnings: [],
  journalPending: false,
};
const STORED: StoredReceipt = {
  receipt_url: LINK,
  merchant: "LIDL SRBIJA",
  pib: "100000001",
  company_name: "LIDL SRBIJA KD",
  store_name: "1034-Zemun",
  total_amount: 1289.97,
  issued_on: "2026-12-19",
  receipt_items: [
    { idx: 0, name: "PIVO JELEN 0.5L", expense_id: null },
    { idx: 1, name: "HLEB", expense_id: null },
  ],
  expenses: [],
};

function resultFor(receipt: ReceiptToSave, shopAlias: string | null = null): string {
  return addReceiptResult({
    receipt,
    expenseId: "e9",
    category: GROCERIES,
    person: null,
    note: null,
    shopAlias,
    today: TODAY,
    appUrl: APP,
  }).done;
}

describe("add_receipt", () => {
  it("saves a whole receipt the way the scan does", () => {
    const receipt = receiptFromParsed(PARSED, LINK);
    expect(
      saveReceiptParams({ receipt, category: GROCERIES, person: LUCA, note: "za slavu" }),
    ).toEqual({
      p_receipt: {
        receipt_url: LINK,
        merchant: "LIDL SRBIJA",
        pib: "100000001",
        company_name: "LIDL SRBIJA KD",
        store_name: "1034-Zemun",
        total_amount: 1289.97,
        issued_on: "2026-12-19",
      },
      p_expense: {
        amount: 1289.97,
        spent_on: "2026-12-19",
        category_id: "c1",
        person_id: LUCA.id,
        note: "za slavu",
        activity_id: null,
        event_id: null,
        birthday_id: null,
        extras: [],
      },
      p_items: [
        { idx: 0, name: "PIVO JELEN 0.5L", quantity: 6, unit_price: 89.99, total: 539.94 },
        { idx: 1, name: "HLEB", quantity: 1, unit_price: 750.03, total: 750.03 },
      ],
      // Named, so lines somebody else claimed meanwhile refuse the whole save.
      p_claim_idxs: [0, 1],
    });
    expect(
      addReceiptResult({
        receipt,
        expenseId: "e9",
        category: GROCERIES,
        person: LUCA,
        note: "za slavu",
        shopAlias: "Lidl kod kuće",
        today: TODAY,
        appUrl: APP,
      }),
    ).toEqual({
      done: 'Sačuvan račun: Lidl kod kuće, 1289,97 RSD, subota 19. decembra, kategorija Namirnice, 2 stavke, Luca, „za slavu". Kategorija, osoba i napomena mogu da se isprave i ovde, a briše se u aplikaciji.',
      fix_in_app: `${APP}/money?tab=expenses`,
      expense_id: "e9",
    });
  });

  it("finds a stored receipt however its link was spelled", () => {
    const page = "https://suf.purs.gov.rs/v/?vl=";
    // What a till prints, and what an AI app may make of it.
    const spellings = ["A1/b+c==", "A1%2Fb%2Bc%3D%3D", "A1%2fb%2bc%3d%3d"].map((c) => page + c);
    for (const link of spellings) {
      expect(receiptLink(`${link}&utm=1`)).toBe(link);
      expect(receiptLinkPattern(link).replace(/%+/g, "%")).toBe(`${page}A1%b%c%`);
      for (const other of spellings) expect(sameReceipt(link, other)).toBe(true);
      // The app looks for it under the same ones.
      expect(receiptLinkSpellings(link).sort()).toEqual([...spellings].sort());
    }
    // A "+" that arrived decoded.
    expect(receiptLink(`${page}A1%2Fb c==`)).toBe(`${page}A1%2Fb+c==`);
    expect(sameReceipt(`${page}A1/b+c==`, `${page}A1/b+d==`)).toBe(false);
    expect(receiptLink("https://suf.purs.gov.rs/v/?vl=")).toBeNull();
    expect(receiptLink("https://suf.purs.gov.rs/v/")).toBeNull();
  });

  it("says why there are no items", () => {
    const pending = { ...PARSED, items: [], journalPending: true };
    expect(() => receiptFromParsed({ ...PARSED, totalAmount: 0 }, LINK)).toThrow(
      "Na tom računu nema iznosa",
    );
    const noLines = receiptFromParsed(pending, LINK);
    const params = { receipt: noLines, category: GROCERIES, person: null, note: null };
    expect(saveReceiptParams(params).p_claim_idxs).toBeNull();
    expect(resultFor(receiptFromParsed(pending, LINK))).toContain(
      'U aplikaciji ih kasnije dodaje „Osveži stavke".',
    );
    expect(resultFor(receiptFromParsed({ ...PARSED, items: [] }, LINK))).toContain(
      "Stavke nisu mogle da se pročitaju, pa je sačuvan samo iznos.",
    );
  });

  it("never saves a receipt twice, and takes back one whose expenses were deleted", () => {
    const expenses = [{ id: "e1", spent_on: "2026-12-19" }];
    const taken = STORED.receipt_items.map((line) => ({ ...line, expense_id: "e1" }));
    expect(() => receiptFromStored({ ...STORED, expenses, receipt_items: taken })).toThrow(
      "Taj račun je već sačuvan (trošak od 19. decembra 2026). Ništa nije promenjeno.",
    );
    // Saved while the shop had not sent the lines yet.
    expect(() => receiptFromStored({ ...STORED, expenses, receipt_items: [] })).toThrow(
      "već sačuvan",
    );
    expect(() =>
      receiptFromStored({
        ...STORED,
        expenses,
        receipt_items: [taken[0], STORED.receipt_items[1]],
      }),
    ).toThrow("Deo stavki sa tog računa je već u troškovima.");

    // The lines are already stored: sending them again would replace them, which is a delete.
    const again = receiptFromStored(STORED);
    expect(again).toMatchObject({ total: 1289.97, date: "2026-12-19", items: [] });
    expect(again?.lines).toHaveLength(2);
    // The AI app picks a category by what was bought, so it sees the stored lines too.
    expect(() =>
      receiptCategory({
        receipt: again as ReceiptToSave,
        asked: undefined,
        remembered: null,
        categories: CATEGORIES,
      }),
    ).toThrow("Items: PIVO JELEN 0.5L, HLEB.");
    expect(receiptFromStored({ ...STORED, receipt_items: [] })).toBeNull();
  });

  it("takes the shop's last category, and shows the AI app the receipt when there is none", () => {
    const receipt = receiptFromParsed(PARSED, LINK);
    const base = { receipt, categories: CATEGORIES };
    expect(receiptCategory({ ...base, asked: undefined, remembered: "c2" })).toBe(HOME);
    expect(receiptCategory({ ...base, asked: "namirnice", remembered: "c2" })).toBe(GROCERIES);
    expect(() => receiptCategory({ ...base, asked: undefined, remembered: null })).toThrow(
      'Nothing is saved yet: the family has no category for "LIDL SRBIJA" (1289,97 RSD, 2026-12-19). Items: PIVO JELEN 0.5L, HLEB. Call again with category, one of: Namirnice, Kuća.',
    );
  });
});
