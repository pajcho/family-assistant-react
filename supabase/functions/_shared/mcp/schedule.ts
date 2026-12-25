// supabase/functions/_shared/mcp/schedule.ts
//
// Reminders and repeats as the task, event and bill tools take, check and say
// them. The choices are the app's own (src/components/tasks/taskDraft.ts,
// src/components/ui/reminder-select.tsx and the payment form; schedule.test.ts
// fails when the two drift): the database would take more, but the app's forms
// could not show it.
//
// A reminder goes out only in its exact minute, with no catching up
// (functions/send-due-pushes), so one whose minute has passed is refused
// instead of promised. Whether a member has notifications on is closed to AI
// apps, so no text here promises that a push arrives.
//
// Pure: no Supabase client and no Deno globals, so vitest runs it as is.

import { addDays, mondayFirstDowFor } from "../agenda.ts";
import {
  expandTaskOccurrences,
  type TaskOccurrenceRecord,
  type TaskRecurrencePeriod,
  type TaskSeries,
} from "../expandTask.ts";
import { assertDate, minutesOf, timeOf, type Today } from "./dates.ts";
import { MemberRefusal, ToolError } from "./results.ts";
import { srDay, srList, srOnDate, WEEKDAYS_PLURAL } from "./serbian.ts";

// ──── Reminders ────

/** Minutes before a task's time. 0 is the moment it is due. */
export const TASK_REMIND_MINUTES = [0, 15, 30, 60, 120] as const;
/** Days before a task with no time, each member's own morning time. 0 is that morning. */
export const TASK_REMIND_DAYS = [0, 1, 3, 7, 14] as const;
/** Minutes before an event starts. */
export const EVENT_REMIND_MINUTES = [5, 15, 30] as const;
/** Days before a bill is due, each member's own morning time. 0 is that morning. */
export const PAYMENT_REMIND_DAYS = [0, 1, 3, 7] as const;

/** `DEFAULT_MORNING_TIME` of send-due-pushes: a member's own time is closed to AI apps. */
const USUAL_MORNING = "08:00";

export interface ReminderColumns {
  remind_minutes_before: number | null;
  remind_days_before: number | null;
}

export const NO_REMINDER: ReminderColumns = {
  remind_minutes_before: null,
  remind_days_before: null,
};

export function hasReminder(reminder: ReminderColumns): boolean {
  return reminder.remind_minutes_before !== null || reminder.remind_days_before !== null;
}

/** Throws unless `value` is one of the app's choices; the AI app asks with them. */
function assertChoice(value: number, choices: readonly number[], field: string, unit: string) {
  if (!choices.includes(value)) {
    throw new ToolError(
      `${field}: ${value} is not a choice. The app has ${choices.join(", ")} ${unit}. Ask the member which one they want.`,
    );
  }
  return value;
}

/**
 * The reminder columns of a task, as `taskDraftColumns` keeps them: minutes
 * only with a time, days only with a date and no time.
 */
export function taskReminder(
  args: { remind_minutes_before?: number; remind_days_before?: number },
  due: { date: string | null; time: string | null },
  prefix = "",
): ReminderColumns {
  const { remind_minutes_before: minutes, remind_days_before: days } = args;
  if (minutes === undefined && days === undefined) return NO_REMINDER;
  if (!due.date) {
    const given = minutes === undefined ? "remind_days_before" : "remind_minutes_before";
    throw new ToolError(`${prefix}${given} needs a date.`);
  }
  if (due.time) {
    if (days !== undefined) {
      throw new ToolError(
        `${prefix}remind_days_before is for a task with no time. This one is due at ${due.time}: use remind_minutes_before.`,
      );
    }
    const field = `${prefix}remind_minutes_before`;
    return {
      remind_minutes_before: assertChoice(minutes as number, TASK_REMIND_MINUTES, field, "minutes"),
      remind_days_before: null,
    };
  }
  if (minutes !== undefined) {
    throw new ToolError(
      `${prefix}remind_minutes_before needs a time. With only a date, use remind_days_before.`,
    );
  }
  const field = `${prefix}remind_days_before`;
  return {
    remind_minutes_before: null,
    remind_days_before: assertChoice(days as number, TASK_REMIND_DAYS, field, "days"),
  };
}

