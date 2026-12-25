// supabase/functions/_shared/mcp/schoolDays.ts
//
// What get_school answers: finished school days per child, never raw timetable
// rows, so "koja je smena" and "kada ide u školu" need no working out by the
// AI app. The rules are in _shared/school.ts.
//
// Pure: no Supabase client and no Deno globals, so vitest runs it as is.

import { mondayOfWeek } from "../agenda.ts";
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
} from "../school.ts";
import { eachDay, weekdayOf } from "./dates.ts";
import { appLinks, memberName, type MemberRow } from "./reads.ts";
import { ToolError } from "./results.ts";

export interface SchoolDaysInput {
  appUrl: string;
  today: string;
  from: string;
  to: string;
  /** Only this child, or all of them. */
  personId: string | null;
  members: MemberRow[];
  anchors: SchoolAnchorRow[];
  bell: BellScheduleRow | null;
  entries: SchoolEntryRow[];
  breaks: SchoolBreakRow[];
  breakMembers: SchoolBreakMemberRow[];
}

/** The dates of a break with their weekdays, so the AI app does not work those out itself. */
function breakDates(brk: SchoolBreakRow, today: string) {
  const dates = nextBreakDates(brk, today);
  if (!dates) return null;
  const { from, to } = dates;
  return { from, from_weekday: weekdayOf(from), to, to_weekday: weekdayOf(to) };
}

export function schoolDaysAnswer(input: SchoolDaysInput) {
  const { from, to, today, breakMembers } = input;
  const anchors = new Map(input.anchors.map((a) => [a.person_id, a]));
  // A pupil is a member with a shift, as on the school page.
  const allPupils = input.members.filter((m) => anchors.has(m.id));
  const pupils = allPupils.filter((m) => input.personId === null || m.id === input.personId);
  if (input.personId !== null && pupils.length === 0) {
    const asked = input.members.find((m) => m.id === input.personId);
    const known = allPupils.map(memberName).join(", ");
    throw new ToolError(
      `${asked ? memberName(asked) : "This member"} has no school set up in the app. ${known ? `Who does: ${known}.` : "Nobody in the family does."}`,
    );
  }
  const bell = input.bell ?? DEFAULT_BELL_SCHEDULE;
  const days = eachDay(from, to);

  return {
    today,
    from,
    to,
    link: appLinks(input.appUrl).school,
    children: pupils.map((pupil) => {
      const anchor = anchors.get(pupil.id) as SchoolAnchorRow;
      const weeks = [...new Set(days.map(mondayOfWeek))].map((monday) => {
        const week = schoolWeek(anchor, monday);
        return { monday, week, times: classTimes(bell, week) };
      });
      return {
        person: memberName(pupil),
        person_id: pupil.id,
        weeks: weeks.map(({ monday, week, times }) => ({
          week_of: monday,
          shift: week.shift,
          first_bell: times[0].start,
          timetable: week.timetable,
          // Without this, a week whose subjects nobody typed in looks free.
          ...(input.entries.some((e) => e.person_id === pupil.id && e.variant === week.timetable)
            ? {}
            : { no_timetable: "The family has not entered this week's subjects in the app." }),
        })),
        days: days.map((date) => {
          const inWeek = weeks.find((w) => w.monday === mondayOfWeek(date));
          const breaks = input.breaks.filter(
            (b) => isInBreak(date, b) && breakCovers(b, pupil.id, breakMembers),
          );
          const classes =
            inWeek && breaks.length === 0
              ? classesOn({ date, personId: pupil.id, ...inWeek, entries: input.entries })
              : [];
          return {
            date,
            weekday: weekdayOf(date),
            ...(breaks.length > 0 ? { school_break: breaks.map((b) => b.name).join(", ") } : {}),
            ...(classes.length > 0
              ? { start: classes[0].start, end: classes[classes.length - 1].end }
              : {}),
            classes: classes.map((c) => ({
              period: c.period,
              time: `${c.start}-${c.end}`,
              subject: c.subject,
            })),
          };
        }),
      };
    }),
    // The running one or the next, with its real dates: the app keeps no year.
    school_breaks: input.breaks
      .map((brk) => ({
        name: brk.name,
        ...breakDates(brk, today),
        children: pupils.filter((p) => breakCovers(brk, p.id, breakMembers)).map(memberName),
      }))
      .filter((brk) => brk.from !== undefined && brk.children.length > 0)
      .sort((a, b) => (a.from ?? "").localeCompare(b.from ?? "")),
  };
}
