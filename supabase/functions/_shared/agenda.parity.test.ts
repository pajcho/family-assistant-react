import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  type ActivityRow,
  addDays,
  buildActivityIndex,
  ruleTerminsOn,
  type ScheduleRuleRow,
  type ShiftAnchorRow,
} from "./agenda.ts";
import { resolveBlocksInRange } from "@/utils/activity";
import type {
  Activity,
  ActivityParticipant,
  ActivitySchedule,
  SchoolShiftAnchor,
} from "@/types/database";

/**
 * Which weekly rules put a termin on which day exists twice: in
 * src/utils/activity.ts for the app, and in _shared/agenda.ts for the digest,
 * the termin reminders and the AI app's `get_agenda`. A member who asks their
 * AI app about Monday's practice and then opens the calendar must see the same
 * termins, so this compares OUTPUT over a generated corpus, the way
 * money.parity.test.ts does for payments. Overrides are left out: this is the
 * rule matching alone.
 *
 * The app reads an activity's `created_at` in the device's time zone, and the
 * families' devices are in Belgrade, so the process is pinned there. In CI's
 * UTC an activity created just after midnight on a Monday would look the same
 * to both halves, and the test would pass for the wrong reason.
 */
const TZ = "Europe/Belgrade";
const FAMILY = "family";

beforeAll(() => {
  vi.stubEnv("TZ", TZ);
});

afterAll(() => {
  vi.unstubAllEnvs();
});

/** Deterministic LCG - a seeded corpus fails reproducibly, unlike Math.random. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function pick<T>(rand: () => number, items: readonly T[]): T {
  return items[Math.floor(rand() * items.length)];
}

/** `offsetDays` from Monday 2026-01-05. */
function isoDay(offsetDays: number): string {
  return addDays("2026-01-05", offsetDays);
}

/**
 * A `created_at` as PostgREST returns it. Half of them fall in the hours
 * around midnight between a Sunday and a Monday, where the UTC date and the
 * Belgrade date sit in different weeks, over two years so both winter (UTC+1)
 * and summer (UTC+2) time show up.
 */
function makeCreatedAt(rand: () => number): string {
  const sunday = isoDay(-1 + 7 * (Math.floor(rand() * 104) - 52));
  const minutes =
    rand() < 0.5 ? 20 * 60 + Math.floor(rand() * 6 * 60) : Math.floor(rand() * 7 * 24 * 60);
  const at = new Date(Date.parse(`${sunday}T00:00:00Z`) + minutes * 60_000);
  const micros = String(Math.floor(rand() * 1_000_000)).padStart(6, "0");
  return `${at.toISOString().slice(0, 19)}.${micros}+00:00`;
}

function makeActivity(rand: () => number, index: number): Activity & ActivityRow {
  return {
    id: `activity-${index}`,
    family_id: FAMILY,
    name: `Activity ${index}`,
    description: null,
    // Mostly empty: with a season set, `created_at` plays no part.
    active_from: rand() < 0.7 ? null : isoDay(Math.floor(rand() * 300) - 100),
    active_to: rand() < 0.8 ? null : isoDay(Math.floor(rand() * 200) + 100),
    // Callers drop paused activities before the server sees them.
    is_paused: false,
    remind_minutes_before: null,
    notes: null,
    created_at: makeCreatedAt(rand),
    updated_at: "2026-01-01T00:00:00+00:00",
  } as Activity & ActivityRow;
}

function makeRule(
  rand: () => number,
  activityId: string,
  index: number,
): ActivitySchedule & ScheduleRuleRow {
  return {
    id: `${activityId}-rule-${index}`,
    activity_id: activityId,
    family_id: FAMILY,
    day_of_week: Math.floor(rand() * 7),
    start_time: "17:00:00",
    end_time: "18:30:00",
    week_pattern: rand() < 0.7 ? "every" : pick(rand, ["A", "B"] as const),
    // Every N weeks is where the anchor matters, so most rules use it.
    recurrence_interval_weeks: rand() < 0.25 ? 1 : 2 + Math.floor(rand() * 3),
    created_at: "2026-01-01T00:00:00+00:00",
    updated_at: "2026-01-01T00:00:00+00:00",
  };
}

const PEOPLE = ["person-a", "person-b", "person-c", "person-d"] as const;

