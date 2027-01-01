import { describe, expect, it } from "vitest";

import {
  type AgendaInput,
  agendaAnswer,
  birthdayFallsOn,
  budgetAnswer,
  type EventRow,
  expensesAnswer,
  type ExpenseRow,
  familyAnswer,
  paymentsAnswer,
  type UnpaidPaymentRow,
  searchAnswer,
  type SearchInput,
  tasksAnswer,
  type TaskRow,
} from "./reads.ts";

const APP = "https://app.example/family/";
// Sunday 2026-12-20, 10:00 in Belgrade.
const NOW = new Date("2026-12-20T09:00:00Z");
const FAMILY = "family-1";

const members = [
  { id: "nikola", first_name: "Nikola", last_name: "Pajić", has_login: true },
  { id: "luka", first_name: "Luka", last_name: null, has_login: false },
  { id: "mia", first_name: null, last_name: "Mia", has_login: false },
];

const hor = {
  id: "hor",
  family_id: FAMILY,
  name: "Hor",
  active_from: null,
  active_to: null,
  is_paused: false,
  remind_minutes_before: null,
  created_at: "2026-09-01T00:00:00Z",
};
// Mondays and Wednesdays 17:00-18:00.
const horMonday = {
  id: "hor-mon",
  activity_id: "hor",
  day_of_week: 0,
  start_time: "17:00:00",
  end_time: "18:00:00",
  week_pattern: "every" as const,
  recurrence_interval_weeks: 1,
};
const horWednesday = { ...horMonday, id: "hor-wed", day_of_week: 2 };

function payment(over: Partial<UnpaidPaymentRow>): UnpaidPaymentRow {
  return {
    id: "p",
    name: "Struja",
    amount: 5000,
    currency: "RSD",
    original_amount: null,
    due_date: "2026-12-22",
    due_anchor_day: null,
    recurrence_period: "one-time",
    recurrence_interval: 1,
    remaining_occurrences: null,
    is_paid: false,
    is_paused: false,
    is_variable_amount: false,
    category_id: null,
    payment_participants: [],
    ...over,
  };
}

function event(over: Partial<EventRow>): EventRow {
  return {
    id: "e",
    name: "Event",
    date: "2026-12-22",
    end_date: null,
    start_time: null,
    end_time: null,
    canceled_at: null,
    cancel_reason: null,
    reschedule_reason: null,
    ...over,
  };
}

