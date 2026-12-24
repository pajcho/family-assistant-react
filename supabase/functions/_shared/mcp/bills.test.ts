import { describe, expect, it } from "vitest";

import {
  type AddBillArgs,
  addBillResult,
  assertSkipped,
  type BillContext,
  type BillHistoryRow,
  billHistoryAnswer,
  type BillRow,
  type ChangeBillArgs,
  changeBillResult,
  HISTORY_ROW_LIMIT,
  type MoveBillArgs,
  moveBillResult,
  newBillColumns,
  planChangeBill,
  planMoveBill,
  planSkipBill,
  prepareAddBill,
  type SkipBillArgs,
  skipBillParams,
  skipBillResult,
} from "./bills.ts";
import type { Today } from "./dates.ts";
import { newMoney } from "./moneyChanges.ts";
import type { BillOverrideRow } from "./reads.ts";

const APP = "https://pajcho.github.io/family-assistant-react";
const PAYMENTS = `${APP}/money?tab=payments`;
/** A Thursday, after the morning reminders. */
const NOW: Today = {
  date: "2026-12-24",
  weekday: "Thursday",
  time: "15:00",
  time_zone: "Europe/Belgrade",
};

const NIKOLA = { id: "11111111-1111-4111-8111-111111111111", name: "Nikola" };
const JELENA = { id: "22222222-2222-4222-8222-222222222222", name: "Jelena" };
const HOME = { id: "c1", name: "Kuća" };
const KIDS = { id: "c2", name: "Deca" };

/** Monthly, due on Monday the 28th. */
const INTERNET: BillRow = {
  id: "p1",
  name: "Internet",
  description: null,
  amount: 3000,
  currency: "RSD",
  original_amount: null,
  exchange_rate: null,
  due_date: "2026-12-28",
  due_anchor_day: 28,
  is_recurring: true,
  recurrence_period: "monthly",
  recurrence_interval: 1,
  remaining_occurrences: null,
  is_variable_amount: false,
  is_paid: false,
  paid_date: null,
  is_paused: false,
  remind_days_before: null,
  category_id: HOME.id,
};
const ONE_TIME = { is_recurring: false, recurrence_period: "one-time" };
const LAST_ONE = { recurrence_period: "limited", remaining_occurrences: 1 };
const PAID = { is_paid: true, paid_date: "2026-12-20T10:00:00Z" };
/** What `skip_bill` leaves of a bill whose last instalment it skipped. */
const ENDED = { ...LAST_ONE, remaining_occurrences: 0, is_paid: true };
const RATE = 117.1752;

const moved = (override_date: string, reason: string | null = null): BillOverrideRow => ({
  payment_id: INTERNET.id,
  occurrence_date: INTERNET.due_date,
  action: "reschedule",
  override_date,
  reason,
});
const CANCELLED: BillOverrideRow = { ...moved(""), action: "cancel", override_date: null };

