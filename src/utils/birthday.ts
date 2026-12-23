import {
  parseISO,
  startOfDay,
  differenceInDays,
  getMonth,
  getDate,
  isBefore,
  lastDayOfMonth,
  format,
} from "date-fns";
import type { Birthday } from "@/types/database";
import { startOfToday } from "./date";

/**
 * Age turned on the birthday that falls on `occurrenceISO` (YYYY-MM-DD). A year
 * difference, never "age today + 1": that is one too high on the day itself, and
 * wrong on a row that shows another year. Null on the day of birth.
 */
export function ageOnOccurrence(birthDate: string, occurrenceISO: string): number | null {
  const born = Number(birthDate.slice(0, 4));
  const year = Number(occurrenceISO.slice(0, 4));
  if (!Number.isFinite(born) || !Number.isFinite(year)) return null;
  const age = year - born;
  return age > 0 && age < 130 ? age : null;
}

/**
 * "8. rođendan" for the birthday on `occurrenceISO`, plain "rođendan" on the day
 * of birth. An ordinal, to sidestep Serbian plural agreement on "godina".
 */
export function birthdayLabel(birthDate: string, occurrenceISO: string): string {
  const age = ageOnOccurrence(birthDate, occurrenceISO);
  return age ? `${age}. rođendan` : "rođendan";
}

/** Next birthday date (this year or next). */
export function nextBirthdayDate(birthDate: string): Date {
  const today = startOfToday();
  const birth = parseISO(birthDate);
  const month = getMonth(birth);
  const day = getDate(birth);
  let next = startOfDay(new Date(today.getFullYear(), month, day));
  if (isBefore(next, today)) {
    next = startOfDay(new Date(today.getFullYear() + 1, month, day));
  }
  return next;
}

/** Age turned on the next birthday, which is today's when it is today. */
export function nextAge(birthDate: string): number | null {
  return ageOnOccurrence(birthDate, format(nextBirthdayDate(birthDate), "yyyy-MM-dd"));
}

/** Days until next birthday. */
export function daysUntilBirthday(birthDate: string): number {
  const today = startOfToday();
  const next = nextBirthdayDate(birthDate);
  return differenceInDays(next, today);
}

/**
 * Project a birthday's (month, day) into every year spanned by `[from, to]`
 * (inclusive, YYYY-MM-DD), returning the dates that land inside the range.
 * Feb-29 is clamped to Feb-28 in non-leap years so the birthday still surfaces.
 * Pure - the unified `useAgenda` layer enumerates birthdays across a range with
 * this.
 */
export function expandBirthdayOccurrences(
  birthday: Pick<Birthday, "birth_date">,
  from: string,
  to: string,
): { date: string }[] {
  const birth = parseISO(birthday.birth_date);
  const month = getMonth(birth); // 0..11
  const day = getDate(birth); // 1..31
  const fromYear = Number(from.slice(0, 4));
  const toYear = Number(to.slice(0, 4));

  const out: { date: string }[] = [];
  for (let year = fromYear; year <= toYear; year++) {
    // Clamp to the last day of the target month (Feb-29 → Feb-28 off leap years).
    const lastDay = getDate(lastDayOfMonth(new Date(year, month, 1)));
    const safeDay = Math.min(day, lastDay);
    const date = format(new Date(year, month, safeDay), "yyyy-MM-dd");
    if (date >= from && date <= to) out.push({ date });
  }
  return out;
}
