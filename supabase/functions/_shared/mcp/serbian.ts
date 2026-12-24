// supabase/functions/_shared/mcp/serbian.ts
//
// How the write tools say dates, times, amounts and lists in `done`, the
// Serbian sentence the AI app relays to the member (plan 019, 7.3).
//
// Pure: no Supabase client and no Deno globals, so vitest runs it as is.

import { eventLastDay, mondayFirstDowFor } from "../agenda.ts";
import { hhmm } from "./dates.ts";

/** Monday first, as `done` names a day. */
const WEEKDAYS = ["ponedeljak", "utorak", "sreda", "četvrtak", "petak", "subota", "nedelja"];

/** "u sredu": the day something happens on, in the accusative. */
const WEEKDAYS_ON = ["ponedeljak", "utorak", "sredu", "četvrtak", "petak", "subotu", "nedelju"];

/** "od petka do nedelje": the edges of a span, in the genitive. */
const WEEKDAYS_SPAN = ["ponedeljka", "utorka", "srede", "četvrtka", "petka", "subote", "nedelje"];

/** "On Mondays": how a weekly schedule is said. */
export const WEEKDAYS_PLURAL = [
  "ponedeljkom",
  "utorkom",
  "sredom",
  "četvrtkom",
  "petkom",
  "subotom",
  "nedeljom",
];

/** Month names in the genitive, as a date is said: "22. decembra". */
const MONTHS = [
  "januara",
  "februara",
  "marta",
  "aprila",
  "maja",
  "juna",
  "jula",
  "avgusta",
  "septembra",
  "oktobra",
  "novembra",
  "decembra",
];

/** A month on its own: "decembar 2026.". */
const MONTH_NAMES = [
  "januar",
  "februar",
  "mart",
  "april",
  "maj",
  "jun",
  "jul",
  "avgust",
  "septembar",
  "oktobar",
  "novembar",
  "decembar",
];

/**
 * Said when a write pushes to every other member: a new event, a new bill, a new
 * family list, or a family task with a due date and no assignee.
 */
export const PUSHED = " Ostali članovi dobijaju obaveštenje.";

function dateText(weekdays: string[], date: string, today?: string): string {
  const [year, month, day] = date.split("-").map(Number);
  const otherYear = today !== undefined && today.slice(0, 4) !== date.slice(0, 4);
  return `${weekdays[mondayFirstDowFor(date)]} ${day}. ${MONTHS[month - 1]}${otherYear ? ` ${year}.` : ""}`;
}

/**
 * "utorak 22. decembra". With `today`, the year is added when it is not
 * today's year: "utorak 5. januara 2027.".
 */
export function srDate(date: string, today?: string): string {
  return dateText(WEEKDAYS, date, today);
}

/** "u sredu 23. decembra": the day something happens on. */
export function srOnDate(date: string, today?: string): string {
  return `u ${dateText(WEEKDAYS_ON, date, today)}`;
}

/** "1. septembra 2026.": a season's or a repeat's bound, always with its year. */
export function srDay(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  return `${day}. ${MONTHS[month - 1]} ${year}.`;
}

/** "decembar 2026." for "2026-12": the month a budget is for, always with its year. */
export function srMonth(month: string): string {
  const [year, number] = month.split("-").map(Number);
  return `${MONTH_NAMES[number - 1]} ${year}.`;
}

/** "14:00-17:00", "od 14:00", "do 17:00", or "ceo dan" with no times. */
export function timeRange(
  start: string | null | undefined,
  end: string | null | undefined,
): string {
  const s = hhmm(start);
  const e = hhmm(end);
  if (s && e) return `${s}-${e}`;
  if (s) return `od ${s}`;
  if (e) return `do ${e}`;
  return "ceo dan";
}

/** The columns that say when an event is. */
export interface EventTimes {
  date: string;
  end_date: string | null;
  start_time: string | null;
  end_time: string | null;
}

/**
 * "nedelja 20. decembra, 14:00-17:00", or for an event over several days
 * "od petka 25. decembra u 18:00 do nedelje 27. decembra", with its times on
 * the edges of the span, as the app shows it.
 */
export function eventWhen(event: EventTimes, today: string): string {
  const last = eventLastDay(event);
  if (last === event.date) {
    return `${srDate(event.date, today)}, ${timeRange(event.start_time, event.end_time)}`;
  }
  const s = hhmm(event.start_time);
  const e = hhmm(event.end_time);
  const edge = (date: string, time: string | null) =>
    `${dateText(WEEKDAYS_SPAN, date, today)}${time ? ` u ${time}` : ""}`;
  return `od ${edge(event.date, s)} do ${edge(last, e)}`;
}

/** " Razlog: <reason>.", the member's own closing punctuation dropped, or nothing. */
export function because(reason: string | null | undefined): string {
  const text = reason?.trim().replace(/[.!?]+$/, "");
  return text ? ` Razlog: ${text}.` : "";
}

/** A year with another mark right after its period: "5. januara 2027., od 10:00". */
const YEAR_BEFORE_MARK = new RegExp(
  `((?:${[...MONTHS, ...MONTH_NAMES].join("|")}) \\d{4})\\.(?=[,;:)])`,
  "g",
);

/**
 * Ends a sentence. A date with its year brings its own period: it ends the
 * sentence ("5. januara 2027.") and goes before another mark ("2027, od 10:00").
 */
export function sentence(text: string): string {
  const tidy = text.replace(YEAR_BEFORE_MARK, "$1");
  return tidy.endsWith(".") ? tidy : `${tidy}.`;
}

/** An amount as `done` says it: "3200", "5858,76". No grouping, as in the plan's examples. */
export function srAmount(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(".", ",");
}

/** "1 stavka", "3 stavke", "14 stavki": the rule of `serbianPlural` in src/utils/plural.ts. */
export function srCount(count: number, [one, few, many]: [string, string, string]): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} ${one}`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} ${few}`;
  return `${count} ${many}`;
}

/** Past this many characters a quoted text is cut: `done` is one sentence. */
const QUOTE_LENGTH = 200;

/** A description or a note quoted inside a sentence: on one line, and cut when it is long. */
export function quoted(text: string | null): string | null {
  if (!text) return null;
  const letters = Array.from(text.replace(/\s+/g, " "));
  if (letters.length <= QUOTE_LENGTH) return `„${letters.join("")}"`;
  return `„${letters.slice(0, QUOTE_LENGTH).join("").trimEnd()}..."`;
}

/**
 * "kategorija je bila Hrana, sada je Kuća", with either half left out when
 * empty. Two long texts cut to the same start only say that it changed.
 */
export function wasNow(
  what: string,
  was: string | null,
  now: string | null,
  gender: "bio" | "bila",
): string {
  if (was && was === now) return `${what} je ${gender === "bio" ? "izmenjen" : "izmenjena"}`;
  if (was && now) return `${what} je ${gender} ${was}, sada je ${now}`;
  if (now) return `${what} je sada ${now}`;
  return `${what} je ${gender === "bio" ? "sklonjen" : "sklonjena"} (${gender} je ${was})`;
}

/** "Ana", "Ana i Vuk", "Ana, Vuk i Milan". */
export function srList(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} i ${items[items.length - 1]}`;
}

/** "Engleski" becomes "engleski" inside a sentence; a start like "FK Partizan" stays. */
export function lowerFirst(name: string): string {
  return /^\p{Lu}\p{Ll}/u.test(name) ? name.charAt(0).toLowerCase() + name.slice(1) : name;
}