describe("add_payment", () => {
  function add(
    args: Partial<AddBillArgs>,
    unpaid: BillRow[] = [],
    overrides = [] as BillOverrideRow[],
  ) {
    const planned = prepareAddBill(
      { name: "Struja", amount: 6500, due_date: "2027-01-10", ...args },
      { unpaid, overrides, categories: [HOME, KIDS], members: [NIKOLA, JELENA], now: NOW },
    );
    const money = newBillColumns(planned, planned.rateDate ? RATE : null);
    const said = { planned, money, paymentId: "new", today: NOW.date, appUrl: APP };
    return { planned, columns: money, result: addBillResult({ ...said, peopleSaved: true }), said };
  }

  it("writes what the app's form writes and says it whole", () => {
    const { columns, result } = add({
      // One line each, as their fields in the app.
      name: "\nStruja ",
      description: " Broj\n123 ",
      amount_changes: true,
      repeat: { unit: "month" },
      category: "kuca",
      for_members: ["jelena", JELENA.id],
      remind_days_before: 3,
    });
    expect(columns).toEqual({
      name: "Struja",
      description: "Broj 123",
      amount: 6500,
      currency: "RSD",
      original_amount: null,
      exchange_rate: null,
      due_date: "2027-01-10",
      due_anchor_day: 10,
      is_recurring: true,
      recurrence_period: "monthly",
      recurrence_interval: 1,
      remaining_occurrences: null,
      is_variable_amount: true,
      remind_days_before: 3,
      category_id: HOME.id,
    });
    expect(result).toEqual({
      done: 'Dodato plaćanje „Struja": okvirno 6500 RSD, svakog meseca, prvi rok nedelja 10. januara 2027, kategorija Kuća, za koga: Jelena, opis „Broj 123", podsetnik 3 dana pre ujutru, prvi u četvrtak 7. januara 2027. ujutru (obično u 08:00). Podsetnik važi za sve članove kojima su obaveštenja uključena. Ostali članovi dobijaju obaveštenje.',
      fix_in_app: PAYMENTS,
      payment_id: "new",
    });
  });

  it("knows the repeats the form offers, and no others", () => {
    const repeat = (value: AddBillArgs["repeat"]) => add({ repeat: value });
    expect(add({}).columns).toMatchObject({ is_recurring: false, recurrence_period: "one-time" });
    expect(add({}).result.done).toBe(
      'Dodato plaćanje „Struja": 6500 RSD, rok nedelja 10. januara 2027, bez kategorije. Ostali članovi dobijaju obaveštenje.',
    );
    expect(repeat({ unit: "week", every: 2 }).columns).toMatchObject({
      recurrence_period: "weekly",
      recurrence_interval: 2,
    });
    expect(repeat({ unit: "week", every: 2 }).result.done).toContain("svake 2 nedelje, prvi rok");
    const limited = repeat({ unit: "month", times: 6 });
    expect(limited.columns).toMatchObject({
      recurrence_period: "limited",
      recurrence_interval: 1,
      remaining_occurrences: 6,
    });
    expect(limited.result.done).toContain("svakog meseca, ukupno 6 rata, prvi rok");

    // Once a year is not a choice in the app either.
    expect(() => repeat({ unit: "month", every: 12 })).toThrow("every 1, 2, 3, 6 months");
    expect(() => repeat({ unit: "week", times: 6 })).toThrow("the app counts only monthly");
    expect(() => repeat({ unit: "month", every: 2, times: 6 })).toThrow("the app counts only");
    expect(() => repeat({ unit: "month", times: 0 })).toThrow("whole number of instalments");
    expect(() => add({ amount_changes: true })).toThrow("a one-time bill has one amount");
  });

  it("keeps a foreign amount with the rate of the due date, or of today when that is ahead", () => {
    const { planned, columns } = add({ amount: 200, currency: "EUR" });
    expect(planned.rateDate).toBe(NOW.date);
    expect(columns).toMatchObject({
      amount: 23435.04,
      currency: "EUR",
      original_amount: 200,
      exchange_rate: RATE,
    });
    const late = add({ amount: 200, currency: "EUR", due_date: "2026-12-20" });
    expect(late.planned.rateDate).toBe("2026-12-20");
    expect(late.result.done).toContain("Pažnja: rok je u prošlosti.");
    expect(() => add({ amount: 1e8 })).toThrow("amount is too large.");
  });

  it("refuses a second bill with the name of one that waits, but not of a cancelled one", () => {
    const again = { name: "internet" };
    expect(() => add(again, [INTERNET], [moved("2027-01-05")])).toThrow(
      'Plaćanje „Internet" već čeka: 3000 RSD, rok utorak 5. januara 2027. Ako je to isto plaćanje, izmeni ga, pomeri ga ili ga označi kao plaćeno, a za drugo izaberi drugi naziv. Ništa nije promenjeno.',
    );
    expect(() => add(again, [{ ...INTERNET, is_paused: true }])).toThrow(
      "rok ponedeljak 28. decembra, pauzirano. Ako je",
    );
    expect(add(again, [INTERNET], [CANCELLED]).columns.name).toBe("internet");
  });

  it("refuses a reminder that would never arrive", () => {
    const tomorrow = { due_date: "2026-12-25", remind_days_before: 1 };
    expect(() => add(tomorrow)).toThrow("ne bi stigao, jer je to vreme već prošlo.");
    // A repeating bill reminds for the next instalment instead.
    expect(add({ ...tomorrow, repeat: { unit: "month" } }).result.done).toContain(
      "prvi u nedelju 24. januara 2027. ujutru (obično u 08:00), ako se do tada plati ili preskoči rata koja čeka.",
    );
    expect(() => add({ remind_days_before: 2 })).toThrow("The app has 0, 1, 3, 7 days.");
  });

  it("says whom the bill was not saved for", () => {
    const { said } = add({ for_members: ["Jelena"] });
    expect(addBillResult({ ...said, peopleSaved: false }).done).toBe(
      'Dodato plaćanje „Struja": 6500 RSD, rok nedelja 10. januara 2027, bez kategorije. Za koga je (Jelena) nije sačuvano: dodaj to u aplikaciji. Ostali članovi dobijaju obaveštenje.',
    );
  });
});

