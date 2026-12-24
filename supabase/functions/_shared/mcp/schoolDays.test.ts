import { describe, expect, it } from "vitest";

import type { SchoolAnchorRow, SchoolBreakRow } from "../school.ts";
import { schoolDaysAnswer, type SchoolDaysInput } from "./schoolDays.ts";

const APP = "https://pajcho.github.io/family-assistant-react";
/** A Sunday. */
const TODAY = "2026-12-20";

const JELENA = { id: "p-jelena", first_name: "Jelena", last_name: "Petrović" };
const LUCA = { id: "p-luca", first_name: "Luca", last_name: null };
const BIANCA = { id: "p-bianca", first_name: "Bianca", last_name: null };

const anchor = (person_id: string, extra: Partial<SchoolAnchorRow> = {}): SchoolAnchorRow => ({
  person_id,
  anchor_week_start: "2026-12-21",
  anchor_shift: "morning",
  flip_interval_weeks: 1,
  is_alternating: true,
  fixed_time_band: null,
  afternoon_uses_predcas: true,
  ...extra,
});

const WINTER: SchoolBreakRow = {
  id: "winter",
  name: "Zimski raspust",
  start_month: 12,
  start_day: 30,
  end_month: 1,
  end_day: 18,
};

const entry = (person_id: string, variant: "A" | "B", period_index: number, subject: string) => ({
  person_id,
  variant,
  day_of_week: 0,
  period_index,
  subject,
});

const ask = (args: Partial<SchoolDaysInput> = {}) =>
  schoolDaysAnswer({
    appUrl: APP,
    today: TODAY,
    from: "2026-12-21",
    to: "2026-12-21",
    personId: LUCA.id,
    members: [JELENA, LUCA, BIANCA],
    // Bianca is in the first grade: always in the morning, her subjects still rotate.
    anchors: [anchor(LUCA.id), anchor(BIANCA.id, { fixed_time_band: "morning" })],
    bell: null,
    entries: [
      entry(LUCA.id, "A", 2, "Srpski"),
      entry(LUCA.id, "A", 1, "Matematika"),
      entry(LUCA.id, "B", 1, "Istorija"),
      entry(BIANCA.id, "B", 1, "Svet oko nas"),
    ],
    breaks: [WINTER],
    breakMembers: [],
    ...args,
  });

describe("get_school", () => {
  it("answers with a finished day: the shift, the time and the classes in order", () => {
    expect(ask()).toEqual({
      today: TODAY,
      from: "2026-12-21",
      to: "2026-12-21",
      link: `${APP}/school`,
      children: [
        {
          person: "Luca",
          person_id: LUCA.id,
          weeks: [{ week_of: "2026-12-21", shift: "morning", first_bell: "08:00", timetable: "A" }],
          days: [
            {
              date: "2026-12-21",
              weekday: "Monday",
              start: "08:00",
              end: "09:35",
              classes: [
                { period: 1, time: "08:00-08:45", subject: "Matematika" },
                { period: 2, time: "08:50-09:35", subject: "Srpski" },
              ],
            },
          ],
        },
      ],
      school_breaks: [
        {
          name: "Zimski raspust",
          from: "2026-12-30",
          from_weekday: "Wednesday",
          to: "2027-01-18",
          to_weekday: "Monday",
          children: ["Luca"],
        },
      ],
    });
  });

  it("gives the time a child really goes when only the subjects change by the week", () => {
    const nextWeek = { from: "2026-12-28", to: "2026-12-28", personId: null };
    const { children } = ask(nextWeek);
    expect(children.map((c) => [c.person, c.weeks[0].shift, c.days[0]])).toEqual([
      [
        "Luca",
        "afternoon",
        {
          date: "2026-12-28",
          weekday: "Monday",
          start: "13:00",
          end: "13:45",
          classes: [{ period: 1, time: "13:00-13:45", subject: "Istorija" }],
        },
      ],
      [
        "Bianca",
        "morning",
        {
          date: "2026-12-28",
          weekday: "Monday",
          start: "08:00",
          end: "08:45",
          classes: [{ period: 1, time: "08:00-08:45", subject: "Svet oko nas" }],
        },
      ],
    ]);
  });

  it("names the break on a day off, and only for the children it covers", () => {
    const monday = { from: "2027-01-04", to: "2027-01-04", personId: null };
    const { children, school_breaks } = ask({
      ...monday,
      breakMembers: [{ break_id: "winter", person_id: BIANCA.id }],
    });
    expect(children.map((c) => c.days[0].school_break)).toEqual([undefined, "Zimski raspust"]);
    expect(children[0].days[0].classes).toHaveLength(2);
    expect(children[1].days[0]).toEqual({
      date: "2027-01-04",
      weekday: "Monday",
      school_break: "Zimski raspust",
      classes: [],
    });
    expect(school_breaks[0].children).toEqual(["Bianca"]);
  });

  it("says when nobody typed in a child's subjects, and who is not a pupil", () => {
    const missing = (args: Partial<SchoolDaysInput>) =>
      ask({ to: "2026-12-28", ...args }).children[0].weeks.map((w) => "no_timetable" in w);
    expect(missing({ entries: [] })).toEqual([true, true]);
    // Only one of the two alternating weeks was typed in.
    expect(missing({ entries: [entry(LUCA.id, "A", 1, "Matematika")] })).toEqual([false, true]);
    expect(missing({})).toEqual([false, false]);
    expect(() => ask({ personId: JELENA.id })).toThrow(
      "Jelena has no school set up in the app. Who does: Luca, Bianca.",
    );
    expect(() => ask({ personId: JELENA.id, anchors: [] })).toThrow("Nobody in the family does.");
    expect(ask({ personId: null, anchors: [] }).children).toEqual([]);
  });
});
