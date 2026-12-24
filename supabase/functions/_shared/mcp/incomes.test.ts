import { describe, expect, it } from "vitest";

import {
  type AddIncomeArgs,
  alreadyConfirmed,
  type ChangeIncomeArgs,
  changeIncomeResult,
  type ConfirmIncomeArgs,
  incomeDay,
  type IncomeEntry,
  incomesAnswer,
  newIncomeResult,
  planChangeIncome,
  planConfirmIncome,
  prepareAddIncome,
  type RegularIncome,
} from "./incomes.ts";

const APP = "https://pajcho.github.io/family-assistant-react";
const BUDGET = `${APP}/money?tab=overview`;
/** A Thursday. */
const TODAY = "2026-12-24";

const NIKOLA = { id: "11111111-1111-4111-8111-111111111111", name: "Nikola" };
const JELENA = { id: "22222222-2222-4222-8222-222222222222", name: "Jelena" };
const MEMBERS = [NIKOLA, JELENA];

/** Comes on the last day of a month. */
const SALARY: RegularIncome = {
  id: "i1",
  name: "Plata",
  amount: 180000,
  day_of_month: 31,
  person_id: NIKOLA.id,
  active: true,
};
const BONUS: IncomeEntry = {
  id: "e1",
  income_id: null,
  person_id: null,
  name: "Bonus",
  amount: 20000,
  month: "2026-12",
  received_on: TODAY,
  is_one_time: true,
};
const CONFIRMED: IncomeEntry = {
  ...BONUS,
  id: "e2",
  income_id: SALARY.id,
  name: "Plata",
  is_one_time: false,
};

describe("list_incomes", () => {
  it("shows what came and the regular incomes that still wait, for that month", () => {
    const rent = { ...SALARY, id: "i2", name: "Izdavanje", amount: 30000, person_id: null };
    const answer = incomesAnswer({
      now: new Date(`${TODAY}T12:00:00Z`),
      appUrl: APP,
      callerId: JELENA.id,
      month: "2026-11",
      members: [
        { id: NIKOLA.id, first_name: "Nikola", last_name: null },
        { id: JELENA.id, first_name: "Jelena", last_name: null },
      ],
      incomes: [SALARY, rent, { ...rent, id: "i3", active: false }],
      entries: [CONFIRMED, { ...BONUS, received_on: null }],
    });
    expect(answer).toEqual({
      month: "2026-11",
      today: TODAY,
      you: "Jelena",
      received_rsd: 40000,
      received: [
        {
          entry_id: "e2",
          name: "Plata",
          amount_rsd: 20000,
          received_on: TODAY,
          person: null,
          kind: "regular",
        },
        {
          entry_id: "e1",
          name: "Bonus",
          amount_rsd: 20000,
          received_on: null,
          person: null,
          kind: "one_off",
        },
      ],
      expected_rsd: 30000,
      expected: [
        {
          income_id: "i2",
          name: "Izdavanje",
          amount_rsd: 30000,
          expected_on: "2026-11-30",
          person: null,
        },
      ],
      link: BUDGET,
    });
  });
});