describe("change_payment", () => {
  function change(
    args: ChangeBillArgs,
    over: Partial<BillRow> = {},
    rest: Partial<Pick<BillContext, "overrides" | "people">> = {},
  ) {
    const bill = { ...INTERNET, ...over };
    const ctx: BillContext = {
      bill,
      overrides: [],
      people: [],
      categories: [HOME, KIDS],
      members: [NIKOLA, JELENA],
      now: NOW,
      ...rest,
    };
    const asked = newMoney(bill, args, bill.due_date, NOW.date);
    const planned = planChangeBill(ctx, args, asked, asked?.rateDate ? RATE : null);
    const said = { ctx, change: planned, appUrl: APP };
    return { ...planned, said, done: changeBillResult({ ...said, peopleSaved: true }).done };
  }

  it("writes only what differs and says what it was", () => {
    const { patch, done } = change({
      new_name: " Internet\ni TV ",
      new_category: "deca",
      new_description: "Paket 200",
      add_for_members: ["Jelena"],
    });
    expect(patch).toEqual({
      name: "Internet i TV",
      category_id: KIDS.id,
      description: "Paket 200",
    });
    expect(done).toBe(
      'Izmenjeno plaćanje „Internet": novi naziv je „Internet i TV"; kategorija je bila Kuća, sada je Deca; opis je sada „Paket 200"; za koga je sada: Jelena (pre je bilo za celu porodicu). Član se skida samo u aplikaciji. Kategorija je promenjena i na troškovima iz ranijih uplata, ako ih ima.',
    );
    expect(() => change({ new_name: "Internet", new_amount: 3000 })).toThrow(
      'Plaćanje „Internet" je već takvo. Ništa nije promenjeno.',
    );
  });

  it("changes the four columns of an amount together, and keeps the rate the bill has", () => {
    const { patch, done } = change({ new_amount: 3500 });
    expect(patch).toEqual({
      amount: 3500,
      currency: "RSD",
      original_amount: null,
      exchange_rate: null,
    });
    expect(done).toBe(
      'Izmenjeno plaćanje „Internet": iznos je bio 3000 RSD, sada je 3500 RSD. Novi iznos važi i za sledeće rate.',
    );
    expect(change({ new_amount: 3500 }, { is_variable_amount: true }).done).toContain(
      "okvirni iznos je bio 3000 RSD, sada je 3500 RSD. To je sada okvirni iznos i za sledeće rate.",
    );
    expect(change({ new_amount: 3500 }, LAST_ONE).done).not.toContain("sledeće rate");
    const rent = { amount: 40950, currency: "EUR", original_amount: 350, exchange_rate: 117 };
    expect(change({ new_amount: 400 }, rent).patch).toEqual({
      amount: 46800,
      currency: "EUR",
      original_amount: 400,
      exchange_rate: 117,
    });
    expect(change({ new_currency: "RSD", new_amount: 40000 }, rent).patch).toMatchObject({
      amount: 40000,
      original_amount: null,
      exchange_rate: null,
    });
    expect(change({ new_currency: "EUR", new_amount: 30 }).patch.exchange_rate).toBe(RATE);
  });

  it("pauses a repeating bill, and resumes it in the current month when its date has passed", () => {
    expect(change({ paused: true })).toMatchObject({
      patch: { is_paused: true },
      done: 'Izmenjeno plaćanje „Internet": pauzirano je, pa ne dospeva dok se ne nastavi.',
    });
    expect(change({ paused: false }, { is_paused: true }).patch).toEqual({ is_paused: false });
    expect(change({ paused: false }, { is_paused: true, due_date: "2026-09-10" })).toMatchObject({
      patch: { is_paused: false, due_date: "2026-12-10" },
      done: 'Izmenjeno plaćanje „Internet": ponovo je aktivno, a rok koji čeka je četvrtak 10. decembra.',
    });
    expect(() => change({ paused: true }, { is_paused: true })).toThrow("je već takvo");
    expect(() => change({ paused: true }, ONE_TIME)).toThrow(
      'Pauzira se samo plaćanje koje se ponavlja, a „Internet" je jednokratno. Može da se pomeri ili da se otkaže.',
    );
  });

  it("sets a reminder that can arrive, and says when", () => {
    const remind = { remind_days_before: 1 };
    expect(change(remind).done).toBe(
      'Izmenjeno plaćanje „Internet": podsetnik dan pre ujutru, prvi u nedelju 27. decembra ujutru (obično u 08:00). Podsetnik važi za sve članove kojima su obaveštenja uključena.',
    );
    // It goes by the day the instalment was moved to.
    expect(change(remind, ONE_TIME, { overrides: [moved("2026-12-30")] }).done).toContain(
      "podsetnik u utorak 29. decembra ujutru",
    );
    expect(change(remind, { is_paused: true }).done).toContain(
      "podsetnik dan pre ujutru. Podsetnik važi za sve članove kojima su obaveštenja uključena. Dok je plaćanje pauzirano, ne stiže.",
    );
    expect(change({ remove: ["reminder"] }, remind).done).toBe(
      'Izmenjeno plaćanje „Internet": podsetnik je skinut.',
    );
    expect(() => change(remind, ONE_TIME, { overrides: [CANCELLED] })).toThrow(
      "je otkazano, pa podsetnik ne bi stigao",
    );
  });

  it("leaves the amount, the reminder and the pause of a paid bill alone", () => {
    const paid = { ...ONE_TIME, ...PAID };
    for (const args of [{ new_amount: 1 }, { remind_days_before: 1 }, { paused: true }]) {
      expect(() => change(args, paid)).toThrow(
        'Plaćanje „Internet" je već plaćeno, pa se iznos, podsetnik i pauza više ne menjaju. Pogrešan iznos se ispravlja u aplikaciji: uplata se poništi, pa se plati ponovo.',
      );
    }
    expect(change({ new_category: "Deca" }, paid).done).toContain(
      "Kategorija je promenjena i na troškovima iz ranijih uplata, ako ih ima.",
    );
    expect(() => change({ new_amount: 1 }, ENDED)).toThrow(
      'Plaćanje „Internet" je završeno, jer je poslednja rata preskočena, pa se iznos, podsetnik i pauza više ne menjaju. Preskočena rata se vraća u aplikaciji.',
    );
  });

  it("does not refuse the rest of a call for a value that is there already", () => {
    const same = { new_name: "Net", paused: false, remind_days_before: 7 };
    // Too late for that reminder, but it is not a new one.
    const saved = { ...ONE_TIME, due_date: "2026-12-26", remind_days_before: 7 };
    expect(change(same, saved).patch).toEqual({ name: "Net" });
    expect(change(same, { ...saved, ...PAID }).patch).toEqual({ name: "Net" });
    const money = { new_amount: INTERNET.amount, new_currency: "RSD" as const };
    expect(change({ ...same, ...money }, { ...saved, ...PAID }).patch).toEqual({ name: "Net" });
    // The app keeps two spaces inside a name.
    const spaced = { ...saved, name: "Internet  i TV" };
    const args = { new_name: "Internet i TV", new_category: "Deca" };
    expect(Object.keys(change(args, spaced).patch)).toEqual(["category_id"]);
  });

  it("adds only members who are not there yet, and says when they were not saved", () => {
    const both = { add_for_members: ["nikola", "Jelena"] };
    const { added, done } = change(both, {}, { people: [NIKOLA] });
    expect(added).toEqual([JELENA]);
    expect(done).toBe(
      'Izmenjeno plaćanje „Internet": za koga je sada: Nikola, Jelena. Član se skida samo u aplikaciji.',
    );
    // Everybody by name is still the whole family.
    expect(change(both).done).not.toContain("pre je bilo za celu porodicu");
    expect(change({ ...both, new_amount: 1 }, {}, { people: [NIKOLA, JELENA] }).done).toContain(
      "; za koga je i dalje: Nikola, Jelena.",
    );
    const { said } = change({ ...both, new_name: "Net" });
    expect(changeBillResult({ ...said, peopleSaved: false }).done).toBe(
      'Izmenjeno plaćanje „Internet": novi naziv je „Net". Za koga je (Nikola, Jelena) nije sačuvano: dodaj to u aplikaciji.',
    );
  });

  it("refuses a call that contradicts itself, and says a cancelled bill stays cancelled", () => {
    for (const clash of [
      { remove: ["description" as const], new_description: "x" },
      { remove: ["category" as const], new_category: "Deca" },
      { remove: ["reminder" as const], remind_days_before: 1 },
    ]) {
      expect(() => change(clash)).toThrow("remove names something this call also sets");
    }
    expect(change({ new_name: "Net" }, ONE_TIME, { overrides: [CANCELLED] }).done).toBe(
      'Izmenjeno plaćanje „Internet": novi naziv je „Net". Plaćanje je i dalje otkazano.',
    );
  });
});