/** An event's reminder, as the event form keeps it: only with a start time. */
export function eventReminder(minutes: number | undefined, startTime: string | null) {
  if (minutes === undefined) return null;
  if (!startTime) throw new ToolError("remind_minutes_before needs start_time.");
  return assertChoice(minutes, EVENT_REMIND_MINUTES, "remind_minutes_before", "minutes");
}

/** A bill's reminder, as the payment form keeps it: a bill has no time, so only days. */
export function paymentReminder(days: number): ReminderColumns {
  return {
    remind_minutes_before: null,
    remind_days_before: assertChoice(days, PAYMENT_REMIND_DAYS, "remind_days_before", "days"),
  };
}

/** The minute a timed reminder goes out; before midnight it lands on the day before. */
export function reminderMinute(
  date: string,
  time: string,
  minutesBefore: number,
): { date: string; time: string } {
  const minutes = minutesOf(time) - minutesBefore;
  return minutes >= 0
    ? { date, time: timeOf(minutes) }
    : { date: addDays(date, -1), time: timeOf(minutes + 24 * 60) };
}

/** Whether that minute is gone. The current one is: its run has already started. */
function isPast(at: { date: string; time: string }, now: Today): boolean {
  return at.date < now.date || (at.date === now.date && at.time <= now.time);
}

/** One reminder of something due on `date`: when it goes out, as `done` says it. */
export interface ReminderMoment {
  /** "u 16:45", or with its day: "u utorak 22. decembra u 23:45". */
  when: string;
  past: boolean;
}

export function reminderMoment(
  reminder: ReminderColumns,
  due: { date: string; time: string | null },
  now: Today,
  /** Set where the sentence does not already say the due date. */
  nameDay = false,
): ReminderMoment | null {
  if (reminder.remind_minutes_before !== null && due.time) {
    const at = reminderMinute(due.date, due.time, reminder.remind_minutes_before);
    const day = nameDay || at.date !== due.date ? `${srOnDate(at.date, now.date)} ` : "";
    return { when: `${day}u ${at.time}`, past: isPast(at, now) };
  }
  if (reminder.remind_days_before !== null && !due.time) {
    const date = addDays(due.date, -reminder.remind_days_before);
    return {
      when: `${srOnDate(date, now.date)} ujutru (obično u ${USUAL_MORNING})`,
      past: isPast({ date, time: USUAL_MORNING }, now),
    };
  }
  return null;
}

/** Refuses a reminder whose minute has passed: it would never arrive. `what` is the title. */
export function assertReminderAhead(moment: ReminderMoment | null, what: string): void {
  if (moment?.past) {
    throw new MemberRefusal(
      `„${what}": podsetnik ${moment.when} ne bi stigao, jer je to vreme već prošlo.`,
    );
  }
}

/** Past the widest gap between two repeats (6 months) and the earliest notice (14 days). */
const FIRST_REMINDER_HORIZON_DAYS = 400;

/**
 * The first reminder of a repeating task that will still go out, and the day
 * of the repeat it is for. A finished or a skipped repeat has none, as in
 * send-due-pushes. Null when none is left.
 */
