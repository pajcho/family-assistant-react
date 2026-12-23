import { describe, expect, it, vi } from "vitest";

import { addDays } from "./agenda.ts";
import {
  type BellScheduleRow,
  breakCovers,
  classesOn,
  classTimes,
  DEFAULT_BELL_SCHEDULE,
  isInBreak,
  nextBreakDates,
  type SchoolAnchorRow,
  type SchoolBreakMemberRow,
  type SchoolBreakRow,
  type SchoolEntryRow,
  schoolWeek,
} from "./school.ts";
import { BELL_DEFAULTS } from "@/hooks/useBellSchedule";
import type {
  BellSchedule,
  SchoolBreak,
  SchoolShiftAnchor,
  SchoolTimetableEntry,
} from "@/types/database";
import { nextBreak, weekOutlook } from "@/utils/schoolOverview";
import { resolveSchoolBreakDays, resolveSchoolWeekBlocks } from "@/utils/schoolTimetable";

// The bell defaults live next to a hook, whose client needs env that CI has not.
vi.mock("@/lib/supabase", () => ({ supabase: {} }));

/**
 * A child's school days exist twice: in src/utils/schoolTimetable.ts and
 * schoolOverview.ts for the app, and in _shared/school.ts for the AI apps'
 * `get_school`. A parent who asks their AI app when school starts tomorrow and
 * then opens the school page must see the same time, so this compares OUTPUT
 * over a generated corpus, the way agenda.parity.test.ts does for termins.
 */

/** Deterministic LCG - a seeded corpus fails reproducibly, unlike Math.random. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const CHILDREN = ["luca", "bianca"];
const WEEKS = 60;

/** One family's school setup, with every option the settings offer. */
function family(rand: () => number) {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)];
  const int = (from: number, to: number) => from + Math.floor(rand() * (to - from + 1));

  const bell: BellScheduleRow = {
    period_minutes: pick([30, 45, 50]),
    small_break_minutes: pick([0, 5, 10]),
    big_break_minutes: pick([15, 20, 25]),
    max_periods: int(1, 8),
    morning_start: pick(["07:30:00", "08:00:00", "08:15"]),
    morning_big_break_after: int(0, 4),
    afternoon_start: pick(["14:00:00", "13:45"]),
    afternoon_big_break_after: int(0, 4),
    afternoon_predcas_start: pick(["13:00:00", "13:10"]),
    afternoon_predcas_big_break_after: int(0, 4),
  };
  const anchors: SchoolAnchorRow[] = CHILDREN.map((person_id) => ({
    person_id,
    anchor_week_start: addDays("2026-08-31", 7 * int(-10, 10)),
    anchor_shift: pick(["morning", "afternoon"] as const),
    flip_interval_weeks: int(1, 3),
    is_alternating: rand() < 0.8,
    fixed_time_band: pick([null, null, "morning", "afternoon"] as const),
    afternoon_uses_predcas: rand() < 0.5,
  }));
  const entries: SchoolEntryRow[] = CHILDREN.flatMap((person_id) =>
    (["A", "B"] as const).flatMap((variant) =>
      Array.from({ length: 7 }, (_, day_of_week) => day_of_week).flatMap((day_of_week) =>
        Array.from({ length: 8 }, (_, i) => i + 1)
          .filter(() => rand() < 0.5)
          .map((period_index) => ({
            person_id,
            variant,
            day_of_week,
            period_index,
            subject: `${variant}${day_of_week}${period_index}`,
          })),
      ),
    ),
  );
  const breaks: SchoolBreakRow[] = [
    // The winter one wraps the New Year; February's ends on a day most years lack.
    { id: "winter", name: "Zimski", start_month: 12, start_day: 30, end_month: 1, end_day: 20 },
    { id: "feb", name: "Februarski", start_month: 2, start_day: 15, end_month: 2, end_day: 29 },
    {
      id: "any",
      name: "Neki",
      start_month: int(1, 12),
      start_day: int(1, 28),
      end_month: int(1, 12),
      end_day: int(1, 28),
    },
  ].filter(() => rand() < 0.7);
  const breakMembers: SchoolBreakMemberRow[] = breaks.flatMap((brk) =>
    CHILDREN.filter(() => rand() < 0.3).map((person_id) => ({ break_id: brk.id, person_id })),
  );
  return { bell, anchors, entries, breaks, breakMembers };
}

const families = Array.from({ length: 30 }, (_, i) => family(lcg(i + 1)));

