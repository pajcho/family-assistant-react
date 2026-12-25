// supabase/functions/_shared/mcp/names.ts
//
// How a tool argument names a member, activity, list or expense category: by
// the name `get_family` shows (diacritics optional) or by id (plan 019, 6.5).
// Match by id, then the exact name, then case-insensitive with diacritics
// folded on both sides (č and ć to c, š to s, ž to z, đ to dj), then with đ
// read as d. No match, or more than one: a `ToolError` that lists the choices,
// so the AI app can retry or ask the member. Also the pattern `search` looks
// titles up with.

import { transliterateToLatin } from "../receipt/transliterate.ts";
import { ToolError } from "./results.ts";

export interface Named {
  id: string;
  name: string;
}

/** Lowercase, Cyrillic read as Latin, diacritics folded (đ becomes dj), punctuation gone. */
export function fold(text: string): string {
  return transliterateToLatin(text)
    .toLowerCase()
    .replace(/đ/g, "dj")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Also matches "Durda" to "Đurđa": đ read as d. */
export function foldLoose(text: string): string {
  return fold(text).replace(/dj/g, "d");
}

/** Whether two names are the same to a member: case and diacritics ignored. */
export function sameName(a: string, b: string): boolean {
  // A name of emoji alone folds to nothing.
  return fold(a) && fold(b) ? foldLoose(a) === foldLoose(b) : a.trim() === b.trim();
}

/**
 * Finds the one item `value` names. `what` is the singular noun the error
 * uses ("member", "activity", "list", "category").
 */
export function resolveByName<T extends Named>(items: T[], value: string, what: string): T {
  const wanted = value.trim();
  const byId = items.find((item) => item.id === wanted);
  if (byId) return byId;

  // A name of emoji alone folds to nothing, and nothing is not a match.
  const same = (read: (text: string) => string) => (item: T) =>
    read(wanted) !== "" && read(item.name) === read(wanted);
  const stages = [(item: T) => item.name === wanted, same(fold), same(foldLoose)];
  for (const matches of stages) {
    const found = items.filter(matches);
    if (found.length === 1) return found[0];
    if (found.length > 1) {
      const listed = found.map((item) => `${item.name} (${item.id})`).join(", ");
      throw new ToolError(
        `More than one ${what} is called "${value}": ${listed}. Pass the id instead.`,
      );
    }
  }

  const plural = what.endsWith("y") ? `${what.slice(0, -1)}ies` : `${what}s`;
  const choices = items.length > 0 ? items.map((item) => item.name).join(", ") : "none";
  throw new ToolError(`No ${what} called "${value}". ${capitalize(plural)}: ${choices}.`);
}

/** "Ana, Vuk": names as a Serbian answer lists them. */
export function nameList(people: Named[]): string {
  return people.map((person) => person.name).join(", ");
}

/**
 * The members a call adds to an event or a bill, without those who are on it
 * already. Nobody chosen means the whole family, as in the app, so adding only
 * some of its members narrows it.
 */
export function membersToAdd(
  values: string[] | undefined,
  already: Named[],
  members: Named[],
): { added: Named[]; narrowed: boolean } {
  const added: Named[] = [];
  for (const value of values ?? []) {
    const person = resolveByName(members, value, "member");
    if ([...already, ...added].every((p) => p.id !== person.id)) added.push(person);
  }
  return {
    added,
    narrowed: already.length === 0 && added.length > 0 && added.length < members.length,
  };
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The `ilike` patterns for a search: `exact` is the one the app's own search
 * uses. Serbian changes the ending of a word, so `loose` leaves out the last
 * vowel of a longer one and lets other words stand in between: "Avala" also
 * finds "Izlet na Avalu".
 */
export function titlePatterns(query: string): { exact: string; loose: string } {
  const literal = (text: string) => text.replace(/[\\%_]/g, "\\$&");
  const words = query
    .trim()
    .split(/\s+/)
    .map((word) => (word.length > 3 ? word.replace(/[aeiou]$/i, "") : word));
  return { exact: `%${literal(query.trim())}%`, loose: `%${words.map(literal).join("%")}%` };
}

/** The exact hits, then the loose ones that are not among them. */
export function exactFirst<T extends { id: string }>(exact: T[], loose: T[]): T[] {
  const ids = new Set(exact.map((hit) => hit.id));
  return [...exact, ...loose.filter((hit) => !ids.has(hit.id))];
}
