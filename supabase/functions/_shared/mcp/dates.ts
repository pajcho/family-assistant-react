// supabase/functions/_shared/mcp/dates.ts
//
// Dates and times as the tools take and give them: `YYYY-MM-DD` and `HH:MM`,
// read in Europe/Belgrade (plan 019, 6.5). A bad value is an English
// `ToolError` the AI app fixes on its own.

import { addDays, mondayFirstDowFor, pad2 } from "../agenda.ts";
import { ToolError } from "./results.ts";

export const TIME_ZONE = "Europe/Belgrade";

const WEEKDAYS = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
] as const;

/** 0 = Monday .. 6 = Sunday, the app's numbering. */
export function weekdayName(dayOfWeek: number): string {
  return WEEKDAYS[dayOfWeek] ?? String(dayOfWeek);
}

export function weekdayOf(date: string): string {
  return weekdayName(mondayFirstDowFor(date));
}

export interface Today {
  date: string;
  weekday: string;
  time: string;
  time_zone: string;
}

/** Today's date, weekday and time in Europe/Belgrade at `now`. */
export function belgradeToday(now: Date): Today {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((part) => [part.type, part.value]),
  );
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return {
    date,
    weekday: weekdayOf(date),
    time: `${parts.hour}:${parts.minute}`,
    time_zone: TIME_ZONE,
  };
}

/**
 * The last year a tool takes. Days and repeats are walked by comparing dates as
 * text, and past the year 9999 such a walk never ends.
 */
const LAST_YEAR = "2099";

function assertYear(value: string, field: string): void {
  if (value.slice(0, 4) > LAST_YEAR) {
    throw new ToolError(`${field}: "${value}" is too far ahead. The last year is ${LAST_YEAR}.`);
  }
}

/**
 * Throws unless `value` is a real `YYYY-MM-DD` date, up to `LAST_YEAR`. `field`
 * names the argument.
 */
export function assertDate(value: string, field: string): string {
  const d = new Date(`${value}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    Number.isNaN(d.getTime()) ||
    d.toISOString().slice(0, 10) !== value
  ) {
    throw new ToolError(`${field}: "${value}" is not a date. Use YYYY-MM-DD.`);
  }
  assertYear(value, field);
  return value;
}

/**
 * Throws unless `value` is a 24h time, `HH:MM` or `H:MM`. Returns it as
 * `HH:MM`. `field` names the argument.
 */
export function assertTime(value: string, field: string): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  const hour = match ? Number(match[1]) : NaN;
  const minute = match ? Number(match[2]) : NaN;
  if (!(hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59)) {
    throw new ToolError(`${field}: "${value}" is not a time. Use HH:MM, 24h.`);
  }
  return timeOf(hour * 60 + minute);
}

/** Minutes since midnight of `HH:MM` or a Postgres TIME (`HH:MM:SS`). */
export function minutesOf(time: string): number {
  const [hour, minute] = time.split(":").map(Number);
  return hour * 60 + minute;
}

/** `HH:MM` for minutes since midnight, 0 to 1439. */
export function timeOf(minutes: number): string {
  return `${pad2(Math.floor(minutes / 60))}:${pad2(minutes % 60)}`;
}

/** Throws unless `value` is a `YYYY-MM` month, up to `LAST_YEAR`. */
export function assertMonth(value: string, field: string): string {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) {
    throw new ToolError(`${field}: "${value}" is not a month. Use YYYY-MM.`);
  }
  assertYear(value, field);
  return value;
}

/**
 * Checks a `from`-`to` range: both real dates, `to` not before `from`, and at
 * most `maxDays` days counting both ends.
 */
export function assertRange(from: string, to: string, maxDays: number): void {
  assertDate(from, "from");
  assertDate(to, "to");
  if (to < from) throw new ToolError(`to (${to}) is before from (${from}).`);
  if (daysBetween(from, to) + 1 > maxDays) {
    throw new ToolError(`At most ${maxDays} days per call; ${from} to ${to} is longer.`);
  }
}

/** Whole days from `from` to `to`. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Every date from `from` to `to`, both included. */
export function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) out.push(day);
  return out;
}

/** `HH:MM` from a Postgres TIME (`HH:MM:SS`), or null. */
export function hhmm(time: string | null | undefined): string | null {
  return time ? time.slice(0, 5) : null;
}
