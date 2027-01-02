import { describe, expect, it } from "vitest";

import {
  type ActivityOverrideRow,
  type ActivityRow,
  type BirthdayRow,
  type DispatchInput,
  type EventRow,
  eventLocalFireTime,
  type ExternalEventRow,
  type ExternalLocalRow,
  type ParticipantRow,
  type PaymentChangeRow,
  type PaymentRow,
  type PlannedClaim,
  planDispatch,
  type PrefsRow,
  type ProfileRow,
  type PushSubRow,
  type ScheduleRuleRow,
  type ShiftAnchorRow,
  type TaskRow,
} from "./plan.ts";
import type { TaskOccurrenceRecord } from "../_shared/expandTask.ts";

// Europe/Belgrade is CEST (+02:00) from late March to late October, so every
// instant below is written as UTC and read as local +2. Zagreb shares the
// offset; Europe/London is +01:00 in the same period, which is what the
// multi-timezone cases lean on.
const BG = "Europe/Belgrade";
const LDN = "Europe/London";

const FAMILY = "fam-1";
const OTHER_FAMILY = "fam-2";
const PARENT = "user-parent";
const OTHER_PARENT = "user-other-parent";
const KID = "person-kid";

function at(iso: string): Date {
  return new Date(iso);
}

function prefs(over: Partial<PrefsRow> & { user_id: string }): PrefsRow {
  return {
    morning_enabled: false,
    morning_time: "08:00:00",
    evening_enabled: false,
    evening_time: "20:00:00",
    timezone: BG,
    ...over,
  };
}

function profile(id: string, family_id = FAMILY, first_name: string | null = null): ProfileRow {
  return { id, family_id, first_name, last_name: null };
}

function sub(user_id: string, id = `sub-${user_id}`): PushSubRow {
  return { id, user_id, endpoint: `https://push.test/${id}`, p256dh: "p", auth: "a" };
}

function event(over: Partial<EventRow> & { id: string }): EventRow {
  return {
    family_id: FAMILY,
    name: "Sastanak",
    date: "2026-07-29",
    end_date: null,
    start_time: "18:00:00",
    remind_minutes_before: null,
    canceled_at: null,
    ...over,
  };
}

/** Mirrored Google event - `family` visibility unless a case says otherwise. */
function ext(over: Partial<ExternalEventRow> & { id: string }): ExternalEventRow {
  return {
    family_id: FAMILY,
    title: "Zubar",
    local_date: "2026-07-29",
    start_time: "09:00:00",
    ical_uid: "uid-1",
    visibility: "family",
    owner_user_id: null,
    ...over,
  };
}

/** A dated task. Family scope, no recurrence and no reminder unless stated. */
function taskRow(over: Partial<TaskRow> & { id: string }): TaskRow {
  return {
    family_id: FAMILY,
    name: "Izneti smeće",
    scope: "family",
    owner_id: PARENT,
    due_date: "2026-07-29",
    due_time: null,
    recurrence_period: null,
    recurrence_interval: 1,
    recurrence_weekdays: null,
    recurrence_until: null,
    completion_mode: "shared",
    is_completed: false,
    remind_minutes_before: null,
    remind_days_before: null,
    ...over,
  };
}

function taskOcc(over: Partial<TaskOccurrenceRecord> & { task_id: string }): TaskOccurrenceRecord {
  return {
    occurrence_date: "2026-07-29",
    person_id: null,
    status: "done",
    moved_to_date: null,
    ...over,
  };
}

function input(over: Partial<DispatchInput> & { now: Date }): DispatchInput {
  return {
    force: null,
    prefs: [],
    profiles: [],
    subs: [],
    events: [],
    payments: [],
    paymentChanges: [],
    birthdays: [],
    externalLocals: [],
    externalEvents: [],
    activities: [],
    schedule: [],
    participants: [],
    overrides: [],
    anchors: [],
    tasks: [],
    taskOccurrences: [],
    ...over,
  };
}

/** Compact view of a claim, which is what the assertions care about. */
function shape(c: PlannedClaim) {
  return {
    userId: c.userId,
    kind: c.kind,
    refId: c.refId,
    title: c.push?.title ?? null,
    body: c.push?.body ?? null,
    status: c.emptyStatus,
  };
}

describe("eventLocalFireTime", () => {
  it("subtracts the offset from the start time", () => {
    expect(eventLocalFireTime("2026-07-29", "18:00:00", 30)).toEqual({
      date: "2026-07-29",
      time: "17:30",
    });
  });

  it("rolls back to the previous day when the offset crosses midnight", () => {
    expect(eventLocalFireTime("2026-07-29", "00:15:00", 30)).toEqual({
      date: "2026-07-28",
      time: "23:45",
    });
  });

  it("treats a zero offset as the start time itself", () => {
    expect(eventLocalFireTime("2026-03-01", "07:05:00", 0)).toEqual({
      date: "2026-03-01",
      time: "07:05",
    });
  });
});

// ---------------------------------------------------------------------------
// Digests
// ---------------------------------------------------------------------------