describe("confirm_income", () => {
  type Saved = Parameters<typeof planConfirmIncome>[0]["income_entries"];
  function confirm(args: ConfirmIncomeArgs = {}, saved: Saved = [], over = {}) {
    const income = planConfirmIncome({ ...SALARY, ...over, income_entries: saved }, args, TODAY);
    const said = { entryId: "e9", expected: SALARY.amount, members: MEMBERS, today: TODAY };
    return { income, result: newIncomeResult({ income, ...said, appUrl: APP }) };
  }

  it("writes the usual amount for today, as the app's form offers it", () => {
    expect(confirm()).toEqual({
      income: {
        income_id: SALARY.id,
        person_id: NIKOLA.id,
        name: "Plata",
        amount: 180000,
        month: "2026-12",
        received_on: TODAY,
        is_one_time: false,
      },
      result: {
        done: 'Upisan redovni prihod „Plata": 180000 RSD, stigao u četvrtak 24. decembra, Nikola. Računa se u budžet za decembar 2026. Može da se ispravi i ovde, a briše se u aplikaciji.',
        fix_in_app: BUDGET,
        entry_id: "e9",
      },
    });
  });

  it("counts it in the month it came in, unless the member names another", () => {
    expect(confirm({ received_on: "2026-11-30" }).income.month).toBe("2026-11");
    expect(confirm({ month: "2027-01" }).income).toMatchObject({
      month: "2027-01",
      received_on: TODAY,
    });
    // The day it came in a month that is over is asked for, never made up.
    expect(() => confirm({ month: "2026-11" })).toThrow("2026-11 is over, so pass received_on");
    expect(confirm({ month: "2026-11", received_on: TODAY }).income).toMatchObject({
      month: "2026-11",
      received_on: TODAY,
    });
    expect(() => confirm({ received_on: "2026-12-25" })).toThrow("received_on is in the future.");
    expect(() => confirm({ month: "decembar" })).toThrow('"decembar" is not a month');
  });

  it("says when another amount came, and that the next months stay", () => {
    const { income, result } = confirm({ amount: 175000.5 });
    expect(income.amount).toBe(175000.5);
    expect(result.done).toContain(
      "Očekivano je bilo 180000 RSD, i to ostaje za sledeće mesece dok se ne promeni u aplikaciji.",
    );
    expect(() => confirm({ amount: 0 })).toThrow("amount must be more than 0.");
  });

  it("refuses a second one for the same month, and a paused one", () => {
    const saved = [{ month: "2026-12", amount: 178000, received_on: "2026-12-10" }];
    expect(() => confirm({}, saved)).toThrow(
      'Prihod „Plata" je već upisan za decembar 2026: 178000 RSD, četvrtak 10. decembra. Ako nešto nije tačno, ispravi ga. Ako je ovo prihod za neki drugi mesec, reci za koji, a ako je još jedan, upiši ga kao jednokratan. Ništa nije promenjeno.',
    );
    expect(confirm({ received_on: "2026-11-30" }, saved).income.month).toBe("2026-11");
    expect(alreadyConfirmed("Plata", "2026-12", null, TODAY).message).toContain(
      "je već upisan za decembar 2026. Ako nešto",
    );
    expect(() => confirm({}, [], { active: false })).toThrow(
      'Redovni prihod „Plata" je pauziran. Prvo se uključi u aplikaciji, ili se ovaj prihod upiše kao jednokratan.',
    );
  });
});

describe("add_income", () => {
  function add(
    args: Partial<AddIncomeArgs> = {},
    day = TODAY,
    entries: IncomeEntry[] = [],
    incomes = [SALARY],
  ) {
    const income = prepareAddIncome({ name: "Bonus", amount: 20000, ...args }, day, {
      incomes,
      entries,
      members: MEMBERS,
      today: TODAY,
    });
    const said = { entryId: "e9", expected: null, members: MEMBERS, today: TODAY, appUrl: APP };
    return { income, done: newIncomeResult({ income, ...said }).done };
  }

  it("writes a one-off into the month it came in", () => {
    expect(add({ name: " Bonus\n", person: "jelena" }, "2026-11-30")).toEqual({
      income: {
        income_id: null,
        person_id: JELENA.id,
        name: "Bonus",
        amount: 20000,
        month: "2026-11",
        received_on: "2026-11-30",
        is_one_time: true,
      },
      done: 'Upisan jednokratni prihod „Bonus": 20000 RSD, stigao u ponedeljak 30. novembra, Jelena. Računa se u budžet za novembar 2026. Može da se ispravi i ovde, a briše se u aplikaciji.',
    });
    expect(incomeDay(undefined, "received_on", TODAY)).toBe(TODAY);
    expect(() => incomeDay("2026-12-25", "received_on", TODAY)).toThrow(
      "An income is written down once it has come.",
    );
  });

  it("sends a regular income that still waits to confirm_income", () => {
    const one = "use confirm_income with income_id i1 of Nikola. If it is another";
    expect(() => add({ name: "plata" })).toThrow(one);
    // Only of the member it is said for.
    expect(add({ name: "plata", person: "Jelena" }).income.person_id).toBe(JELENA.id);
    // Both have one, and the call does not say whose it is.
    const both = [SALARY, { ...SALARY, id: "i2", person_id: JELENA.id }];
    expect(() => add({ name: "plata" }, TODAY, [], both)).toThrow(
      "with income_id i1 of Nikola or income_id i2 of Jelena; ask the member whose it is",
    );
    expect(() => add({ name: "plata", person: "Nikola" }, TODAY, [], both)).toThrow(one);
    // Confirmed already, so this is another one.
    expect(add({ name: "plata", amount: 5000 }, TODAY, [CONFIRMED]).income.is_one_time).toBe(true);
  });

  it("refuses the same one twice, but not another amount or day", () => {
    expect(() => add({ name: "bonus" }, TODAY, [BONUS])).toThrow(
      'Prihod „Bonus" je već upisan: 20000 RSD, četvrtak 24. decembra. Ako je ovo još jedan, upiši ga pod drugim nazivom.',
    );
    expect(add({ amount: 5000 }, TODAY, [BONUS]).income.amount).toBe(5000);
    expect(add({}, "2026-12-23", [BONUS]).income.received_on).toBe("2026-12-23");
  });
});