/** Shift anchors for A/B weeks; person-d has none, so A/B rules skip them. */
const ANCHORS = [
  {
    person_id: "person-a",
    anchor_week_start: isoDay(0),
    anchor_shift: "morning",
    flip_interval_weeks: 1,
    is_alternating: true,
  },
  {
    person_id: "person-b",
    anchor_week_start: isoDay(-21),
    anchor_shift: "afternoon",
    flip_interval_weeks: 2,
    is_alternating: true,
  },
  {
    person_id: "person-c",
    anchor_week_start: isoDay(14),
    anchor_shift: "afternoon",
    flip_interval_weeks: 1,
    is_alternating: false,
  },
].map(
  (a) => ({ ...a, family_id: FAMILY, fixed_time_band: null }) as SchoolShiftAnchor & ShiftAnchorRow,
);

function corpus(seed: number, size: number) {
  const rand = lcg(seed);
  const activities = Array.from({ length: size }, (_, i) => makeActivity(rand, i));
  const schedule = activities.flatMap((a) =>
    Array.from({ length: 1 + Math.floor(rand() * 3) }, (_, i) => makeRule(rand, a.id, i)),
  );
  const participants: ActivityParticipant[] = activities.flatMap((a) => {
    const first = Math.floor(rand() * PEOPLE.length);
    const people = rand() < 0.4 ? [first, (first + 1) % PEOPLE.length] : [first];
    return people.map((p) => ({
      activity_id: a.id,
      person_id: PEOPLE[p],
      family_id: FAMILY,
      created_at: "2026-01-01T00:00:00+00:00",
    }));
  });
  return { activities, schedule, participants };
}

/** Every (day, rule, person) termin the app's resolver puts in `[from, to]`. */
function clientTermins(input: ReturnType<typeof corpus>, from: string, to: string): string[] {
  return resolveBlocksInRange({
    from,
    to,
    ...input,
    shiftAnchorsByPersonId: new Map(ANCHORS.map((a) => [a.person_id, a])),
  })
    .map((b) => `${b.date} ${b.scheduleId} ${b.personId}`)
    .sort();
}

/** The same, day by day, from the shared agenda module. */
function serverTermins(input: ReturnType<typeof corpus>, from: string, to: string): string[] {
  const aidx = buildActivityIndex({ ...input, overrides: [], anchors: ANCHORS });
  const out: string[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) {
    for (const t of ruleTerminsOn(aidx, FAMILY, day, TZ)) {
      out.push(`${day} ${t.rule.id} ${t.personId}`);
    }
  }
  return out.sort();
}

describe("weekly rule parity (_shared/agenda.ts vs src/utils/activity.ts)", () => {
  it("runs in Belgrade time", () => {
    // Sunday 23:30 UTC is Monday 00:30 in Belgrade. Without the pin the
    // comparisons below prove nothing about the families' devices.
    expect(new Date("2026-03-01T23:30:00+00:00").getDay()).toBe(1);
  });

  it("counts every N weeks from the Belgrade week an activity was created in", () => {
    // Created Monday 00:30 in Belgrade, in winter and in summer time.
    for (const createdAt of ["2026-03-01T23:30:00+00:00", "2026-06-28T22:30:00+00:00"]) {
      const monday = addDays(createdAt.slice(0, 10), 1);
      const input = {
        activities: [
          {
            ...makeActivity(lcg(1), 0),
            active_from: null,
            active_to: null,
            created_at: createdAt,
          },
        ],
        schedule: [
          {
            ...makeRule(lcg(1), "activity-0", 0),
            day_of_week: 0,
            week_pattern: "every" as const,
            recurrence_interval_weeks: 2,
          },
        ],
        participants: [
          {
            activity_id: "activity-0",
            person_id: "person-a",
            family_id: FAMILY,
            created_at: createdAt,
          },
        ],
      };
      const to = addDays(monday, 27);
      const expected = [0, 14].map((d) => `${addDays(monday, d)} activity-0-rule-0 person-a`);
      expect(clientTermins(input, monday, to)).toEqual(expected);
      expect(serverTermins(input, monday, to)).toEqual(expected);
    }
  });

  it("puts every generated rule on the same days over a whole year", () => {
    let compared = 0;
    for (let seed = 1; seed <= 8; seed++) {
      const input = corpus(seed, 40);
      // From a Thursday to a Thursday, so the first and last weeks are partial.
      const from = "2026-01-01";
      const to = "2026-12-31";
      const client = clientTermins(input, from, to);
      expect(serverTermins(input, from, to)).toEqual(client);
      compared += client.length;
    }
    // A corpus that never produced a termin would pass vacuously.
    expect(compared).toBeGreaterThan(5000);
  });
});