describe("digests", () => {
  const base = {
    profiles: [profile(PARENT)],
    subs: [sub(PARENT)],
    events: [event({ id: "ev-1" })],
  };

  it("fires at the configured local minute and counts today's items", () => {
    const claims = planDispatch(
      input({
        // 06:00 UTC = 08:00 in Belgrade
        now: at("2026-07-29T06:00:30Z"),
        prefs: [prefs({ user_id: PARENT, morning_enabled: true, morning_time: "08:00:00" })],
        ...base,
      }),
    );
    expect(claims.map(shape)).toEqual([
      {
        userId: PARENT,
        kind: "morning_digest",
        refId: "2026-07-29",
        title: "Dobro jutro",
        body: "Danas: 1 događaj.",
        status: null,
      },
    ]);
  });

  it("stays quiet a minute before and a minute after", () => {
    for (const iso of ["2026-07-29T05:59:00Z", "2026-07-29T06:01:00Z"]) {
      const claims = planDispatch(
        input({
          now: at(iso),
          prefs: [prefs({ user_id: PARENT, morning_enabled: true, morning_time: "08:00:00" })],
          ...base,
        }),
      );
      expect(claims).toHaveLength(0);
    }
  });

  it("uses the user's own timezone, not the server's", () => {
    // 07:00 UTC is 08:00 in London but 09:00 in Belgrade.
    const claims = planDispatch(
      input({
        now: at("2026-07-29T07:00:00Z"),
        prefs: [
          prefs({ user_id: PARENT, morning_enabled: true, timezone: LDN }),
          prefs({ user_id: OTHER_PARENT, morning_enabled: true, timezone: BG }),
        ],
        profiles: [profile(PARENT), profile(OTHER_PARENT)],
        subs: [sub(PARENT), sub(OTHER_PARENT)],
        events: base.events,
      }),
    );
    expect(claims.map((c) => c.userId)).toEqual([PARENT]);
  });

  it("targets tomorrow for the evening digest", () => {
    const claims = planDispatch(
      input({
        // 18:00 UTC = 20:00 in Belgrade
        now: at("2026-07-28T18:00:00Z"),
        prefs: [prefs({ user_id: PARENT, evening_enabled: true, evening_time: "20:00:00" })],
        ...base,
      }),
    );
    expect(claims.map(shape)).toEqual([
      {
        userId: PARENT,
        kind: "evening_digest",
        refId: "2026-07-29",
        title: "Pregled za sutra",
        body: "Sutra: 1 događaj.",
        status: null,
      },
    ]);
  });

  it("counts events, payments and birthdays together with Serbian plurals", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:00:00Z"),
        prefs: [prefs({ user_id: PARENT, morning_enabled: true })],
        profiles: [profile(PARENT)],
        subs: [sub(PARENT)],
        events: [base.events[0], event({ id: "ev-2", name: "Drugi" })],
        payments: [
          {
            id: "pay-1",
            family_id: FAMILY,
            name: "Struja",
            amount: 3500,
            due_date: "2026-07-29",
            remind_days_before: null,
          } satisfies PaymentRow,
        ],
        birthdays: [
          {
            id: "bd-1",
            family_id: FAMILY,
            name: "Baka",
            birth_date: "1955-07-29",
          } satisfies BirthdayRow,
        ],
      }),
    );
    expect(claims[0].push?.body).toBe("Danas: 2 događaja, 1 plaćanje, 1 rođendan.");
  });

  // The agenda lists six kinds of thing per day; a digest that counted only
  // three stayed silent on days the user could see were busy.
  it("counts a weekly activity even when it carries no reminder of its own", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:00:00Z"),
        prefs: [prefs({ user_id: PARENT, morning_enabled: true })],
        profiles: [profile(PARENT), profile(KID, FAMILY, "Lucija")],
        subs: [sub(PARENT)],
        // 2026-07-29 is a Wednesday -> Monday-first day_of_week 2.
        activities: [
          {
            id: "act-1",
            family_id: FAMILY,
            name: "Bilijar",
            active_from: null,
            active_to: null,
            is_paused: false,
            remind_minutes_before: null,
            created_at: "2026-01-01T00:00:00Z",
          } satisfies ActivityRow,
        ],
        schedule: [
          {
            id: "rule-1",
            activity_id: "act-1",
            day_of_week: 2,
            start_time: "20:00:00",
            end_time: "21:00:00",
            week_pattern: "every",
            recurrence_interval_weeks: 1,
          } satisfies ScheduleRuleRow,
        ],
        participants: [{ activity_id: "act-1", person_id: KID }],
      }),
    );
    expect(claims.map(shape)).toEqual([
      {
        userId: PARENT,
        kind: "morning_digest",
        refId: "2026-07-29",
        title: "Dobro jutro",
        body: "Danas: 1 aktivnost.",
        status: null,
      },
    ]);
  });

  // Tasks are the sixth source. A task that shows on Danas but not in the
  // morning digest is the same silent-morning bug activities had.
  it("counts a dated task even when it carries no reminder of its own", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:00:00Z"),
        prefs: [prefs({ user_id: PARENT, morning_enabled: true })],
        profiles: [profile(PARENT)],
        subs: [sub(PARENT)],
        tasks: [taskRow({ id: "t-1" })],
      }),
    );
    expect(claims[0].push?.body).toBe("Danas: 1 zadatak.");
  });

  it("counts a recurring task's occurrence, whose due_date is only the anchor", () => {
    // Weekly from Wednesday 2026-07-01: the digest's day is 2026-07-29, four
    // steps on, so a `due_date = target` lookup would have missed it entirely.
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:00:00Z"),
        prefs: [prefs({ user_id: PARENT, morning_enabled: true })],
        profiles: [profile(PARENT)],
        subs: [sub(PARENT)],
        tasks: [taskRow({ id: "t-1", due_date: "2026-07-01", recurrence_period: "weekly" })],
      }),
    );
    expect(claims[0].push?.body).toBe("Danas: 1 zadatak.");
  });

  it("counts tomorrow's tasks in the evening digest too", () => {
    const claims = planDispatch(
      input({
        // 18:00 UTC = 20:00 Belgrade, the default evening time.
        now: at("2026-07-29T18:00:00Z"),
        prefs: [prefs({ user_id: PARENT, evening_enabled: true })],
        profiles: [profile(PARENT)],
        subs: [sub(PARENT)],
        tasks: [
          taskRow({ id: "t-1", due_date: "2026-07-30" }),
          // Today's task is not tomorrow's business.
          taskRow({ id: "t-2", due_date: "2026-07-29" }),
        ],
      }),
    );
    expect(claims.map(shape)).toEqual([
      {
        userId: PARENT,
        kind: "evening_digest",
        refId: "2026-07-30",
        title: "Pregled za sutra",
        body: "Sutra: 1 zadatak.",
        status: null,
      },
    ]);
  });

  it("stops counting an occurrence somebody ticked off or skipped", () => {
    const shared = {
      now: at("2026-07-29T06:00:00Z"),
      prefs: [prefs({ user_id: PARENT, morning_enabled: true })],
      profiles: [profile(PARENT)],
      subs: [sub(PARENT)],
      tasks: [taskRow({ id: "t-1", due_date: "2026-07-01", recurrence_period: "weekly" })],
    };
    for (const status of ["done", "skipped"] as const) {
      const claims = planDispatch(
        input({ ...shared, taskOccurrences: [taskOcc({ task_id: "t-1", status })] }),
      );
      expect(claims.map((c) => c.emptyStatus)).toEqual(["nothing_to_send"]);
    }
    // A completed ONE-OFF never reaches the digest either - index.ts filters
    // `is_completed` in the query, and the expander reads the column too.
    const oneOff = planDispatch(
      input({ ...shared, tasks: [taskRow({ id: "t-2", is_completed: true })] }),
    );
    expect(oneOff.map((c) => c.emptyStatus)).toEqual(["nothing_to_send"]);
  });

  it("counts a task at its moved date, not at the series date", () => {
    const moved = [
      taskOcc({
        task_id: "t-1",
        occurrence_date: "2026-07-29",
        status: "moved",
        moved_to_date: "2026-07-30",
      }),
    ];
    const shared = {
      prefs: [prefs({ user_id: PARENT, morning_enabled: true, evening_enabled: true })],
      profiles: [profile(PARENT)],
      subs: [sub(PARENT)],
      tasks: [taskRow({ id: "t-1", due_date: "2026-07-01", recurrence_period: "weekly" })],
      taskOccurrences: moved,
    };
    // Morning digest on the 29th: gone. Evening digest on the 29th, which
    // reports the 30th: there.
    const morning = planDispatch(input({ ...shared, now: at("2026-07-29T06:00:00Z") }));
    expect(morning.map((c) => c.emptyStatus)).toEqual(["nothing_to_send"]);
    const evening = planDispatch(input({ ...shared, now: at("2026-07-29T18:00:00Z") }));
    expect(evening.map((c) => c.push?.body)).toEqual(["Sutra: 1 zadatak."]);
  });

  it("keeps a personal task out of everybody else's digest", () => {
    // Service-role reads bypass RLS, so `scope = 'personal'` has to be
    // re-applied here or the title lands on the whole family's lock screens.
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:00:00Z"),
        prefs: [
          prefs({ user_id: PARENT, morning_enabled: true }),
          prefs({ user_id: OTHER_PARENT, morning_enabled: true }),
        ],
        profiles: [profile(PARENT), profile(OTHER_PARENT)],
        subs: [sub(PARENT), sub(OTHER_PARENT)],
        tasks: [taskRow({ id: "t-1", scope: "personal", owner_id: PARENT })],
      }),
    );
    expect(claims.map((c) => c.push?.body ?? c.emptyStatus)).toEqual([
      "Danas: 1 zadatak.",
      "nothing_to_send",
    ]);
  });

  it("counts an unknown scope for nobody at all", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:00:00Z"),
        prefs: [prefs({ user_id: PARENT, morning_enabled: true })],
        profiles: [profile(PARENT)],
        subs: [sub(PARENT)],
        tasks: [taskRow({ id: "t-1", scope: "something-new", owner_id: PARENT })],
      }),
    );
    expect(claims.map((c) => c.emptyStatus)).toEqual(["nothing_to_send"]);
  });

  it("counts tasks with the paucal plural Serbian needs", () => {
    const shared = {
      now: at("2026-07-29T06:00:00Z"),
      prefs: [prefs({ user_id: PARENT, morning_enabled: true })],
      profiles: [profile(PARENT)],
      subs: [sub(PARENT)],
    };
    const many = (n: number) =>
      planDispatch(
        input({
          ...shared,
          tasks: Array.from({ length: n }, (_, i) => taskRow({ id: `t-${i}` })),
        }),
      )[0].push?.body;
    expect(many(1)).toBe("Danas: 1 zadatak.");
    expect(many(2)).toBe("Danas: 2 zadatka.");
    expect(many(5)).toBe("Danas: 5 zadataka.");
  });

  it("orders the task count between activities and payments", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:00:00Z"),
        prefs: [prefs({ user_id: PARENT, morning_enabled: true })],
        profiles: [profile(PARENT)],
        subs: [sub(PARENT)],
        events: [event({ id: "ev-1" })],
        tasks: [taskRow({ id: "t-1" })],
        payments: [
          {
            id: "pay-1",
            family_id: FAMILY,
            name: "Struja",
            amount: 3500,
            due_date: "2026-07-29",
            remind_days_before: null,
          } satisfies PaymentRow,
        ],
      }),
    );
    expect(claims[0].push?.body).toBe("Danas: 1 događaj, 1 zadatak, 1 plaćanje.");
  });

  it("counts a mirrored Google event, but only for someone allowed to see it", () => {
    const shared = {
      prefs: [
        prefs({ user_id: PARENT, morning_enabled: true }),
        prefs({ user_id: OTHER_PARENT, morning_enabled: true }),
      ],
      profiles: [profile(PARENT), profile(OTHER_PARENT)],
      subs: [sub(PARENT), sub(OTHER_PARENT)],
      now: at("2026-07-29T06:00:00Z"),
    };

    const family = planDispatch(
      input({ ...shared, externalEvents: [ext({ id: "x-1", visibility: "family" })] }),
    );
    expect(family.map((c) => c.push?.body)).toEqual(["Danas: 1 događaj.", "Danas: 1 događaj."]);

    // A private calendar belongs to its owner alone - the RLS rule this job
    // bypasses, re-applied by hand.
    const priv = planDispatch(
      input({
        ...shared,
        externalEvents: [ext({ id: "x-1", visibility: "private", owner_user_id: PARENT })],
      }),
    );
    expect(priv.map((c) => c.push?.body ?? c.emptyStatus)).toEqual([
      "Danas: 1 događaj.",
      "nothing_to_send",
    ]);
  });

  it("counts an all-day mirrored event, which has no start time to fire on", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:00:00Z"),
        prefs: [prefs({ user_id: PARENT, morning_enabled: true })],
        profiles: [profile(PARENT)],
        subs: [sub(PARENT)],
        externalEvents: [ext({ id: "x-1", start_time: null })],
      }),
    );
    expect(claims[0].push?.body).toBe("Danas: 1 događaj.");
  });

  it("counts a multi-day event on every day of its span, not just the first", () => {
    const vacation = event({
      id: "ev-span",
      name: "Odmor",
      date: "2026-07-28",
      end_date: "2026-07-30",
      start_time: null,
    });
    const bodyOn = (iso: string) =>
      planDispatch(
        input({
          now: at(iso),
          prefs: [prefs({ user_id: PARENT, morning_enabled: true })],
          profiles: [profile(PARENT)],
          subs: [sub(PARENT)],
          events: [vacation],
        }),
      )[0]?.push?.body;

    // Continuation day: the span covers it even though it started earlier.
    expect(bodyOn("2026-07-29T06:00:00Z")).toBe("Danas: 1 događaj.");
    // Last day is still inside the inclusive span...
    expect(bodyOn("2026-07-30T06:00:00Z")).toBe("Danas: 1 događaj.");
    // ...and the day after it is not.
    expect(bodyOn("2026-07-31T06:00:00Z")).toBeUndefined();
  });

  it("ignores a canceled event", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:00:00Z"),
        prefs: [prefs({ user_id: PARENT, morning_enabled: true })],
        profiles: [profile(PARENT)],
        subs: [sub(PARENT)],
        events: [event({ id: "ev-1", canceled_at: "2026-07-28T10:00:00Z" })],
      }),
    );
    expect(claims[0].emptyStatus).toBe("nothing_to_send");
  });

  it("still claims the slot when the day is empty", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:00:00Z"),
        prefs: [prefs({ user_id: PARENT, morning_enabled: true })],
        profiles: [profile(PARENT)],
        subs: [sub(PARENT)],
      }),
    );
    expect(claims.map(shape)).toEqual([
      {
        userId: PARENT,
        kind: "morning_digest",
        refId: "2026-07-29",
        title: null,
        body: null,
        status: "nothing_to_send",
      },
    ]);
  });

  it("reports no_family for a user without a profile", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:00:00Z"),
        prefs: [prefs({ user_id: "orphan", morning_enabled: true })],
      }),
    );
    expect(claims.map(shape)[0].status).toBe("no_family");
  });

  it("ignores other families' items", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:00:00Z"),
        prefs: [prefs({ user_id: PARENT, morning_enabled: true })],
        profiles: [profile(PARENT, OTHER_FAMILY)],
        subs: [sub(PARENT)],
        events: base.events,
      }),
    );
    expect(claims.map(shape)[0].status).toBe("nothing_to_send");
  });

  it("force=morning skips the clock check but not the opt-in", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T13:37:00Z"),
        force: "morning_digest",
        prefs: [
          // Opted into the evening digest only: force still reaches them,
          // matching the pre-refactor `.or(morning.eq.true,evening.eq.true)`.
          prefs({ user_id: PARENT, evening_enabled: true }),
          // Opted out of both: never a candidate.
          prefs({ user_id: OTHER_PARENT }),
        ],
        profiles: [profile(PARENT), profile(OTHER_PARENT)],
        subs: [sub(PARENT), sub(OTHER_PARENT)],
        events: base.events,
      }),
    );
    expect(claims.map((c) => c.userId)).toEqual([PARENT]);
    expect(claims[0].kind).toBe("morning_digest");
  });
});

