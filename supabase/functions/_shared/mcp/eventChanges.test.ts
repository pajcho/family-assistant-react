import { describe, expect, it } from "vitest";

import type { Today } from "./dates.ts";
import {
  type ChangeEventArgs,
  changeEventResult,
  type EventContext,
  type EventDetails,
  planChangeEvent,
} from "./eventChanges.ts";

const APP = "https://pajcho.github.io/family-assistant-react";
/** A Sunday. */
const NOW: Today = {
  date: "2026-12-20",
  weekday: "Sunday",
  time: "10:00",
  time_zone: "Europe/Belgrade",
};

const NIKOLA = { id: "11111111-1111-4111-8111-111111111111", name: "Nikola" };
const JELENA = { id: "22222222-2222-4222-8222-222222222222", name: "Jelena" };
const LUCA = { id: "33333333-3333-4333-8333-333333333333", name: "Luca" };
const MEMBERS = [NIKOLA, JELENA, LUCA];

const EVENT: EventDetails = {
  id: "c0a17be8-77fe-40b4-8bdd-766122718db8",
  name: "Roditeljski sastanak",
  description: null,
  notes: null,
  date: "2026-12-24",
  end_date: null,
  start_time: "18:00:00",
  end_time: "19:00:00",
  remind_minutes_before: null,
  canceled_at: null,
};

function change(
  args: ChangeEventArgs,
  over: Partial<EventDetails> = {},
  participants: EventContext["participants"] = [],
) {
  return planChangeEvent({ event: { ...EVENT, ...over }, participants }, args, MEMBERS, NOW);
}

/** The whole `done` sentence of a change. */
function done(
  args: ChangeEventArgs,
  over: Partial<EventDetails> = {},
  participants: EventContext["participants"] = [],
  participantsSaved = true,
) {
  return changeEventResult({
    ctx: { event: { ...EVENT, ...over }, participants },
    change: change(args, over, participants),
    participantsSaved,
    today: NOW.date,
    appUrl: APP,
  }).done;
}