describe("move_payment", () => {
  function move(
    args: Partial<MoveBillArgs>,
    over: Partial<BillRow> = {},
    overrides: BillOverrideRow[] = [],
  ) {
    const bill = { ...INTERNET, ...over };
    const asked = { due_date: INTERNET.due_date, new_date: "2027-01-05", ...args };
    const planned = planMoveBill(bill, overrides, asked, NOW.date);
    const said = { bill, move: planned, reason: asked.reason, now: NOW, appUrl: APP };
    return { ...planned, done: moveBillResult(said).done };
  }

  it("moves one instalment of a repeating bill and leaves the series alone", () => {
    expect(move({ reason: " Kasni plata. " })).toMatchObject({
      patch: null,
      override: {
        occurrence_date: "2026-12-28",
        action: "reschedule",
        override_date: "2027-01-05",
        reason: "Kasni plata.",
      },
      done: 'Pomeren rok za „Internet": bio je ponedeljak 28. decembra, sada je utorak 5. januara 2027. Ostale rate ostaju po rasporedu. Razlog: Kasni plata.',
    });
    expect(move({}, LAST_ONE).done).not.toContain("Ostale rate");
  });

  it("moves a moved instalment again, on its own row and with the reason it had", () => {
    const again = move({ due_date: "2027-01-05", new_date: "2027-01-08" }, {}, [
      moved("2027-01-05", "Kasni plata"),
    ]);
    expect(again.override).toMatchObject({
      occurrence_date: "2026-12-28",
      override_date: "2027-01-08",
      reason: "Kasni plata",
    });
    expect(again.done).toContain("bio je utorak 5. januara 2027, sada je petak 8. januara 2027.");
    // Its own date is not a move: the app deletes the row instead.
    expect(() =>
      move({ due_date: "2027-01-05", new_date: "2026-12-28" }, {}, [moved("2027-01-05")]),
    ).toThrow('se na svoj redovni rok vraća u aplikaciji, dugmetom „Vrati datum".');
  });

  it("stops at the day before the next instalment", () => {
    expect(move({ new_date: "2027-01-27" }).to).toBe("2027-01-27");
    expect(() => move({ new_date: "2027-01-28" })).toThrow(
      'Rata za „Internet" ne može toliko da se pomeri: najkasniji rok je sreda 27. januara 2027, jer sledeća dospeva u četvrtak 28. januara 2027. Ništa nije promenjeno.',
    );
    expect(move({ new_date: "2027-03-01" }, LAST_ONE).to).toBe("2027-03-01");
  });

  it("gives a one-time bill a new due date, and says that no reason is kept", () => {
    expect(move({ reason: "Kasni plata" }, ONE_TIME)).toMatchObject({
      patch: { due_date: "2027-01-05", due_anchor_day: 5 },
      override: null,
      done: 'Pomeren rok za „Internet": bio je ponedeljak 28. decembra, sada je utorak 5. januara 2027. Razlog se ne čuva uz jednokratno plaćanje.',
    });
    expect(move({ new_date: "2026-12-20" }, ONE_TIME).done).toContain(
      "Pažnja: rok je u prošlosti.",
    );
  });

  it("says when the new date is too close for the reminder", () => {
    const late = " Podsetnik za novi rok neće stići, jer je njegovo vreme već prošlo.";
    const to = (new_date: string, remind_days_before: number, over: Partial<BillRow> = {}) =>
      move({ new_date }, { remind_days_before, ...over }).done;
    // This morning's reminder is gone, tomorrow's is not.
    expect(to("2026-12-27", 3)).toContain(late);
    expect(to("2026-12-24", 0, ONE_TIME)).toContain(late);
    expect(to("2026-12-29", 3)).not.toContain("Podsetnik");
    // A date that is gone itself is said instead.
    expect(to("2026-12-20", 3)).not.toContain("Podsetnik");
  });

  it("refuses the date it has, another instalment's, and a bill that does not wait", () => {
    expect(() => move({ new_date: "2026-12-28" })).toThrow(
      'Rok za plaćanje „Internet" je već ponedeljak 28. decembra. Ništa nije promenjeno.',
    );
    expect(() => move({ due_date: "2027-01-28" })).toThrow(
      'Plaćanje „Internet" sa rokom u četvrtak 28. januara 2027. još nije na redu.',
    );
    expect(() => move({}, PAID)).toThrow("je već plaćeno");
    expect(() => move({}, { is_paused: true })).toThrow("Prvo se nastavi, pa se onda pomeri.");
    expect(() => move({}, ONE_TIME, [CANCELLED])).toThrow(
      "je otkazano. Prvo se vrati u aplikaciji, pa se onda pomeri.",
    );
  });
});