// ---------------------------------------------------------------------------
// Event reminders
// ---------------------------------------------------------------------------

describe("event reminders", () => {
  const reminderEvent = event({ id: "ev-1", name: "Trening", remind_minutes_before: 30 });

  it("fires once per subscribed family member at start minus offset", () => {
    const claims = planDispatch(
      input({
        // 15:30 UTC = 17:30 Belgrade = 18:00 minus 30 min
        now: at("2026-07-29T15:30:00Z"),
        prefs: [prefs({ user_id: PARENT }), prefs({ user_id: OTHER_PARENT })],
        profiles: [profile(PARENT), profile(OTHER_PARENT)],
        subs: [sub(PARENT), sub(OTHER_PARENT)],
        events: [reminderEvent],
      }),
    );
    expect(claims.map(shape)).toEqual([
      {
        userId: PARENT,
        kind: "event_reminder",
        refId: "ev-1:2026-07-29:18:00-30m",
        title: "Trening",
        body: "Počinje za 30 min (u 18:00).",
        status: null,
      },
      {
        userId: OTHER_PARENT,
        kind: "event_reminder",
        refId: "ev-1:2026-07-29:18:00-30m",
        title: "Trening",
        body: "Počinje za 30 min (u 18:00).",
        status: null,
      },
    ]);
  });

  it("gives a moved event or a changed reminder a slot of its own, so it reminds again", () => {
    const remind = (now: string, over: Partial<Parameters<typeof event>[0]>) =>
      planDispatch(
        input({
          now: at(now),
          profiles: [profile(PARENT)],
          subs: [sub(PARENT)],
          events: [{ ...reminderEvent, ...over }],
        }),
      ).map((c) => c.refId);
    const keys = [
      ...remind("2026-07-29T15:30:00Z", {}),
      ...remind("2026-07-29T15:45:00Z", { remind_minutes_before: 15 }),
      ...remind("2026-07-29T16:30:00Z", { start_time: "19:00:00" }),
      ...remind("2026-07-30T15:30:00Z", { date: "2026-07-30" }),
    ];
    expect(keys).toHaveLength(4);
    expect(new Set(keys).size).toBe(4);
  });

  it("never claims a slot for a member without a push subscription", () => {
    // Kid profiles have no auth.users row, so a claim for them trips the
    // notification_log user_id FK - and the batched claim upsert then voids
    // the whole tick. They must be filtered out before the claim.
    const claims = planDispatch(
      input({
        now: at("2026-07-29T15:30:00Z"),
        profiles: [profile(PARENT), profile(KID)],
        subs: [sub(PARENT)],
        events: [reminderEvent],
      }),
    );
    expect(claims.map((c) => c.userId)).toEqual([PARENT]);
  });

  it("falls back to Europe/Belgrade when the member has no preferences row", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T15:30:00Z"),
        profiles: [profile(PARENT)],
        subs: [sub(PARENT)],
        events: [reminderEvent],
      }),
    );
    expect(claims).toHaveLength(1);
  });

  it("reaches members in different timezones at different instants", () => {
    const shared = {
      prefs: [
        prefs({ user_id: PARENT, timezone: BG }),
        prefs({ user_id: OTHER_PARENT, timezone: LDN }),
      ],
      profiles: [profile(PARENT), profile(OTHER_PARENT)],
      subs: [sub(PARENT), sub(OTHER_PARENT)],
      events: [reminderEvent],
    };
    expect(
      planDispatch(input({ now: at("2026-07-29T15:30:00Z"), ...shared })).map((c) => c.userId),
    ).toEqual([PARENT]);
    expect(
      planDispatch(input({ now: at("2026-07-29T16:30:00Z"), ...shared })).map((c) => c.userId),
    ).toEqual([OTHER_PARENT]);
  });

  it("skips events without a reminder or without a start time", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T15:30:00Z"),
        profiles: [profile(PARENT)],
        subs: [sub(PARENT)],
        events: [
          { ...reminderEvent, id: "no-offset", remind_minutes_before: null },
          { ...reminderEvent, id: "all-day", start_time: null },
        ],
      }),
    );
    expect(claims).toHaveLength(0);
  });

  it("never fires for a canceled event", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T15:30:00Z"),
        profiles: [profile(PARENT)],
        subs: [sub(PARENT)],
        events: [{ ...reminderEvent, canceled_at: "2026-07-28T10:00:00Z" }],
      }),
    );
    expect(claims).toHaveLength(0);
  });

  it("fires off the start day of a multi-day span, where start_time lives", () => {
    const span = { ...reminderEvent, date: "2026-07-29", end_date: "2026-07-31" };
    const shared = { profiles: [profile(PARENT)], subs: [sub(PARENT)], events: [span] };
    // Day 1 at 17:30 local fires...
    expect(planDispatch(input({ now: at("2026-07-29T15:30:00Z"), ...shared }))).toHaveLength(1);
    // ...and the continuation days stay quiet at the same clock time.
    expect(planDispatch(input({ now: at("2026-07-30T15:30:00Z"), ...shared }))).toHaveLength(0);
  });

  it("ignores events outside the reminder window even though the digest loaded them", () => {
    const claims = planDispatch(
      input({
        // Belgrade local date is 2026-07-29, so 07-31 is two days out: inside
        // the bulk read window, outside the reminder window.
        now: at("2026-07-29T15:30:00Z"),
        profiles: [profile(PARENT)],
        subs: [sub(PARENT)],
        events: [{ ...reminderEvent, id: "far", date: "2026-07-31" }],
      }),
    );
    expect(claims).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Payment reminders
// ---------------------------------------------------------------------------

describe("payment reminders", () => {
  const payment: PaymentRow = {
    id: "pay-1",
    family_id: FAMILY,
    name: "Infostan",
    amount: 12500,
    due_date: "2026-07-31",
    remind_days_before: 2,
  };

  it("fires at the recipient's morning time, remind_days_before the due date", () => {
    const claims = planDispatch(
      input({
        // 05:30 UTC = 07:30 Belgrade, and 07-29 is 07-31 minus 2 days
        now: at("2026-07-29T05:30:00Z"),
        prefs: [prefs({ user_id: PARENT, morning_time: "07:30:00" })],
        profiles: [profile(PARENT)],
        subs: [sub(PARENT)],
        payments: [payment],
      }),
    );
    expect(claims.map(shape)).toEqual([
      {
        userId: PARENT,
        kind: "payment_reminder",
        refId: "pay-1:2026-07-31:2d",
        title: "Infostan",
        body: "Dospeva za 2 dana: 12.500 RSD.",
        status: null,
      },
    ]);
  });

  it("defaults to 08:00 Europe/Belgrade for a member with no preferences row", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:00:00Z"),
        profiles: [profile(PARENT)],
        subs: [sub(PARENT)],
        payments: [payment],
      }),
    );
    expect(claims).toHaveLength(1);
  });

  it("words today and tomorrow specially", () => {
    const bodyFor = (remind_days_before: number, due_date: string) =>
      planDispatch(
        input({
          now: at("2026-07-29T06:00:00Z"),
          profiles: [profile(PARENT)],
          subs: [sub(PARENT)],
          payments: [{ ...payment, remind_days_before, due_date }],
        }),
      )[0]?.push?.body;

    expect(bodyFor(0, "2026-07-29")).toBe("Dospeva danas: 12.500 RSD.");
    expect(bodyFor(1, "2026-07-30")).toBe("Dospeva sutra: 12.500 RSD.");
  });

  it("opens a page that has the bill, also when the payments page lists it in another month", () => {
    const urlOf = (bill: Partial<PaymentRow>, paymentChanges: PaymentChangeRow[] = []) =>
      planDispatch(
        input({
          now: at("2026-07-29T06:00:00Z"),
          profiles: [profile(PARENT)],
          subs: [sub(PARENT)],
          payments: [{ ...payment, ...bill }],
          paymentChanges,
        }),
      )[0]?.push?.url;

    expect(urlOf({})).toBe("/payments");
    expect(urlOf({ due_date: "2026-08-01", remind_days_before: 3 })).toBe(
      "/calendar?day=2026-08-01",
    );
    // A moved one is listed in the month of its new date.
    const urlOfMoved = (from: string, to: string, remind_days_before: number) => {
      const bill = { ...payment, due_date: from, remind_days_before };
      const moved: PaymentChangeRow = {
        payment_id: payment.id,
        occurrence_date: from,
        action: "reschedule",
        override_date: to,
        payments: bill,
      };
      return urlOf(bill, [moved]);
    };
    expect(urlOfMoved("2026-06-30", "2026-07-31", 2)).toBe("/payments");
    expect(urlOfMoved("2026-07-25", "2026-08-01", 3)).toBe("/calendar?day=2026-08-01");
  });

  it("never claims a slot for a member without a push subscription", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:00:00Z"),
        profiles: [profile(PARENT), profile(KID)],
        subs: [sub(PARENT)],
        payments: [payment],
      }),
    );
    expect(claims.map((c) => c.userId)).toEqual([PARENT]);
  });

  describe("of a moved or cancelled instalment", () => {
    const change = (
      override_date: string | null,
      occurrence_date = payment.due_date,
    ): PaymentChangeRow => ({
      payment_id: payment.id,
      occurrence_date,
      action: override_date ? "reschedule" : "cancel",
      override_date,
      payments: { ...payment, due_date: occurrence_date },
    });
    /** Reminders and the morning digest of one day, at 08:00 in Belgrade. */
    const morning = (day: string, over: Partial<DispatchInput>) =>
      planDispatch(
        input({
          now: at(`${day}T06:00:00Z`),
          prefs: [prefs({ user_id: PARENT, morning_enabled: true })],
          profiles: [profile(PARENT)],
          subs: [sub(PARENT)],
          ...over,
        }),
      ).flatMap((c) => (c.push ? [`${c.refId} ${c.push.body}`] : []));

    it("goes by the new date, and a digest counts the bill on that day only", () => {
      const moved = { payments: [payment], paymentChanges: [change("2026-08-05")] };
      expect(morning("2026-07-29", moved)).toEqual([]);
      expect(morning("2026-07-31", moved)).toEqual([]);
      expect(morning("2026-08-03", moved)).toEqual([
        "pay-1:2026-08-05:2d Dospeva za 2 dana: 12.500 RSD.",
      ]);
      expect(morning("2026-08-05", moved)).toEqual(["2026-08-05 Danas: 1 plaćanje."]);
    });

    it("finds a bill that was moved into the window from outside it", () => {
      const moved = { payments: [], paymentChanges: [change("2026-07-31", "2026-06-30")] };
      expect(morning("2026-07-29", moved)).toEqual([
        "pay-1:2026-07-31:2d Dospeva za 2 dana: 12.500 RSD.",
      ]);
    });

    it("says nothing about a cancelled bill, but a change of a later instalment changes nothing", () => {
      expect(
        morning("2026-07-29", { payments: [payment], paymentChanges: [change(null)] }),
      ).toEqual([]);
      const later = { ...change(null, "2026-08-31"), payments: payment };
      expect(morning("2026-07-29", { payments: [payment], paymentChanges: [later] })).toHaveLength(
        1,
      );
    });
  });

  it("reminds again when the reminder was changed after the first one", () => {
    const refIdOf = (now: string, remind_days_before: number) =>
      planDispatch(
        input({
          now: at(now),
          profiles: [profile(PARENT)],
          subs: [sub(PARENT)],
          payments: [{ ...payment, remind_days_before }],
        }),
      ).map((c) => c.refId);
    expect(refIdOf("2026-07-29T06:00:00Z", 2)).toEqual(["pay-1:2026-07-31:2d"]);
    expect(refIdOf("2026-07-30T06:00:00Z", 1)).toEqual(["pay-1:2026-07-31:1d"]);
  });

  it("skips payments without a reminder offset", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:00:00Z"),
        profiles: [profile(PARENT)],
        subs: [sub(PARENT)],
        payments: [{ ...payment, remind_days_before: null, due_date: "2026-07-29" }],
      }),
    );
    expect(claims).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Activity reminders