describe("change_event", () => {
  it("writes only what differs, trimmed and on one line as the app's form has it", () => {
    const args = {
      new_title: " Sastanak\nu školi ",
      new_note: " Poneti\nsvesku ",
      new_description: " Druga\nučionica ",
      remind_minutes_before: 15,
    };
    expect(change(args).patch).toEqual({
      name: "Sastanak u školi",
      notes: "Poneti svesku",
      description: "Druga učionica",
      remind_minutes_before: 15,
    });
    expect(change({ ...args, new_title: EVENT.name }, { notes: "Poneti svesku" }).patch).toEqual({
      description: "Druga učionica",
      remind_minutes_before: 15,
    });
    // A note saved with line breaks, before release 4, and sent back as it is.
    const note = "Poneti:\n- svesku";
    expect(() => change({ new_note: note }, { notes: note })).toThrow("je već takav");
  });

  it("says which event it was, what changed and what a text was before", () => {
    expect(
      done(
        { new_title: "Sastanak", new_note: "Poneti svesku", new_description: "Učionica 5" },
        { notes: "Poneti olovku" },
      ),
    ).toBe(
      'Izmenjen događaj „Roditeljski sastanak" (četvrtak 24. decembra, 18:00-19:00): novi naziv je „Sastanak"; opis je sada „Učionica 5"; napomena je bila „Poneti olovku", sada je „Poneti svesku".',
    );
    expect(
      done(
        { remove: ["note", "description", "reminder"] },
        { notes: "Poneti olovku", description: "Učionica 5", remind_minutes_before: 30 },
      ),
    ).toBe(
      'Izmenjen događaj „Roditeljski sastanak" (četvrtak 24. decembra, 18:00-19:00): opis je sklonjen (bio je „Učionica 5"); napomena je sklonjena (bila je „Poneti olovku"); podsetnik je skinut.',
    );
  });

  it("only says that a long text changed when the part it quotes did not", () => {
    const notes = "Poneti svesku. ".repeat(20).trim();
    expect(done({ new_note: `${notes} I olovku.` }, { notes })).toContain(
      "): napomena je izmenjena.",
    );
  });

  it("says when a reminder goes out and to whom", () => {
    expect(done({ remind_minutes_before: 15 })).toBe(
      'Izmenjen događaj „Roditeljski sastanak" (četvrtak 24. decembra, 18:00-19:00): podsetnik u 17:45. Podsetnik važi za sve članove kojima su obaveštenja uključena.',
    );
    // Over several days it counts from the start of the first one.
    expect(done({ remind_minutes_before: 30 }, { end_date: "2026-12-26" })).toContain(
      "podsetnik u četvrtak 24. decembra u 17:30.",
    );
  });

  it("refuses a reminder that could never arrive", () => {
    expect(() => change({ remind_minutes_before: 15 }, { start_time: null })).toThrow(
      '"Roditeljski sastanak" has no start time',
    );
    expect(() => change({ remind_minutes_before: 10 })).toThrow("The app has 5, 15, 30 minutes.");
    expect(() =>
      change({ remind_minutes_before: 30 }, { date: NOW.date, start_time: "10:30:00" }),
    ).toThrow("podsetnik u 10:00 ne bi stigao, jer je to vreme već prošlo.");
    expect(() =>
      change({ remind_minutes_before: 15 }, { canceled_at: "2026-12-19T10:00:00Z" }),
    ).toThrow("je otkazan, pa podsetnik ne bi stigao. Prvo ga vrati, pa onda dodaj podsetnik.");
  });

  it("adds only members who are not there yet, and names everybody after", () => {
    const both = { add_participants: ["luca", "Jelena", LUCA.id] };
    expect(change(both, {}, [JELENA]).added).toEqual([LUCA]);
    expect(done(both, {}, [JELENA])).toContain(
      "): učesnici su sada: Jelena, Luca. Učesnici se skidaju samo u aplikaciji.",
    );
    // Nobody chosen meant the whole family, so the member hears when this ends.
    expect(done({ add_participants: ["Luca"] })).toContain(
      "): učesnici su sada: Luca (pre je bio za celu porodicu). ",
    );
    expect(done({ add_participants: ["Nikola", "Jelena", "Luca"] })).toContain(
      "): učesnici su sada: Nikola, Jelena, Luca. ",
    );
    expect(done({ add_participants: ["Luca"], new_note: "Poklon" }, {}, [LUCA])).toContain(
      '): napomena je sada „Poklon"; učesnici su i dalje: Luca.',
    );
    expect(() => change({ add_participants: ["Pera"] })).toThrow("Pera");
  });

  it("says which members were not saved when only the rest was", () => {
    expect(done({ add_participants: ["Luca"], new_note: "Poklon" }, {}, [], false)).toContain(
      '): napomena je sada „Poklon". Učesnici (Luca) nisu sačuvani: dodaj ih u aplikaciji.',
    );
  });

  it("changes a cancelled event too, as the app does, and links to where it still shows", () => {
    const canceled = { ...EVENT, canceled_at: "2026-12-19T10:00:00Z" };
    const ctx = { event: canceled, participants: [] };
    const answer = changeEventResult({
      ctx,
      change: planChangeEvent(ctx, { new_note: "Novi termin u januaru" }, MEMBERS, NOW),
      participantsSaved: true,
      today: NOW.date,
      appUrl: APP,
    });
    expect(answer).toEqual({
      done: 'Izmenjen događaj „Roditeljski sastanak" (četvrtak 24. decembra, 18:00-19:00): napomena je sada „Novi termin u januaru". Događaj je i dalje otkazan.',
      fix_in_app: `${APP}/events`,
      event_id: EVENT.id,
    });
  });

  it("refuses a call that changes nothing or contradicts itself", () => {
    const same = 'Događaj „Roditeljski sastanak" je već takav. Ništa nije promenjeno.';
    expect(() => change({})).toThrow(same);
    expect(() => change({ new_title: EVENT.name })).toThrow(same);
    expect(() => change({ remove: ["note"] })).toThrow(same);
    expect(() => change({ add_participants: ["Luca"] }, {}, [LUCA])).toThrow(same);
    expect(() => change({ remind_minutes_before: 15 }, { remind_minutes_before: 15 })).toThrow(
      same,
    );
    const clashes: ChangeEventArgs[] = [
      { remove: ["note"], new_note: "Poklon" },
      { remove: ["description"], new_description: "Poklon" },
      { remove: ["reminder"], remind_minutes_before: 15 },
    ];
    for (const clash of clashes) {
      expect(() => change(clash)).toThrow("remove names something this call also sets");
    }
    expect(() => change({ new_note: "  " })).toThrow(
      'new_note is empty. To take it off, pass remove: ["note"].',
    );
  });
});