describe("skip_payment", () => {
  function skip(
    args: Partial<SkipBillArgs> = {},
    over: Partial<BillRow> = {},
    overrides: BillOverrideRow[] = [],
  ) {
    const bill = { ...INTERNET, ...over };
    const plan = planSkipBill(bill, overrides, { due_date: bill.due_date, ...args }, NOW.date);
    const { done } = skipBillResult({ bill, plan, today: NOW.date, appUrl: APP });
    return { plan, params: skipBillParams(bill, plan), done };
  }

  it("skips one instalment through skip_bill and says which one waits now", () => {
    expect(skip({ reason: " Raspust " })).toMatchObject({
      plan: { override: null },
      params: {
        p_payment_id: INTERNET.id,
        p_due_date: "2026-12-28",
        p_next_due_date: "2027-01-28",
        p_reason: "Raspust",
      },
      done: 'Preskočena rata: „Internet", 3000 RSD, rok ponedeljak 28. decembra. Sledeći rok je četvrtak 28. januara 2027. Preskočena rata se vraća u aplikaciji. Razlog: Raspust.',
    });
    // A moved one is named by its new date, and the row by its own.
    const late = skip({ due_date: "2027-01-05" }, {}, [moved("2027-01-05")]);
    expect(late.params.p_due_date).toBe("2026-12-28");
    expect(late.done).toContain("rok utorak 5. januara 2027.");
    expect(skip({}, LAST_ONE).params.p_next_due_date).toBeNull();
    expect(skip({}, LAST_ONE).done).toContain("To je bila poslednja rata.");
    // The same call again, after a timeout.
    expect(() => skip({}, ENDED)).toThrow(
      'Plaćanje „Internet" je završeno, jer je poslednja rata preskočena. Ništa nije promenjeno.',
    );
  });

  it("cancels a one-time bill where it stands", () => {
    expect(skip({ reason: "Vraćeno" }, ONE_TIME)).toMatchObject({
      plan: {
        override: {
          occurrence_date: "2026-12-28",
          action: "cancel",
          override_date: null,
          reason: "Vraćeno",
        },
      },
      done: 'Otkazano plaćanje: „Internet", 3000 RSD, rok ponedeljak 28. decembra. Više ne čeka na plaćanje, a može da se vrati u aplikaciji. Razlog: Vraćeno.',
    });
    expect(() => skip({}, ONE_TIME, [CANCELLED])).toThrow(
      'Plaćanje „Internet" je već otkazano. Vraća se u aplikaciji. Ništa nije promenjeno.',
    );
    expect(() => skip({}, { is_paused: true })).toThrow("Prvo se nastavi, pa se onda preskoči.");
  });

  it("believes the database when it says that the bill moved on", () => {
    expect(() => assertSkipped(INTERNET, { status: "skipped" })).not.toThrow();
    expect(() => assertSkipped(INTERNET, { status: "changed" })).toThrow(
      'Plaćanje „Internet" je upravo neko platio ili izmenio.',
    );
    expect(() => assertSkipped(INTERNET, null)).toThrow("unknown status");
  });
});