// ---------------------------------------------------------------------------

describe("activity reminders", () => {
  // 2026-07-29 is a Wednesday -> Monday-first day_of_week 2.
  const activity: ActivityRow = {
    id: "act-1",
    family_id: FAMILY,
    name: "Trening fudbala",
    active_from: null,
    active_to: null,
    is_paused: false,
    remind_minutes_before: 30,
    created_at: "2026-01-01T00:00:00Z",
  };
  const rule: ScheduleRuleRow = {
    id: "rule-1",
    activity_id: "act-1",
    day_of_week: 2,
    start_time: "18:00:00",
    end_time: "19:00:00",
    week_pattern: "every",
    recurrence_interval_weeks: 1,
  };
  const participants: ParticipantRow[] = [{ activity_id: "act-1", person_id: KID }];
  const family = {
    prefs: [prefs({ user_id: PARENT })],
    profiles: [profile(PARENT, FAMILY, "Mama"), profile(KID, FAMILY, "Lucija")],
    subs: [sub(PARENT)],
    activities: [activity],
    schedule: [rule],
    participants,
  };

  it("names the participant when the recipient is somebody else", () => {
    const claims = planDispatch(input({ now: at("2026-07-29T15:30:00Z"), ...family }));
    expect(claims.map(shape)).toEqual([
      {
        userId: PARENT,
        kind: "activity_reminder",
        refId: "rule-1:2026-07-29:person-kid:18:00-30m",
        title: "Lucija • Trening fudbala",
        body: "Počinje za 30 min (u 18:00).",
        status: null,
      },
    ]);
  });

  it("drops the name prefix when the recipient is the participant", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T15:30:00Z"),
        ...family,
        participants: [{ activity_id: "act-1", person_id: PARENT }],
      }),
    );
    expect(claims[0].push?.title).toBe("Trening fudbala");
  });

  it("never claims a slot for a member without a push subscription", () => {
    const claims = planDispatch(input({ now: at("2026-07-29T15:30:00Z"), ...family, subs: [] }));
    expect(claims).toHaveLength(0);
  });

  it("respects the active window", () => {
    expect(
      planDispatch(
        input({
          now: at("2026-07-29T15:30:00Z"),
          ...family,
          activities: [{ ...activity, active_to: "2026-07-28" }],
        }),
      ),
    ).toHaveLength(0);
    expect(
      planDispatch(
        input({
          now: at("2026-07-29T15:30:00Z"),
          ...family,
          activities: [{ ...activity, active_from: "2026-07-30" }],
        }),
      ),
    ).toHaveLength(0);
  });

  it("honours every-N-weeks intervals from the activity anchor", () => {
    const fortnightly = {
      ...family,
      activities: [{ ...activity, active_from: "2026-07-15" }], // Wednesday
      schedule: [{ ...rule, recurrence_interval_weeks: 2 }],
    };
    // 2026-07-29 is two weeks after the 07-15 anchor -> fires.
    expect(planDispatch(input({ now: at("2026-07-29T15:30:00Z"), ...fortnightly }))).toHaveLength(
      1,
    );
    // 2026-07-22 is one week after -> silent.
    expect(planDispatch(input({ now: at("2026-07-22T15:30:00Z"), ...fortnightly }))).toHaveLength(
      0,
    );
  });

  it("matches A/B week patterns against the person's shift anchor", () => {
    const anchors: ShiftAnchorRow[] = [
      {
        person_id: KID,
        anchor_week_start: "2026-07-27", // Monday of the current week
        anchor_shift: "morning",
        flip_interval_weeks: 1,
        is_alternating: true,
      },
    ];
    expect(
      planDispatch(
        input({
          now: at("2026-07-29T15:30:00Z"),
          ...family,
          schedule: [{ ...rule, week_pattern: "A" }],
          anchors,
        }),
      ),
    ).toHaveLength(1);
    expect(
      planDispatch(
        input({
          now: at("2026-07-29T15:30:00Z"),
          ...family,
          schedule: [{ ...rule, week_pattern: "B" }],
          anchors,
        }),
      ),
    ).toHaveLength(0);
  });

  it("skips a canceled occurrence", () => {
    const overrides: ActivityOverrideRow[] = [
      {
        id: "ov-1",
        schedule_id: "rule-1",
        person_id: KID,
        date: "2026-07-29",
        action: "cancel",
        override_start_time: null,
        override_end_time: null,
        override_date: null,
      },
    ];
    expect(
      planDispatch(input({ now: at("2026-07-29T15:30:00Z"), ...family, overrides })),
    ).toHaveLength(0);
  });

  it("uses the rescheduled start time on the same day", () => {
    const overrides: ActivityOverrideRow[] = [
      {
        id: "ov-1",
        schedule_id: "rule-1",
        person_id: KID,
        date: "2026-07-29",
        action: "reschedule",
        override_start_time: "19:00:00",
        override_end_time: "20:00:00",
        override_date: null,
      },
    ];
    // Old time is silent...
    expect(
      planDispatch(input({ now: at("2026-07-29T15:30:00Z"), ...family, overrides })),
    ).toHaveLength(0);
    // ...the new one fires (16:30 UTC = 18:30 Belgrade = 19:00 minus 30).
    const moved = planDispatch(input({ now: at("2026-07-29T16:30:00Z"), ...family, overrides }));
    expect(moved[0]?.push?.body).toBe("Počinje za 30 min (u 19:00).");
  });

  it("fires an occurrence moved onto today from another day", () => {
    const overrides: ActivityOverrideRow[] = [
      {
        id: "ov-1",
        schedule_id: "rule-1",
        person_id: KID,
        date: "2026-07-22",
        action: "reschedule",
        override_start_time: "17:00:00",
        override_end_time: "18:00:00",
        override_date: "2026-07-29",
      },
    ];
    // 14:30 UTC = 16:30 Belgrade = 17:00 minus 30.
    const claims = planDispatch(input({ now: at("2026-07-29T14:30:00Z"), ...family, overrides }));
    expect(claims.map(shape)).toEqual([
      {
        userId: PARENT,
        kind: "activity_reminder",
        refId: "rule-1:2026-07-29:person-kid:17:00-30m",
        title: "Lucija • Trening fudbala",
        body: "Počinje za 30 min (u 17:00).",
        status: null,
      },
    ]);
  });

  it("gives a moved termin or a changed reminder a slot of its own, so it reminds again", () => {
    const remind = (now: string, over: Partial<DispatchInput>) =>
      planDispatch(input({ now: at(now), ...family, ...over })).map((c) => c.refId);
    const moved = (date: string, override_start_time: string): ActivityOverrideRow => ({
      id: "ov-1",
      schedule_id: "rule-1",
      person_id: KID,
      date,
      action: "reschedule",
      override_start_time,
      override_end_time: "20:00:00",
      override_date: "2026-07-29",
    });
    const keys = [
      ...remind("2026-07-29T15:30:00Z", {}),
      ...remind("2026-07-29T15:45:00Z", {
        activities: [{ ...activity, remind_minutes_before: 15 }],
      }),
      ...remind("2026-07-29T16:30:00Z", { overrides: [moved("2026-07-29", "19:00:00")] }),
      // Last week's termin, moved onto the day that has one of its own.
      ...remind("2026-07-29T14:30:00Z", { overrides: [moved("2026-07-22", "17:00:00")] }),
    ];
    expect(keys).toHaveLength(4);
    expect(new Set(keys).size).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// External (mirrored Google) reminders
// ---------------------------------------------------------------------------

describe("external reminders", () => {
  const local: ExternalLocalRow = {
    family_id: FAMILY,
    ical_uid: "uid-1",
    remind_minutes_before: 15,
  };
  const mirrored = ext({ id: "x-1" });

  it("keys the claim on ical_uid, date, time and offset, not the mirrored row id", () => {
    // 06:45 UTC = 08:45 Belgrade = 09:00 minus 15.
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:45:00Z"),
        profiles: [profile(PARENT)],
        subs: [sub(PARENT)],
        externalLocals: [local],
        externalEvents: [mirrored],
      }),
    );
    expect(claims.map(shape)).toEqual([
      {
        userId: PARENT,
        kind: "external_reminder",
        refId: "uid-1:2026-07-29:09:00-15m",
        title: "Zubar",
        body: "Počinje za 15 min (u 09:00).",
        status: null,
      },
    ]);
  });

  it("gives a moved event or a changed reminder a slot of its own, so it reminds again", () => {
    const remind = (now: string, over: Partial<DispatchInput>) =>
      planDispatch(
        input({
          now: at(now),
          profiles: [profile(PARENT)],
          subs: [sub(PARENT)],
          externalLocals: [local],
          externalEvents: [mirrored],
          ...over,
        }),
      ).map((c) => c.refId);
    const keys = [
      ...remind("2026-07-29T06:45:00Z", {}),
      ...remind("2026-07-29T06:55:00Z", {
        externalLocals: [{ ...local, remind_minutes_before: 5 }],
      }),
      ...remind("2026-07-29T07:45:00Z", {
        externalEvents: [{ ...mirrored, start_time: "10:00:00" }],
      }),
    ];
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(3);
  });

  it("falls back to a generic title and ignores uids from other families", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:45:00Z"),
        profiles: [profile(PARENT)],
        subs: [sub(PARENT)],
        externalLocals: [local],
        externalEvents: [
          { ...mirrored, title: null },
          { ...mirrored, id: "x-2", family_id: OTHER_FAMILY },
        ],
      }),
    );
    expect(claims).toHaveLength(1);
    expect(claims[0].push?.title).toBe("Google događaj");
  });

  it("never claims a slot for a member without a push subscription", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:45:00Z"),
        profiles: [profile(PARENT), profile(KID)],
        subs: [sub(PARENT)],
        externalLocals: [local],
        externalEvents: [mirrored],
      }),
    );
    expect(claims.map((c) => c.userId)).toEqual([PARENT]);
  });

  it("keeps a private event's title away from the rest of the family", () => {
    // The reminder offset lives on a family-scoped row, so without the
    // visibility gate the owner's private calendar would push to everyone.
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:45:00Z"),
        profiles: [profile(PARENT), profile(OTHER_PARENT)],
        subs: [sub(PARENT), sub(OTHER_PARENT)],
        externalLocals: [local],
        externalEvents: [ext({ id: "x-1", visibility: "private", owner_user_id: PARENT })],
      }),
    );
    expect(claims.map((c) => c.userId)).toEqual([PARENT]);
  });

  it("never fires for an all-day mirrored event", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:45:00Z"),
        profiles: [profile(PARENT)],
        subs: [sub(PARENT)],
        externalLocals: [local],
        externalEvents: [ext({ id: "x-1", start_time: null })],
      }),
    );
    expect(claims).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Task reminders