describe("change_income", () => {
  function change(args: ChangeIncomeArgs, entry: IncomeEntry = BONUS) {
    const patch = planChangeIncome(entry, args, { members: MEMBERS, today: TODAY });
    const said = { entry, patch, members: MEMBERS, today: TODAY, appUrl: APP };
    return { patch, done: changeIncomeResult(said).done };
  }

  it("changes a one-off, and says the month it still counts in", () => {
    const args = { new_name: "Bonus\nza godinu", new_amount: 25000, new_person: "Nikola" };
    expect(change({ ...args, new_received_on: "2026-11-30" })).toEqual({
      patch: {
        name: "Bonus za godinu",
        amount: 25000,
        received_on: "2026-11-30",
        person_id: NIKOLA.id,
      },
      done: 'Izmenjen prihod „Bonus": novi naziv je „Bonus za godinu"; iznos je bio 20000 RSD, sada je 25000 RSD; datum je bio četvrtak 24. decembra, sada je ponedeljak 30. novembra; član je sada Nikola. I dalje se računa u budžet za decembar 2026.',
    });
    expect(change({ remove: ["person"] }, { ...BONUS, person_id: NIKOLA.id }).done).toBe(
      'Izmenjen prihod „Bonus": član je sklonjen (bio je Nikola).',
    );
    expect(change({ new_received_on: "2026-12-20" }, { ...BONUS, received_on: null }).done).toBe(
      'Izmenjen prihod „Bonus": datum je sada nedelja 20. decembra.',
    );
  });

  it("changes only the amount and the day of a regular one", () => {
    const regular = { ...CONFIRMED, person_id: NIKOLA.id };
    // The name and the member it has already are not a change.
    const same = { new_name: "Plata", new_person: "Nikola" };
    expect(change({ new_amount: 178000, ...same }, regular).patch).toEqual({ amount: 178000 });
    // Nor a day still ahead, which the app can save, or two spaces inside the name.
    const ahead = { ...regular, name: "Plata  firma", received_on: "2027-01-10" };
    const again = { new_name: "Plata firma", new_received_on: "2027-01-10" };
    expect(change({ new_amount: 178000, ...again }, ahead).patch).toEqual({ amount: 178000 });
    for (const args of [
      { new_name: "x" },
      { new_person: "Jelena" },
      { remove: ["person" as const] },
    ]) {
      expect(() => change(args, regular)).toThrow(
        '„Plata" je redovni prihod, pa se ovde ispravljaju samo iznos i datum. Naziv i član se menjaju u aplikaciji: prvo u redovnim prihodima, pa se ovaj upis obriše i ponovo potvrdi.',
      );
    }
  });

  it("refuses a day to come, a contradiction, and a change of nothing", () => {
    expect(() => change({ new_received_on: "2026-12-25" })).toThrow("new_received_on is in the");
    expect(() => change({ new_person: "Nikola", remove: ["person"] })).toThrow("also sets");
    expect(() => change({ new_amount: 20000 })).toThrow(
      'Prihod „Bonus" je već takav. Ništa nije promenjeno.',
    );
  });
});