export function firstRepeatReminder(
  series: TaskSeries,
  time: string | null,
  reminder: ReminderColumns,
  occurrencesByKey: Map<string, TaskOccurrenceRecord[]>,
  now: Today,
): (ReminderMoment & { on: string }) | null {
  const start = series.due_date && series.due_date > now.date ? series.due_date : now.date;
  // From today, not from the start: the first repeat may be moved to before it.
  const ahead = expandTaskOccurrences(
    series,
    now.date,
    addDays(start, FIRST_REMINDER_HORIZON_DAYS),
    occurrencesByKey,
  )
    .filter((instance) => !instance.isDone && !instance.isSkipped)
    .map((instance) => instance.effectiveDate)
    .sort();
  for (const on of ahead) {
    const moment = reminderMoment(reminder, { date: on, time }, now, true);
    if (moment && !moment.past) return { ...moment, on };
  }
  return null;
}

/** The refusal of a reminder that no repeat is far enough away for. */
export function noReminderLeft(reminder: ReminderColumns, what: string): MemberRefusal {
  return new MemberRefusal(
    `„${what}": ${repeatReminderText(reminder)} ne bi stigao, jer je njegovo vreme prošlo za sva ponavljanja.`,
  );
}

/** How a reminder on every repeat is said: "podsetnik 15 minuta ranije". */
export function repeatReminderText(reminder: ReminderColumns): string {
  const { remind_minutes_before: minutes, remind_days_before: days } = reminder;
  if (minutes !== null) {
    if (minutes === 0) return "podsetnik u to vreme";
    if (minutes < 60) return `podsetnik ${minutes} minuta ranije`;
    return minutes === 60 ? "podsetnik sat ranije" : `podsetnik ${minutes / 60} sata ranije`;
  }
  if (days === null) return "";
  if (days === 0) return "podsetnik istog dana ujutru";
  return days === 1 ? "podsetnik dan pre ujutru" : `podsetnik ${days} dana pre ujutru`;
}

/**
 * Who a reminder goes to. An event or a family task reminds every member who
 * has notifications on, a private task only its owner.
 */
export function reminderAudience(reminded: { personal: boolean }[]): string {
  if (reminded.length === 0) return "";
  const one = reminded.length === 1;
  const noun = one ? "Podsetnik važi" : "Podsetnici važe";
  if (reminded.every((r) => r.personal)) {
    return ` ${noun} samo za tebe, ako su ti obaveštenja uključena.`;
  }
  if (reminded.every((r) => !r.personal)) {
    return ` ${noun} za sve članove kojima su obaveštenja uključena.`;
  }
  return " Podsetnici za privatne zadatke važe samo za tebe, a za ostale za sve članove, ako su obaveštenja uključena.";
}

// ──── Repeats ────

export const REPEAT_WEEKDAYS = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;

export type RepeatUnit = "day" | "week" | "month";

export interface RepeatArgs {
  unit: RepeatUnit;
  every?: number;
  weekdays?: (typeof REPEAT_WEEKDAYS)[number][];
  until?: string;
}

/** Every N units the app's form offers. */
export const REPEAT_EVERY: Record<RepeatUnit, readonly number[]> = {
  day: [1, 2, 3],
  week: [1, 2, 4],
  month: [1, 2, 3, 6],
};

/** Every N units the payment form offers. */
export const PAYMENT_REPEAT_EVERY = {
  week: [1, 2, 3, 4],
  month: [1, 2, 3, 6],
} as const;

/** Throws unless the app's form offers this `every`; the AI app asks with what it offers. */
export function assertEvery(
  every: number,
  unit: RepeatUnit,
  choices: readonly number[],
  prefix = "",
): number {
  if (!choices.includes(every)) {
    throw new ToolError(
      `${prefix}repeat.every: ${every} is not a choice for "${unit}". The app has every ${choices.join(", ")} ${unit}s. Ask the member which one they want.`,
    );
  }
  return every;
}

const PERIOD: Record<RepeatUnit, Exclude<TaskRecurrencePeriod, "one-time">> = {
  day: "daily",
  week: "weekly",
  month: "monthly",
};

export interface RepeatColumns {
  recurrence_period: Exclude<TaskRecurrencePeriod, "one-time"> | null;
  recurrence_interval: number;
  recurrence_weekdays: number[] | null;
  recurrence_until: string | null;
}