function task(over: Partial<TaskRow>): TaskRow {
  return {
    id: "t",
    name: "Task",
    description: null,
    list_id: null,
    scope: "family",
    owner_id: "nikola",
    due_date: null,
    due_time: null,
    category: null,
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

function agendaInput(over: Partial<AgendaInput>): AgendaInput {
  return {
    now: NOW,
    appUrl: APP,
    callerId: "nikola",
    familyId: FAMILY,
    from: "2026-12-21",
    to: "2026-12-23",
    personId: null,
    members,
    events: [],
    eventParticipants: [],
    activities: [hor],
    schedule: [horMonday, horWednesday],
    participants: [
      { activity_id: "hor", person_id: "luka" },
      { activity_id: "hor", person_id: "mia" },
    ],
    overrides: [],
    anchors: [],
    external: [],
    externalLocal: [],
    tasks: [],
    taskOccurrences: [],
    taskAssignees: [],
    lists: [],
    payments: [],
    paymentOverrides: [],
    paymentParticipants: [],
    birthdays: [],
    ...over,
  };
}

function day(answer: ReturnType<typeof agendaAnswer>, date: string) {
  return answer.days.find((d) => d.date === date) as Record<string, unknown>;
}

describe("get_agenda", () => {
  it("leads with today and links every day into the calendar", () => {
    const answer = agendaAnswer(agendaInput({}));
    expect(answer.today).toEqual({
      date: "2026-12-20",
      weekday: "Sunday",
      time: "10:00",
      time_zone: "Europe/Belgrade",
    });
    expect(day(answer, "2026-12-21")).toMatchObject({
      weekday: "Monday",
      link: "https://app.example/family/calendar?day=2026-12-21",
    });
    expect(answer.days.map((d) => d.date)).toEqual(["2026-12-21", "2026-12-22", "2026-12-23"]);
  });

  it("shows each person's termin with its change: cancelled, moved away and moved here", () => {
    const answer = agendaAnswer(
      agendaInput({
        overrides: [
          {
            id: "o1",
            schedule_id: "hor-mon",
            person_id: "luka",
            date: "2026-12-21",
            action: "cancel",
            override_start_time: null,
            override_end_time: null,
            override_date: null,
            note: "Bolestan",
          },
          {
            id: "o2",
            schedule_id: "hor-mon",
            person_id: "mia",
            date: "2026-12-21",
            action: "reschedule",
            override_start_time: "16:00:00",
            override_end_time: "17:30:00",
            override_date: "2026-12-22",
            note: null,
          },
        ],
      }),
    );
    expect(day(answer, "2026-12-21").termins).toEqual([
      {
        activity: "Hor",
        activity_id: "hor",
        schedule_id: "hor-mon",
        person: "Luka",
        person_id: "luka",
        time: "17:00-18:00",
        // Not the day's link: the Kalendar leaves a cancelled termin out.
        change: {
          cancelled: true,
          note: "Bolestan",
          link: "https://app.example/family/activities?day=2026-12-21",
        },
      },
      {
        activity: "Hor",
        activity_id: "hor",
        schedule_id: "hor-mon",
        person: "Mia",
        person_id: "mia",
        time: "17:00-18:00",
        change: {
          moved_to: { date: "2026-12-22", weekday: "Tuesday", time: "16:00-17:30" },
          note: null,
        },
      },
    ]);
    expect(day(answer, "2026-12-22").termins_moved_here).toEqual([
      {
        activity: "Hor",
        activity_id: "hor",
        schedule_id: "hor-mon",
        person: "Mia",
        person_id: "mia",
        time: "16:00-17:30",
        moved_from: { date: "2026-12-21", weekday: "Monday", time: "17:00-18:00" },
      },
    ]);
    // Wednesday is untouched.
    expect(day(answer, "2026-12-23").termins).toHaveLength(2);
  });

  it("slices a multi-day event: the start on its first day, the end on its last", () => {
    const answer = agendaAnswer(
      agendaInput({
        events: [
          {
            id: "e1",
            name: "Zimovanje",
            date: "2026-12-21",
            end_date: "2026-12-23",
            start_time: "08:00:00",
            end_time: "15:00:00",
            canceled_at: null,
            cancel_reason: null,
            reschedule_reason: null,
          },
        ],
      }),
    );
    const times = ["2026-12-21", "2026-12-22", "2026-12-23"].map(
      (date) => (day(answer, date).events as { time: string }[])[0].time,
    );
    expect(times).toEqual(["from 08:00", "all day", "until 15:00"]);
    expect((day(answer, "2026-12-22").events as object[])[0]).toMatchObject({
      event_id: "e1",
      first_day: "2026-12-21",
      first_weekday: "Monday",
      last_day: "2026-12-23",
      last_weekday: "Wednesday",
    });
  });

  it("links a cancelled event to the events list, which still shows it", () => {
    const answer = agendaAnswer(
      agendaInput({
        events: [
          {
            id: "e1",
            name: "Ručak kod bake",
            date: "2026-12-21",
            end_date: null,
            start_time: "12:00:00",
            end_time: "14:00:00",
            canceled_at: "2026-12-20T08:00:00Z",
            cancel_reason: "Bolesni smo",
            reschedule_reason: null,
          },
        ],
      }),
    );
    expect(day(answer, "2026-12-21")).toMatchObject({
      link: "https://app.example/family/calendar?day=2026-12-21",
      events: [
        {
          event_id: "e1",
          cancelled: { reason: "Bolesni smo", link: "https://app.example/family/events" },
        },
      ],
    });
  });

  it("keeps a filtered read to that member, says so, and keeps birthdays", () => {
    const answer = agendaAnswer(
      agendaInput({
        personId: "luka",
        events: [
          event({ id: "his", name: "Turnir" }),
          event({ id: "hers", name: "Pregled" }),
          event({ id: "all", name: "Izlet" }),
        ],
        eventParticipants: [
          { event_id: "his", person_id: "luka" },
          { event_id: "hers", person_id: "mia" },
        ],
        payments: [
          payment({ id: "mine", name: "Trening", due_date: "2026-12-22" }),
          payment({ id: "nobody", name: "Struja", due_date: "2026-12-22" }),
        ],
        paymentParticipants: [{ payment_id: "mine", person_id: "luka" }],
        birthdays: [{ id: "b1", name: "Baka", birth_date: "1950-12-22" }],
      }),
    );
    expect(answer.only_for).toBe(
      "Luka, with the events for the whole family. Left out: what is for the others, and tasks and payments with nobody on them. Leave out person to see those.",
    );
    expect(day(answer, "2026-12-22").events).toMatchObject([
      { title: "Turnir", participants: ["Luka"] },
      { title: "Izlet", participants: [] },
    ]);
    expect(
      (day(answer, "2026-12-21").termins as { person: string }[]).map((t) => t.person),
    ).toEqual(["Luka"]);
    expect(day(answer, "2026-12-22").payments_due).toEqual([
      { payment_id: "mine", name: "Trening", amount_rsd: 5000, repeats: "one-time" },
    ]);
    expect(day(answer, "2026-12-22").birthdays).toEqual([{ name: "Baka", turns: 76 }]);
  });

  it("gives a private task and a Google event with nobody on them to their owner", () => {
    const google = {
      family_id: FAMILY,
      local_date: "2026-12-22",
      start_time: null,
      end_time: null,
      is_all_day: true,
      location: null,
      owner_user_id: "nikola",
    };
    const itemsFor = (personId: string) => {
      const answer = agendaAnswer(
        agendaInput({
          personId,
          tasks: [
            task({ id: "t1", name: "Poklon", scope: "personal", due_date: "2026-12-22" }),
            task({ id: "t2", name: "Usisati", due_date: "2026-12-22" }),
          ],
          external: [
            { ...google, id: "g1", title: "Zubar", ical_uid: "u1", visibility: "private" },
            { ...google, id: "g2", title: "Banka", ical_uid: "u2", visibility: "family" },
            { ...google, id: "g3", title: "Frizer", ical_uid: "u3", visibility: "family" },
          ],
          externalLocal: [
            { ical_uid: "u3", assigned_person_id: "mia", remind_minutes_before: null },
          ],
        }),
      );
      const { tasks_due = [], google_events = [] } = day(answer, "2026-12-22");
      return [...(tasks_due as object[]), ...(google_events as object[])];
    };
    expect(itemsFor("nikola")).toMatchObject([
      { title: "Poklon", only_you: true },
      { title: "Zubar", calendar_of: "Nikola" },
      { title: "Banka", calendar_of: "Nikola" },
    ]);
    expect(itemsFor("mia")).toMatchObject([{ title: "Frizer", assigned_to: "Mia" }]);
  });

  it("never shows another member's private Google event, nor any description", () => {
    const google = {
      id: "g",
      family_id: FAMILY,
      local_date: "2026-12-21",
      start_time: "09:00:00",
      end_time: "10:00:00",
      is_all_day: false,
      location: "Ordinacija",
      ical_uid: "uid",
    };
    const answer = agendaAnswer(
      agendaInput({
        external: [
          { ...google, title: "Zubar", visibility: "family", owner_user_id: "luka" },
          { ...google, id: "g2", title: "Tajna", visibility: "private", owner_user_id: "luka" },
          { ...google, id: "g3", title: "Moje", visibility: "private", owner_user_id: "nikola" },
        ],
      }),
    );
    expect(day(answer, "2026-12-21").google_events).toEqual([
      {
        title: "Zubar",
        time: "09:00-10:00",
        location: "Ordinacija",
        calendar_of: "Luka",
        source: "google",
        read_only: true,
      },
      {
        title: "Moje",
        time: "09:00-10:00",
        location: "Ordinacija",
        calendar_of: "Nikola",
        source: "google",
        read_only: true,
      },
    ]);
  });

  it("shows the reminder the app keeps for a Google event, but none on an all-day one", () => {
    const google = {
      id: "g",
      family_id: FAMILY,
      local_date: "2026-12-21",
      start_time: "09:00:00",
      end_time: null,
      is_all_day: false,
      location: null,
      visibility: "family",
      owner_user_id: "luka",
    };
    const answer = agendaAnswer(
      agendaInput({
        external: [
          { ...google, title: "Zubar", ical_uid: "u1" },
          { ...google, title: "Odmor", ical_uid: "u2", start_time: null, is_all_day: true },
          { ...google, title: "Banka", ical_uid: "u3" },
        ],
        externalLocal: [
          { ical_uid: "u1", assigned_person_id: "mia", remind_minutes_before: 30 },
          { ical_uid: "u2", assigned_person_id: null, remind_minutes_before: 30 },
        ],
      }),
    );
    const from = { source: "google", read_only: true };
    expect(day(answer, "2026-12-21").google_events).toEqual([
      {
        title: "Zubar",
        time: "from 09:00",
        assigned_to: "Mia",
        remind_minutes_before: 30,
        ...from,
      },
      { title: "Odmor", time: "all day", calendar_of: "Luka", ...from },
      { title: "Banka", time: "from 09:00", calendar_of: "Luka", ...from },
    ]);
  });

  it("lists due tasks with their list, and hides a personal task of someone else", () => {
    const answer = agendaAnswer(
      agendaInput({
        lists: [{ id: "l1", name: "Kuća" }],
        tasks: [
          task({
            id: "t1",
            name: "Usisati",
            list_id: "l1",
            due_date: "2026-12-21",
            due_time: "18:00:00",
          }),
          task({
            id: "t2",
            name: "Tuđe",
            scope: "personal",
            owner_id: "luka",
            due_date: "2026-12-21",
          }),
        ],
        taskAssignees: [{ task_id: "t1", person_id: "luka" }],
      }),
    );
    expect(day(answer, "2026-12-21").tasks_due).toEqual([
      { task_id: "t1", title: "Usisati", due_time: "18:00", list: "Kuća", assignees: ["Luka"] },
    ]);
  });

  it("names a repeat by its usual date, and who has finished their own part", () => {
    const answer = agendaAnswer(
      agendaInput({
        tasks: [
          task({
            id: "t1",
            name: "Krevet",
            due_date: "2026-12-21",
            recurrence_period: "daily",
            recurrence_until: "2026-12-21",
            completion_mode: "per_assignee",
          }),
        ],
        taskOccurrences: [
          {
            task_id: "t1",
            occurrence_date: "2026-12-21",
            person_id: null,
            status: "moved",
            moved_to_date: "2026-12-22",
          },
          {
            task_id: "t1",
            occurrence_date: "2026-12-21",
            person_id: "luka",
            status: "done",
            moved_to_date: null,
          },
        ],
        taskAssignees: [
          { task_id: "t1", person_id: "luka" },
          { task_id: "t1", person_id: "mia" },
        ],
      }),
    );
    expect(day(answer, "2026-12-22").tasks_due).toEqual([
      {
        task_id: "t1",
        title: "Krevet",
        list: "Inbox",
        assignees: ["Luka", "Mia"],
        repeats: "daily, until 2026-12-21",
        repeat_date: "2026-12-21",
        moved_from: "2026-12-21",
        each_does_own: true,
        finished_by: ["Luka"],
      },
    ]);
  });
});

it("puts a Feb 29 birthday on Feb 28 in other years, as the app does", () => {
  expect(birthdayFallsOn("2016-02-29", "2027-02-28")).toBe(true);
  expect(birthdayFallsOn("2016-02-29", "2028-02-28")).toBe(false);
  expect(birthdayFallsOn("2016-02-29", "2028-02-29")).toBe(true);
});

describe("search", () => {
  it("says who an event is for, and links a cancelled one to the events list", () => {
    const answer = searchAnswer({
      appUrl: APP,
      callerId: "nikola",
      query: "sastanak",
      members,
      events: [
        {
          id: "e1",
          name: "Roditeljski sastanak",
          date: "2026-12-23",
          end_date: null,
          canceled_at: null,
          event_participants: [{ person_id: "luka" }],
        },
        {
          id: "e2",
          name: "Sastanak kod direktora",
          date: "2026-12-28",
          end_date: null,
          canceled_at: "2026-12-20T08:00:00Z",
          event_participants: [],
        },
      ],
      activities: [],
      lists: [],
      tasks: [],
      payments: [],
      birthdays: [],
      external: [],
    });
    expect(answer.events).toEqual([
      {
        event_id: "e1",
        title: "Roditeljski sastanak",
        date: "2026-12-23",
        weekday: "Wednesday",
        participants: ["Luka"],
        link: "https://app.example/family/calendar?day=2026-12-23",
      },
      {
        event_id: "e2",
        title: "Sastanak kod direktora",
        date: "2026-12-28",
        weekday: "Monday",
        participants: [],
        cancelled: true,
        link: "https://app.example/family/events",
      },
    ]);
  });

  it("gives the day of the week of an event's first and last day", () => {
    const answer = searchAnswer({
      appUrl: APP,
      callerId: "nikola",
      query: "skijanje",
      members,
      events: [
        {
          id: "e1",
          name: "Skijanje",
          date: "2027-02-05",
          end_date: "2027-02-09",
          canceled_at: null,
          event_participants: [],
        },
      ],
      activities: [],
      lists: [],
      tasks: [],
      payments: [],
      birthdays: [],
      external: [],
    });
    expect(answer.events).toMatchObject([
      {
        date: "2027-02-05",
        weekday: "Friday",
        last_day: "2027-02-09",
        last_weekday: "Tuesday",
      },
    ]);
  });

  it("gives tasks and payments their ids, and a repeating task no due date", () => {
    const found = {
      scope: "family",
      owner_id: "luka",
      list_name: null,
      is_completed: false,
      description: null,
      remind_minutes_before: null,
      remind_days_before: null,
    };
    const answer = searchAnswer({
      appUrl: APP,
      callerId: "nikola",
      query: "voda",
      members,
      events: [],
      activities: [],
      lists: [],
      tasks: [
        { ...found, id: "t1", name: "Voda", due_date: "2026-12-21", recurrence_period: null },
        { ...found, id: "t2", name: "Voda", due_date: "2026-01-01", recurrence_period: "daily" },
        {
          ...found,
          id: "t3",
          name: "Voda",
          due_date: null,
          recurrence_period: null,
          is_completed: true,
          list_name: "Kupovina",
        },
        {
          ...found,
          id: "t4",
          name: "Tuđa voda",
          due_date: null,
          recurrence_period: null,
          scope: "personal",
        },
      ],
      payments: [
        {
          ...payment({ id: "p1", name: "Voda" }),
          paid_date: null,
          // Moved, so it is due on the day mark_payment_paid asks for.
          payment_overrides: [
            {
              payment_id: "p1",
              occurrence_date: "2026-12-22",
              action: "reschedule",
              override_date: "2026-12-28",
              reason: null,
            },
          ],
        },
        {
          ...payment({ id: "p2", name: "Voda, stari stan" }),
          paid_date: null,
          payment_overrides: [
            {
              payment_id: "p2",
              occurrence_date: "2026-12-22",
              action: "cancel",
              override_date: null,
              reason: "Stan je prodat",
            },
          ],
        },
        {
          ...payment({ id: "p3", name: "Voda za letovanje", is_paid: true }),
          paid_date: "2026-12-20T10:00:00Z",
          payment_overrides: [],
        },
        {
          // Its last instalment was skipped.
          ...payment({ id: "p4", name: "Voda na rate", is_paid: true }),
          paid_date: null,
          payment_overrides: [],
        },
      ],
      birthdays: [],
      external: [],
    });
    expect(answer.tasks).toEqual([
      { task_id: "t1", title: "Voda", list: "Inbox", due_date: "2026-12-21" },
      { task_id: "t2", title: "Voda", list: "Inbox", repeats: true },
      { task_id: "t3", title: "Voda", list: "Kupovina", done: true },
    ]);
    expect(answer.payments).toEqual([
      { payment_id: "p1", name: "Voda", amount_rsd: 5000, due_date: "2026-12-28" },
      {
        payment_id: "p2",
        name: "Voda, stari stan",
        amount_rsd: 5000,
        due_date: "2026-12-22",
        cancelled: true,
        cancel_reason: "Stan je prodat",
      },
      expect.objectContaining({ payment_id: "p3", paid: true }),
      expect.objectContaining({ payment_id: "p4", ended: true }),
    ]);
  });
});

describe("get_family", () => {
  it("names the caller, shows only the lists they see, and describes the schedules", () => {
    const answer = familyAnswer({
      now: NOW,
      appUrl: APP,
      callerId: "nikola",
      members,
      activities: [{ ...hor, is_paused: true }],
      schedule: [horWednesday, { ...horMonday, week_pattern: "A", recurrence_interval_weeks: 2 }],
      participants: [{ activity_id: "hor", person_id: "luka" }],
      lists: [
        { id: "l1", name: "Kupovina", scope: "family", owner_id: "luka", smart_sort_enabled: true },
        {
          id: "l2",
          name: "Moje",
          scope: "personal",
          owner_id: "nikola",
          smart_sort_enabled: false,
        },
        {
          id: "l3",
          name: "Lukino",
          scope: "personal",
          owner_id: "luka",
          smart_sort_enabled: false,
        },
      ],
      categories: [{ id: "c1", name: "Hrana", monthly_limit: 60000 }],
      currencies: ["RSD", "EUR"],
    });
    expect(answer.you).toEqual({ id: "nikola", name: "Nikola" });
    expect(answer.members).toEqual([
      { id: "nikola", name: "Nikola", has_login: true },
      { id: "luka", name: "Luka", has_login: false },
      { id: "mia", name: "Mia", has_login: false },
    ]);
    expect(answer.activities[0]).toEqual({
      id: "hor",
      name: "Hor",
      paused: true,
      attendees: ["Luka"],
      schedules: [
        {
          schedule_id: "hor-mon",
          weekday: "Monday",
          time: "17:00-18:00",
          every_weeks: 2,
          school_shift: "only in the attendee's morning-shift weeks",
        },
        { schedule_id: "hor-wed", weekday: "Wednesday", time: "17:00-18:00" },
      ],
    });
    expect(answer.lists.map((l) => l.name)).toEqual(["Kupovina", "Moje"]);
    expect(answer.lists[0]).toMatchObject({
      shopping: true,
      link: "https://app.example/family/tasks/l1",
    });
    expect(answer.links).toEqual({
      calendar_day: "https://app.example/family/calendar?day=YYYY-MM-DD",
      activities: "https://app.example/family/activities",
      tasks_without_list: "https://app.example/family/tasks/inbox",
      expenses: "https://app.example/family/money?tab=expenses",
      payments: "https://app.example/family/money?tab=payments",
      budget_and_incomes: "https://app.example/family/money?tab=overview",
    });
  });
});

describe("list_tasks", () => {
  it("shows open tasks per list and in the Inbox, with the next date of a recurring one", () => {
    const answer = tasksAnswer({
      now: NOW,
      appUrl: APP,
      callerId: "nikola",
      members,
      lists: [
        {
          id: "l1",
          name: "Kupovina",
          scope: "family",
          owner_id: "nikola",
          smart_sort_enabled: true,
        },
      ],
      withInbox: true,
      tasks: [
        task({ id: "t1", name: "Mleko", list_id: "l1", category: "dairy" }),
        task({ id: "t2", name: "Hleb", list_id: "l1", is_completed: true }),
        task({
          id: "t3",
          name: "Smeće",
          due_date: "2026-12-01",
          recurrence_period: "weekly",
          recurrence_weekdays: [1],
        }),
        task({ id: "t4", name: "Tuđe", scope: "personal", owner_id: "luka" }),
      ],
      taskOccurrences: [],
      taskAssignees: [{ task_id: "t3", person_id: "luka" }],
    });
    expect(answer.lists).toEqual([
      {
        id: "l1",
        name: "Kupovina",
        shopping: true,
        link: "https://app.example/family/tasks/l1",
        open_tasks: [{ task_id: "t1", title: "Mleko", department: "dairy" }],
      },
    ]);
    expect(answer.without_list).toEqual({
      link: "https://app.example/family/tasks/inbox",
      open_tasks: [
        {
          task_id: "t3",
          title: "Smeće",
          due_date: "2026-12-22",
          assignees: ["Luka"],
          repeats: "weekly on Tuesday",
          repeat_date: "2026-12-22",
          // Nobody ticked the three Tuesdays before it.
          late_repeat_dates: ["2026-12-01", "2026-12-08", "2026-12-15"],
        },
      ],
    });
  });
});

describe("list_tasks, a task each person finishes for themselves", () => {
  it("shows the caller their own next and late repeats", () => {
    const answer = (callerId: string) =>
      tasksAnswer({
        now: NOW,
        appUrl: APP,
        callerId,
        members,
        lists: [],
        withInbox: true,
        tasks: [
          task({
            id: "t1",
            name: "Krevet",
            due_date: "2026-12-19",
            recurrence_period: "daily",
            completion_mode: "per_assignee",
          }),
        ],
        taskOccurrences: ["2026-12-19", "2026-12-20"].map((date) => ({
          task_id: "t1",
          occurrence_date: date,
          person_id: "luka",
          status: "done" as const,
          moved_to_date: null,
        })),
        taskAssignees: [
          { task_id: "t1", person_id: "luka" },
          { task_id: "t1", person_id: "mia" },
        ],
      }).without_list?.open_tasks[0];
    expect(answer("luka")).toEqual({
      task_id: "t1",
      title: "Krevet",
      due_date: "2026-12-21",
      assignees: ["Luka", "Mia"],
      repeats: "daily",
      repeat_date: "2026-12-21",
      each_does_own: true,
    });
    // Mia still owes both, and a parent sees what anybody still owes.
    for (const callerId of ["mia", "nikola"]) {
      expect(answer(callerId)).toMatchObject({
        due_date: "2026-12-20",
        repeat_date: "2026-12-20",
        late_repeat_dates: ["2026-12-19"],
      });
    }
  });
});

describe("list_expenses", () => {
  const expense = (i: number): ExpenseRow => ({
    id: `x${i}`,
    spent_on: "2026-12-01",
    amount: 100 + i,
    currency: "RSD",
    original_amount: null,
    exchange_rate: null,
    category_id: "c1",
    person_id: "luka",
    note: null,
    merchant: null,
    source: "manual",
  });

  it("cuts the rows at 200, says so, and keeps the total of the whole range", () => {
    const rows = Array.from({ length: 201 }, (_, i) => expense(i));
    const answer = expensesAnswer({
      appUrl: APP,
      from: "2026-01-01",
      to: "2026-12-31",
      members,
      categories: [{ id: "c1", name: "Hrana", monthly_limit: null }],
      aliases: [],
      rows,
      totalRsd: 1_000_000,
      count: 4000,
    });
    expect(answer.truncated).toBe(true);
    expect(answer.expenses).toHaveLength(200);
    expect(answer.total_rsd).toBe(1_000_000);
    expect(answer.expenses[0]).toEqual({
      expense_id: "x0",
      date: "2026-12-01",
      amount_rsd: 100,
      category: "Hrana",
      person: "Luka",
      note: null,
      source: "manual",
    });
  });

  it("gives the original currency and rate of a foreign expense", () => {
    const answer = expensesAnswer({
      appUrl: APP,
      from: "2026-12-01",
      to: "2026-12-31",
      members,
      categories: [],
      aliases: [],
      rows: [
        {
          ...expense(0),
          amount: 11717,
          currency: "EUR",
          original_amount: 100,
          exchange_rate: 117.17,
        },
      ],
      totalRsd: 11717,
      count: 1,
    });
    expect(answer.truncated).toBeUndefined();
    expect(answer.expenses[0]).toMatchObject({
      amount_rsd: 11717,
      currency: "EUR",
      original_amount: 100,
      rate: 117.17,
    });
  });

  it("calls a shop what the family calls it, and any other what its receipts print", () => {
    const answer = expensesAnswer({
      appUrl: APP,
      from: "2026-12-01",
      to: "2026-12-31",
      members,
      categories: [],
      aliases: [{ merchant: "STEFAN PRO 95", display_name: "Market kod škole" }],
      rows: [
        { ...expense(0), merchant: "STEFAN PRO 95" },
        { ...expense(1), merchant: "MAXI" },
      ],
      totalRsd: 201,
      count: 2,
    });
    expect(answer.expenses.map((e) => e.merchant)).toEqual(["Market kod škole", "MAXI"]);
  });
});

describe("list_payments", () => {
  it("lists unpaid payments soonest first, flags the overdue, skips cancelled and paid ones", () => {
    const answer = paymentsAnswer({
      now: NOW,
      appUrl: APP,
      members,
      categories: [{ id: "home", name: "Kuća", monthly_limit: null }],
      payments: [
        payment({
          id: "late",
          name: "Internet",
          due_date: "2026-12-10",
          recurrence_period: "monthly",
          category_id: "home",
          payment_participants: [{ person_id: "luka" }, { person_id: "mia" }],
        }),
        payment({ id: "moved", name: "Vrtić", due_date: "2026-12-15" }),
        payment({ id: "cancelled", name: "Teretana", due_date: "2026-12-28" }),
        payment({ id: "paid", name: "Kirija", is_paid: true }),
      ],
      paymentOverrides: [
        {
          payment_id: "moved",
          occurrence_date: "2026-12-15",
          action: "reschedule",
          override_date: "2026-12-29",
          reason: "Kasni plata",
        },
        {
          payment_id: "cancelled",
          occurrence_date: "2026-12-28",
          action: "cancel",
          override_date: null,
          reason: null,
        },
      ],
    });
    expect(answer.unpaid).toEqual([
      {
        payment_id: "late",
        name: "Internet",
        amount_rsd: 5000,
        category: "Kuća",
        for: ["Luka", "Mia"],
        due_date: "2026-12-10",
        overdue: true,
        repeats: "monthly",
      },
      {
        payment_id: "moved",
        name: "Vrtić",
        amount_rsd: 5000,
        category: null,
        due_date: "2026-12-29",
        moved_from: "2026-12-15",
        move_reason: "Kasni plata",
        overdue: false,
        repeats: "one-time",
      },
    ]);
  });
});

describe("descriptions, notes and reminders", () => {
  const dentist = event({
    id: "e1",
    name: "Zubar",
    date: "2026-12-21",
    start_time: "10:00:00",
  });
  const texts = { description: " Kontrola,\ndrugi sprat ", notes: "Poneti knjižicu" };
  const shown = { description: "Kontrola,\ndrugi sprat", note: "Poneti knjižicu" };
  const list = {
    id: "l1",
    name: "Kuća",
    scope: "family",
    owner_id: "luka",
    smart_sort_enabled: false,
  };

  it("come with everything in get_agenda that has them", () => {
    const answer = agendaAnswer(
      agendaInput({
        events: [
          { ...dentist, ...texts, remind_minutes_before: 30 },
          { ...dentist, id: "e2", description: " ", notes: null, remind_minutes_before: null },
        ],
        // 0 is a reminder: that morning.
        tasks: [
          task({ due_date: "2026-12-21", description: "Plava kanta", remind_days_before: 0 }),
        ],
        payments: [
          payment({ due_date: "2026-12-21", description: "Račun 12-34", remind_days_before: 3 }),
        ],
        birthdays: [{ id: "b1", name: "Mira", birth_date: "1980-12-21", description: "Kuma" }],
      }),
    );
    const monday = day(answer, "2026-12-21");
    const [first, second] = monday.events as object[];
    expect(first).toMatchObject({ ...shown, remind_minutes_before: 30 });
    expect(Object.keys(second)).toEqual(["event_id", "title", "time", "participants"]);
    expect(monday.tasks_due).toMatchObject([{ description: "Plava kanta", remind_days_before: 0 }]);
    expect(monday.payments_due).toMatchObject([
      { description: "Račun 12-34", remind_days_before: 3 },
    ]);
    expect(monday.birthdays).toEqual([{ name: "Mira", description: "Kuma", turns: 46 }]);
  });

  it("come with an activity, a list, an open task and a bill", () => {
    const family = familyAnswer({
      now: NOW,
      appUrl: APP,
      callerId: "nikola",
      members,
      activities: [{ ...hor, ...texts, remind_minutes_before: 15 }],
      schedule: [],
      participants: [],
      lists: [{ ...list, description: "Za selidbu" }],
      categories: [],
      currencies: ["RSD"],
    });
    expect(family.activities[0]).toMatchObject({ ...shown, remind_minutes_before: 15 });
    expect(family.lists[0]).toMatchObject({ description: "Za selidbu" });

    const open = tasksAnswer({
      now: NOW,
      appUrl: APP,
      callerId: "nikola",
      members,
      lists: [{ ...list, description: "Za selidbu" }],
      withInbox: false,
      tasks: [task({ list_id: "l1", description: "Plava kanta", remind_minutes_before: 0 })],
      taskOccurrences: [],
      taskAssignees: [],
    });
    expect(open.lists).toMatchObject([
      {
        description: "Za selidbu",
        open_tasks: [{ description: "Plava kanta", remind_minutes_before: 0 }],
      },
    ]);

    const bills = [payment({ description: "Račun 12-34", remind_days_before: 3 })];
    const { unpaid } = paymentsAnswer({
      now: NOW,
      appUrl: APP,
      members,
      categories: [],
      payments: bills,
      paymentOverrides: [],
    });
    expect(unpaid).toMatchObject([{ description: "Račun 12-34", remind_days_before: 3 }]);
  });

  it("come with what search finds, but never with a Google event", () => {
    const answer = searchAnswer({
      appUrl: APP,
      callerId: "nikola",
      query: "zubar",
      members,
      events: [{ ...dentist, ...texts, remind_minutes_before: 30, event_participants: [] }],
      activities: [{ id: "a1", name: "Zubar", ...texts, remind_minutes_before: 15 }],
      lists: [{ ...list, description: "Za selidbu" }],
      tasks: [{ ...task({ description: "Plava kanta", remind_days_before: 1 }), list_name: null }],
      payments: [
        { ...payment({ description: "Račun 12-34" }), paid_date: null, payment_overrides: [] },
      ],
      birthdays: [{ name: "Mira", birth_date: "1980-12-21", description: "Kuma" }],
      external: [
        {
          title: "Zubar",
          local_date: "2026-12-21",
          visibility: "family",
          owner_user_id: "luka",
          ...texts,
        } as SearchInput["external"][number],
      ],
    });
    expect(answer).toMatchObject({
      events: [{ ...shown, remind_minutes_before: 30 }],
      activities: [{ ...shown, remind_minutes_before: 15 }],
      lists: [{ description: "Za selidbu" }],
      tasks: [{ description: "Plava kanta", remind_days_before: 1 }],
      payments: [{ description: "Račun 12-34" }],
      birthdays: [{ description: "Kuma" }],
    });
    expect(answer.google_events).toEqual([
      {
        title: "Zubar",
        date: "2026-12-21",
        weekday: "Monday",
        source: "google",
        read_only: true,
      },
    ]);
  });
});

describe("get_budget_month", () => {
  it("gives the Budget page's numbers for the month", () => {
    const answer = budgetAnswer({
      now: NOW,
      appUrl: APP,
      month: "2026-12",
      incomes: [
        { id: "salary", amount: 200000, active: true },
        { id: "rent", amount: 50000, active: true },
      ],
      incomeEntries: [{ month: "2026-12", amount: 200000, income_id: "salary" }],
      expenses: [
        { spent_on: "2026-12-02", amount: 30000, category_id: "food" },
        { spent_on: "2026-11-30", amount: 99999, category_id: "food" },
      ],
      payments: [payment({ id: "p1", amount: 7000, due_date: "2026-12-28" })],
      paymentOverrides: [],
      categories: [{ id: "food", name: "Hrana", monthly_limit: 60000 }],
    });
    expect(answer).toMatchObject({
      month: "2026-12",
      tracks_income: true,
      income_confirmed_rsd: 200000,
      income_expected_rsd: 50000,
      spent_rsd: 30000,
      remaining_rsd: 170000,
      projected_unpaid_rsd: 7000,
      projected_remaining_rsd: 213000,
      by_category: [
        {
          category: "Hrana",
          category_id: "food",
          spent_rsd: 30000,
          limit_rsd: 60000,
          used_percent: 50,
        },
      ],
    });
  });
});