// ---------------------------------------------------------------------------

describe("task reminders", () => {
  const base = { profiles: [profile(PARENT)], subs: [sub(PARENT)] };

  it("fires a timed task at due_time minus remind_minutes_before", () => {
    // 15:30 UTC = 17:30 Belgrade = 18:00 minus 30.
    const claims = planDispatch(
      input({
        now: at("2026-07-29T15:30:00Z"),
        ...base,
        tasks: [
          taskRow({
            id: "t-1",
            name: "Pozvati zubara",
            due_time: "18:00:00",
            remind_minutes_before: 30,
          }),
        ],
      }),
    );
    expect(claims.map(shape)).toEqual([
      {
        userId: PARENT,
        kind: "task_reminder",
        refId: "t-1:2026-07-29:18:00-30m",
        title: "Pozvati zubara",
        body: "Dospeva za 30 min (u 18:00).",
        status: null,
      },
    ]);
  });

  it("words a zero-minute offset as the due time itself", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T16:00:00Z"),
        ...base,
        tasks: [taskRow({ id: "t-1", due_time: "18:00:00", remind_minutes_before: 0 })],
      }),
    );
    expect(claims.map((c) => c.push?.body)).toEqual(["Dospeva u 18:00."]);
  });

  it("fires an all-day task remind_days_before at the recipient's morning time", () => {
    const claims = planDispatch(
      input({
        // 07:00 UTC = 09:00 Belgrade, this user's own morning time.
        now: at("2026-07-29T07:00:00Z"),
        prefs: [prefs({ user_id: PARENT, morning_time: "09:00:00" })],
        ...base,
        tasks: [taskRow({ id: "t-1", due_date: "2026-07-31", remind_days_before: 2 })],
      }),
    );
    expect(claims.map(shape)).toEqual([
      {
        userId: PARENT,
        kind: "task_reminder",
        refId: "t-1:2026-07-31:2d",
        title: "Izneti smeće",
        body: "Dospeva za 2 dana.",
        status: null,
      },
    ]);
  });

  it("defaults to 08:00 Europe/Belgrade for a member with no preferences row", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:00:00Z"),
        ...base,
        tasks: [taskRow({ id: "t-1", due_date: "2026-07-30", remind_days_before: 1 })],
      }),
    );
    expect(claims.map((c) => c.push?.body)).toEqual(["Dospeva sutra."]);
  });

  it("words a same-day all-day reminder as today", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T06:00:00Z"),
        ...base,
        tasks: [taskRow({ id: "t-1", due_date: "2026-07-29", remind_days_before: 0 })],
      }),
    );
    expect(claims.map((c) => c.push?.body)).toEqual(["Dospeva danas."]);
  });

  it("uses the offset that matches the task's shape and ignores the other", () => {
    // A timed task reads remind_minutes_before, an all-day one
    // remind_days_before - a value in the wrong slot fires nothing.
    const timedWithDays = planDispatch(
      input({
        now: at("2026-07-29T06:00:00Z"),
        ...base,
        tasks: [taskRow({ id: "t-1", due_time: "18:00:00", remind_days_before: 0 })],
      }),
    );
    expect(timedWithDays).toHaveLength(0);

    const allDayWithMinutes = planDispatch(
      input({
        now: at("2026-07-29T15:30:00Z"),
        ...base,
        tasks: [taskRow({ id: "t-1", remind_minutes_before: 30 })],
      }),
    );
    expect(allDayWithMinutes).toHaveLength(0);
  });

  it("keys each occurrence of a recurring task on its own series date", () => {
    const claims = planDispatch(
      input({
        // Weekly Wednesdays from 2026-07-01, 17:30 Belgrade on the 29th.
        now: at("2026-07-29T15:30:00Z"),
        ...base,
        tasks: [
          taskRow({
            id: "t-1",
            due_date: "2026-07-01",
            recurrence_period: "weekly",
            due_time: "18:00:00",
            remind_minutes_before: 30,
          }),
        ],
      }),
    );
    expect(claims.map((c) => c.refId)).toEqual(["t-1:2026-07-29:18:00-30m"]);
    expect(claims[0].push?.tag).toBe("task-reminder-t-1:2026-07-29:18:00-30m");
  });

  it("gives a changed time or offset a slot of its own, so it reminds again", () => {
    const remind = (now: string, due_time: string, remind_minutes_before: number) =>
      planDispatch(
        input({
          now: at(now),
          ...base,
          tasks: [taskRow({ id: "t-1", due_time, remind_minutes_before })],
        }),
      ).map((c) => c.refId);
    const keys = [
      ...remind("2026-07-29T15:30:00Z", "18:00:00", 30),
      ...remind("2026-07-29T15:45:00Z", "18:00:00", 15),
      ...remind("2026-07-29T16:30:00Z", "19:00:00", 30),
    ];
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(3);
  });

  it("reminds again after an occurrence moves to another day", () => {
    const weekly = { id: "t-1", due_date: "2026-07-01", recurrence_period: "weekly" } as const;
    const moved = taskOcc({ task_id: "t-1", status: "moved", moved_to_date: "2026-07-30" });
    const cases = [
      [taskRow({ ...weekly, due_time: "18:00:00", remind_minutes_before: 30 }), "T15:30:00Z"],
      [taskRow({ ...weekly, remind_days_before: 0 }), "T06:00:00Z"],
    ] as const;
    for (const [task, minute] of cases) {
      const remind = (day: string, taskOccurrences: TaskOccurrenceRecord[]) =>
        planDispatch(
          input({ now: at(`${day}${minute}`), ...base, tasks: [task], taskOccurrences }),
        ).map((c) => c.refId);
      const [before] = remind("2026-07-29", []);
      const after = remind("2026-07-30", [moved]);
      expect(before).toBeDefined();
      expect(remind("2026-07-29", [moved])).toEqual([]);
      expect(after).toHaveLength(1);
      expect(after).not.toContain(before);
    }
  });

  it("reminds once when an occurrence moves onto a day that has its own", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-30T15:30:00Z"),
        ...base,
        tasks: [
          taskRow({
            id: "t-1",
            recurrence_period: "daily",
            due_time: "18:00:00",
            remind_minutes_before: 30,
          }),
        ],
        taskOccurrences: [
          taskOcc({ task_id: "t-1", status: "moved", moved_to_date: "2026-07-30" }),
        ],
      }),
    );
    // Both are planned, and one key means one push.
    expect(claims).toHaveLength(2);
    expect(new Set(claims.map((c) => c.refId)).size).toBe(1);
  });

  it("never nags about an occurrence already ticked off or skipped", () => {
    for (const status of ["done", "skipped"] as const) {
      const claims = planDispatch(
        input({
          now: at("2026-07-29T15:30:00Z"),
          ...base,
          tasks: [
            taskRow({
              id: "t-1",
              due_date: "2026-07-01",
              recurrence_period: "weekly",
              due_time: "18:00:00",
              remind_minutes_before: 30,
            }),
          ],
          taskOccurrences: [taskOcc({ task_id: "t-1", status })],
        }),
      );
      expect(claims).toHaveLength(0);
    }
  });

  it("stops at recurrence_until", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T15:30:00Z"),
        ...base,
        tasks: [
          taskRow({
            id: "t-1",
            due_date: "2026-07-01",
            recurrence_period: "weekly",
            recurrence_until: "2026-07-28",
            due_time: "18:00:00",
            remind_minutes_before: 30,
          }),
        ],
      }),
    );
    expect(claims).toHaveLength(0);
  });

  it("never claims a slot for a member without a push subscription", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T15:30:00Z"),
        profiles: [profile(PARENT), profile(KID)],
        subs: [sub(PARENT)],
        tasks: [taskRow({ id: "t-1", due_time: "18:00:00", remind_minutes_before: 30 })],
      }),
    );
    expect(claims.map((c) => c.userId)).toEqual([PARENT]);
  });

  it("reaches members in different timezones at different instants", () => {
    const shared = {
      prefs: [
        prefs({ user_id: PARENT, timezone: BG }),
        prefs({ user_id: OTHER_PARENT, timezone: LDN }),
      ],
      profiles: [profile(PARENT), profile(OTHER_PARENT)],
      subs: [sub(PARENT), sub(OTHER_PARENT)],
      tasks: [taskRow({ id: "t-1", due_time: "18:00:00", remind_minutes_before: 30 })],
    };
    expect(
      planDispatch(input({ ...shared, now: at("2026-07-29T15:30:00Z") })).map((c) => c.userId),
    ).toEqual([PARENT]);
    expect(
      planDispatch(input({ ...shared, now: at("2026-07-29T16:30:00Z") })).map((c) => c.userId),
    ).toEqual([OTHER_PARENT]);
  });

  it("keeps a personal task's reminder to its owner", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T15:30:00Z"),
        profiles: [profile(PARENT), profile(OTHER_PARENT)],
        subs: [sub(PARENT), sub(OTHER_PARENT)],
        tasks: [
          taskRow({
            id: "t-1",
            scope: "personal",
            owner_id: PARENT,
            due_time: "18:00:00",
            remind_minutes_before: 30,
          }),
        ],
      }),
    );
    expect(claims.map((c) => c.userId)).toEqual([PARENT]);
  });

  it("ignores another family's tasks", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T15:30:00Z"),
        ...base,
        tasks: [
          taskRow({
            id: "t-1",
            family_id: OTHER_FAMILY,
            due_time: "18:00:00",
            remind_minutes_before: 30,
          }),
        ],
      }),
    );
    expect(claims).toHaveLength(0);
  });

  it("skips tasks with no reminder offset at all", () => {
    const claims = planDispatch(
      input({
        now: at("2026-07-29T15:30:00Z"),
        ...base,
        tasks: [taskRow({ id: "t-1", due_time: "18:00:00" }), taskRow({ id: "t-2" })],
      }),
    );
    expect(claims).toHaveLength(0);
  });
});