export const NO_REPEAT: RepeatColumns = {
  recurrence_period: null,
  recurrence_interval: 1,
  recurrence_weekdays: null,
  recurrence_until: null,
};

/** The repeat columns, as `taskDraftColumns` writes them for the same choices. */
export function taskRepeatColumns(
  repeat: RepeatArgs | undefined,
  dueDate: string | null,
  prefix = "",
): RepeatColumns {
  if (!repeat) return NO_REPEAT;
  if (!dueDate) {
    throw new ToolError(`${prefix}repeat needs due_date, the first date. Ask if it is not clear.`);
  }
  const every = assertEvery(repeat.every ?? 1, repeat.unit, REPEAT_EVERY[repeat.unit], prefix);
  const weekdays = [...new Set(repeat.weekdays ?? [])].map((day) => REPEAT_WEEKDAYS.indexOf(day));
  if (weekdays.length > 0 && repeat.unit !== "week") {
    throw new ToolError(`${prefix}repeat.weekdays goes only with unit "week".`);
  }
  const until = repeat.until ? assertDate(repeat.until, `${prefix}repeat.until`) : null;
  if (until && until < dueDate) {
    throw new ToolError(`${prefix}repeat.until (${until}) is before due_date (${dueDate}).`);
  }
  return {
    recurrence_period: PERIOD[repeat.unit],
    recurrence_interval: every,
    recurrence_weekdays: weekdays.length > 0 ? weekdays.sort((a, b) => a - b) : null,
    recurrence_until: until,
  };
}

/** A new repeating task, as the expander reads it. */
export function newSeries(dueDate: string, columns: RepeatColumns): TaskSeries {
  return {
    id: "new",
    due_date: dueDate,
    ...columns,
    completion_mode: "shared",
    is_completed: false,
  };
}

/** A weekly repeat starts within four weeks of its first date's week; the others start on it. */
const FIRST_REPEAT_HORIZON_DAYS = 40;

/**
 * The first date a new repeating task really falls on. It is not always
 * `due_date`: from Tuesday 22 December, "every Monday" starts on the 28th.
 */
export function firstRepeat(dueDate: string, columns: RepeatColumns, field: string): string {
  const horizon = addDays(dueDate, FIRST_REPEAT_HORIZON_DAYS);
  const first = expandTaskOccurrences(newSeries(dueDate, columns), dueDate, horizon, new Map())[0];
  if (!first) {
    throw new ToolError(
      `${field}: with this repeat.until there is no date left to repeat on. Check until and weekdays.`,
    );
  }
  return first.occurrenceDate;
}

/** "svake 2 nedelje", "svakih 6 meseci": every N weeks or months. */
export function srEvery(unit: "week" | "month", n: number): string {
  if (unit === "week") return n === 1 ? "svake nedelje" : `svake ${n} nedelje`;
  return n === 1 ? "svakog meseca" : n < 5 ? `svaka ${n} meseca` : `svakih ${n} meseci`;
}

/** "svake 2 nedelje, ponedeljkom i sredom, do 31. decembra 2026.": a repeat as `done` says it. */
export function srRepeat(columns: RepeatColumns, dueDate: string): string {
  const n = columns.recurrence_interval;
  let text: string;
  switch (columns.recurrence_period) {
    case null:
      return "";
    case "daily":
      text = n === 1 ? "svaki dan" : n === 2 ? "svaki drugi dan" : `svaka ${n} dana`;
      break;
    case "weekly": {
      const days = columns.recurrence_weekdays ?? [mondayFirstDowFor(dueDate)];
      const names = srList(days.map((day) => WEEKDAYS_PLURAL[day]));
      text = `${srEvery("week", n)}, ${names}`;
      break;
    }
    case "monthly":
      text = srEvery("month", n);
  }
  const until = columns.recurrence_until;
  return until ? `${text}, do ${srDay(until)}` : text;
}