describe("list_payment_history", () => {
  const ENTRY: BillHistoryRow = {
    payment_id: "p1",
    name: "Internet",
    amount: 3000,
    currency: "RSD",
    original_amount: null,
    exchange_rate: null,
    due_date: "2026-11-28",
    occurrence_date: "2026-11-28",
    status: "paid",
    note: null,
    // After midnight in Belgrade.
    paid_date: "2026-11-27T23:30:00Z",
    payments: { name: "Internet i TV" },
  };
  const answer = (rows: BillHistoryRow[]) =>
    billHistoryAnswer({ appUrl: APP, from: "2026-01-01", to: "2026-12-31", rows });

  it("shows what was paid with its day, what was skipped with its reason, and sums the paid", () => {
    const skipped = { ...ENTRY, status: "canceled" as const, note: "Raspust", paid_date: null };
    const inEur = { ...ENTRY, currency: "EUR", original_amount: 30, exchange_rate: 117 };
    expect(answer([skipped, ENTRY, { ...inEur, name: null, amount: 3510 }])).toEqual({
      from: "2026-01-01",
      to: "2026-12-31",
      total_paid_rsd: 6510,
      paid_count: 2,
      link: PAYMENTS,
      history: [
        {
          payment_id: "p1",
          name: "Internet",
          due_date: "2026-11-28",
          status: "skipped",
          reason: "Raspust",
        },
        {
          payment_id: "p1",
          name: "Internet",
          due_date: "2026-11-28",
          status: "paid",
          amount_rsd: 3000,
          marked_paid_on: "2026-11-28",
        },
        {
          payment_id: "p1",
          // Older than the name's snapshot.
          name: "Internet i TV",
          due_date: "2026-11-28",
          status: "paid",
          amount_rsd: 3510,
          currency: "EUR",
          original_amount: 30,
          rate: 117,
          marked_paid_on: "2026-11-28",
        },
      ],
    });
  });

  it("says the usual date of a moved one, and nothing about a row that does not know it", () => {
    const dates = (over: Partial<BillHistoryRow>) => {
      const [{ due_date, moved_from }] = answer([{ ...ENTRY, ...over }]).history;
      return { due_date, moved_from };
    };
    expect(dates({ due_date: "2026-12-02" })).toEqual({
      due_date: "2026-12-02",
      moved_from: "2026-11-28",
    });
    expect(dates({ occurrence_date: null }).moved_from).toBeUndefined();
  });

  it("cuts a long list and says so, but still sums all of it", () => {
    const long = answer(Array.from({ length: HISTORY_ROW_LIMIT + 1 }, () => ENTRY));
    expect(long.history).toHaveLength(HISTORY_ROW_LIMIT);
    expect(long).toMatchObject({ truncated: true, paid_count: HISTORY_ROW_LIMIT + 1 });
  });
});
