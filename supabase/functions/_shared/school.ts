// supabase/functions/_shared/school.ts
//
// Which classes a child has on a date and when they are, worked out from the
// family's timetable, bell schedule, shifts and school breaks. The same rules
// as src/utils/schoolTimetable.ts and schoolOverview.ts in the app; the parity
// test (school.parity.test.ts) keeps the two halves together.
//
// The family types only subjects. Two things change by the week, on their own:
//   - the timetable: A in the weeks the child's shift is morning, B in afternoon
//     weeks;
//   - the class times: those of the shift, unless `fixed_time_band` pins them.
//     1st and 2nd graders switch between A and B but always go in the morning.
//
// Pure, with dates as `YYYY-MM-DD` strings.

import {
  addDays,
  deriveShiftForWeek,
  mondayFirstDowFor,
  pad2,
  type ShiftAnchorRow,
} from "./agenda.ts";

export type SchoolShift = "morning" | "afternoon";

/** A child is a pupil when they have one of these. */
export interface SchoolAnchorRow extends ShiftAnchorRow {
  fixed_time_band: SchoolShift | null;
  afternoon_uses_predcas: boolean;
}

export interface BellScheduleRow {
  period_minutes: number;
  small_break_minutes: number;
  big_break_minutes: number;
  max_periods: number;
  morning_start: string;
  morning_big_break_after: number;
  afternoon_start: string;
  afternoon_big_break_after: number;
  afternoon_predcas_start: string;
  afternoon_predcas_big_break_after: number;
}

/** What the app shows until the family saves its own (`BELL_DEFAULTS` in useBellSchedule.ts). */
export const DEFAULT_BELL_SCHEDULE: BellScheduleRow = {
  period_minutes: 45,
  small_break_minutes: 5,
  big_break_minutes: 20,
  max_periods: 7,
  morning_start: "08:00",
  morning_big_break_after: 2,
  afternoon_start: "14:00",
  afternoon_big_break_after: 2,
  afternoon_predcas_start: "13:00",
  afternoon_predcas_big_break_after: 3,
};

export interface SchoolEntryRow {
  person_id: string;
  variant: "A" | "B";
  /** 0 = Monday .. 6 = Sunday. */
  day_of_week: number;
  /** 1-based class of the day. */
  period_index: number;
  subject: string;
}

/** Month and day only, both ends included: a break comes back every year. */
export interface SchoolBreakRow {
  id: string;
  name: string;
  start_month: number;
  start_day: number;
  end_month: number;
  end_day: number;
}

export interface SchoolBreakMemberRow {
  break_id: string;
  person_id: string;
}

/** What one week is like for a child. */
export interface SchoolWeek {
  timetable: "A" | "B";
  /** When the child really goes. */
  shift: SchoolShift;
  /** The earlier afternoon start applies. */
  usesPredcas: boolean;
}

export function schoolWeek(anchor: SchoolAnchorRow, monday: string): SchoolWeek {
  const rota = deriveShiftForWeek(anchor, monday);
  const shift = anchor.fixed_time_band ?? rota;
  return {
    timetable: rota === "morning" ? "A" : "B",
    shift,
    usesPredcas: shift === "afternoon" && anchor.afternoon_uses_predcas,
  };
}

export interface ClassTime {
  /** `HH:MM` */
  start: string;
  end: string;
}

/** The week's class times in order: the first class, the second, and so on. */
export function classTimes(
  bell: BellScheduleRow,
  week: Pick<SchoolWeek, "shift" | "usesPredcas">,
): ClassTime[] {
  const [start, bigBreakAfter] =
    week.shift === "morning"
      ? [bell.morning_start, bell.morning_big_break_after]
      : week.usesPredcas
        ? [bell.afternoon_predcas_start, bell.afternoon_predcas_big_break_after]
        : [bell.afternoon_start, bell.afternoon_big_break_after];
  const clock = (minutes: number) => `${pad2(Math.floor(minutes / 60) % 24)}:${pad2(minutes % 60)}`;

  const [hour, minute] = start.split(":").map(Number);
  let at = hour * 60 + minute;
  const count = Math.max(1, Math.min(12, bell.max_periods));
  return Array.from({ length: count }, (_, i) => {
    const time = { start: clock(at), end: clock(at + bell.period_minutes) };
    at +=
      bell.period_minutes +
      (i + 1 === bigBreakAfter ? bell.big_break_minutes : bell.small_break_minutes);
    return time;
  });
}

export interface SchoolClass extends ClassTime {
  /** Which class of the day it is, from 1. */
  period: number;
  subject: string;
}

/** The child's classes on `date` by the timetable alone: a break is the caller's to check. */
export function classesOn(args: {
  date: string;
  personId: string;
  week: SchoolWeek;
  times: ClassTime[];
  entries: SchoolEntryRow[];
}): SchoolClass[] {
  const dayOfWeek = mondayFirstDowFor(args.date);
  return args.entries
    .filter(
      (e) =>
        e.person_id === args.personId &&
        e.variant === args.week.timetable &&
        e.day_of_week === dayOfWeek &&
        // Beyond the day's last class: the app leaves it out too.
        e.period_index <= args.times.length,
    )
    .map((e) => ({
      period: e.period_index,
      ...args.times[e.period_index - 1],
      subject: e.subject,
    }))
    .sort((a, b) => a.period - b.period);
}

/** Whether `date` is in the break, in any year. An end before the start wraps the New Year. */
export function isInBreak(date: string, brk: SchoolBreakRow): boolean {
  // Compared as month * 100 + day, so 29 February is safe in every year.
  const day = Number(date.slice(5, 7)) * 100 + Number(date.slice(8, 10));
  const from = brk.start_month * 100 + brk.start_day;
  const to = brk.end_month * 100 + brk.end_day;
  return from <= to ? day >= from && day <= to : day >= from || day <= to;
}

/** Whether the break is this child's: one with nobody named on it is every child's. */
export function breakCovers(
  brk: SchoolBreakRow,
  personId: string,
  breakMembers: SchoolBreakMemberRow[],
): boolean {
  const named = breakMembers.filter((m) => m.break_id === brk.id);
  return named.length === 0 || named.some((m) => m.person_id === personId);
}

/**
 * The break's dates this time round: the one running on `today`, else the next
 * one. Null when no day of the coming year is in it.
 */
export function nextBreakDates(
  brk: SchoolBreakRow,
  today: string,
): { from: string; to: string } | null {
  const YEAR = 366;
  let from = today;
  for (let i = 0; !isInBreak(from, brk); i++) {
    if (i === YEAR) return null;
    from = addDays(from, 1);
  }
  if (from === today) {
    for (let i = 0; i < YEAR && isInBreak(addDays(from, -1), brk); i++) from = addDays(from, -1);
  }
  let to = from;
  for (let i = 0; i < YEAR && isInBreak(addDays(to, 1), brk); i++) to = addDays(to, 1);
  return { from, to };
}