const membersByBreak = (members: SchoolBreakMemberRow[]) => {
  const map = new Map<string, Set<string>>();
  for (const m of members) map.set(m.break_id, (map.get(m.break_id) ?? new Set()).add(m.person_id));
  return map;
};

describe("school days, compared with the app", () => {
  it("starts from the same bell schedule", () => {
    expect(DEFAULT_BELL_SCHEDULE).toEqual(BELL_DEFAULTS);
  });

  it("puts the same classes on the same days at the same times", () => {
    let classes = 0;
    let breakDays = 0;
    for (const f of families) {
      const memberIdsByBreak = membersByBreak(f.breakMembers);
      for (let w = 0; w < WEEKS; w++) {
        const monday = addDays("2026-08-31", 7 * w);
        const blocks = resolveSchoolWeekBlocks({
          weekStart: monday,
          bell: f.bell as BellSchedule,
          entries: f.entries as SchoolTimetableEntry[],
          shiftAnchorsByPersonId: new Map(
            f.anchors.map((a) => [a.person_id, a as SchoolShiftAnchor]),
          ),
          breaks: f.breaks as SchoolBreak[],
          breakMemberIdsByBreak: memberIdsByBreak,
        });
        for (const anchor of f.anchors) {
          const week = schoolWeek(anchor, monday);
          const times = classTimes(f.bell, week);
          expect({
            weekStart: monday,
            variant: week.timetable,
            band: week.shift,
            startTime: times[0].start,
            usesPredcas: week.usesPredcas,
          }).toEqual(weekOutlook(anchor as SchoolShiftAnchor, f.bell as BellSchedule, monday));

          const appBreaks = resolveSchoolBreakDays({
            weekStart: monday,
            personIds: [anchor.person_id],
            breaks: f.breaks as SchoolBreak[],
            memberIdsByBreak,
          });
          for (let d = 0; d < 7; d++) {
            const date = addDays(monday, d);
            const names = f.breaks
              .filter((b) => breakCovers(b, anchor.person_id, f.breakMembers) && isInBreak(date, b))
              .map((b) => b.name);
            expect(names).toEqual(appBreaks.get(date)?.names ?? []);
            const ours =
              names.length > 0
                ? []
                : classesOn({ date, personId: anchor.person_id, week, times, entries: f.entries });
            expect(ours).toEqual(
              blocks
                .filter((b) => b.personId === anchor.person_id && b.date === date)
                .map((b) => ({
                  period: b.periodIndex,
                  start: b.startTime,
                  end: b.endTime,
                  subject: b.subject,
                })),
            );
            classes += ours.length;
            breakDays += names.length;
          }
        }
      }
    }
    // The corpus must reach both, or it proves nothing.
    expect(classes).toBeGreaterThan(10_000);
    expect(breakDays).toBeGreaterThan(1_000);
  });

  it("finds the same next break", () => {
    for (const f of families) {
      for (const brk of f.breaks) {
        for (let i = 0; i < 40; i++) {
          const today = addDays("2026-09-01", i * 23);
          const dates = nextBreakDates(brk, today);
          const hit = nextBreak({
            today,
            breaks: [brk as SchoolBreak],
            memberIdsByBreak: new Map(),
            personIds: ["luca"],
          });
          expect(dates && (dates.from > today ? dates.from : today)).toBe(hit?.date ?? null);
        }
      }
    }
  });
});

describe("a school break's dates", () => {
  const winter: SchoolBreakRow = {
    id: "w",
    name: "Zimski raspust",
    start_month: 12,
    start_day: 30,
    end_month: 1,
    end_day: 20,
  };

  it("cover the whole break, before it starts and while it runs", () => {
    const dates = { from: "2026-12-30", to: "2027-01-20" };
    expect(nextBreakDates(winter, "2026-12-20")).toEqual(dates);
    expect(nextBreakDates(winter, "2026-12-30")).toEqual(dates);
    expect(nextBreakDates(winter, "2027-01-20")).toEqual(dates);
    expect(nextBreakDates(winter, "2027-01-21")).toEqual({ from: "2027-12-30", to: "2028-01-20" });
  });

  it("end on 28 February when the year has no 29th", () => {
    const february = { ...winter, start_month: 2, start_day: 15, end_month: 2, end_day: 29 };
    expect(nextBreakDates(february, "2027-01-01")).toEqual({
      from: "2027-02-15",
      to: "2027-02-28",
    });
    expect(nextBreakDates(february, "2028-01-01")).toEqual({
      from: "2028-02-15",
      to: "2028-02-29",
    });
  });
});
