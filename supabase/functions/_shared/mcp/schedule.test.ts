import { describe, expect, it, vi } from "vitest";

import {
  DAILY_INTERVAL_OPTIONS,
  emptyTaskDraft,
  MONTHLY_INTERVAL_OPTIONS,
  TASK_DAY_REMINDER_OPTIONS,
  TASK_TIME_REMINDER_OPTIONS,
  taskDraftToCreateInput,
  WEEKLY_INTERVAL_OPTIONS,
} from "@/components/tasks/taskDraft";
import {
  MONTHLY_INTERVAL_OPTIONS as BILL_MONTHLY_OPTIONS,
  WEEKLY_INTERVAL_OPTIONS as BILL_WEEKLY_OPTIONS,
} from "@/components/payments/PaymentForm";
import { EVENT_REMINDER_OPTIONS, PAYMENT_REMINDER_OPTIONS } from "@/components/ui/reminder-select";
import { eventLocalFireTime } from "../../send-due-pushes/plan.ts";
import type { TaskOccurrenceRecord } from "../expandTask.ts";
import type { Today } from "./dates.ts";
import {
  assertReminderAhead,
  EVENT_REMIND_MINUTES,
  eventReminder,
  firstRepeat,
  firstRepeatReminder,
  newSeries,
  NO_REMINDER,
  NO_REPEAT,
  PAYMENT_REMIND_DAYS,
  PAYMENT_REPEAT_EVERY,
  REPEAT_EVERY,
  reminderAudience,
  reminderMinute,
  reminderMoment,
  type RepeatArgs,
  repeatReminderText,
  srRepeat,
  TASK_REMIND_DAYS,
  TASK_REMIND_MINUTES,
  taskReminder,
  taskRepeatColumns,
} from "./schedule.ts";

// The payment form reads the exchange rate, and this module needs the app's env.
vi.mock("@/lib/supabase", () => ({ supabase: {} }));

// Sunday 2026-12-20, 10:00.
const NOW: Today = {
  date: "2026-12-20",
  weekday: "Sunday",
  time: "10:00",
  time_zone: "Europe/Belgrade",
};

/** An app option list without its "off" entry. */
function values(options: readonly { value: number | null }[]): (number | null)[] {
  return options.map((o) => o.value).filter((value) => value !== null);
}

describe("the choices", () => {
  it("are the ones the app's forms offer", () => {
    expect(TASK_REMIND_MINUTES).toEqual(values(TASK_TIME_REMINDER_OPTIONS));
    expect(TASK_REMIND_DAYS).toEqual(values(TASK_DAY_REMINDER_OPTIONS));
    expect(EVENT_REMIND_MINUTES).toEqual(values(EVENT_REMINDER_OPTIONS));
    expect(REPEAT_EVERY).toEqual({
      day: values(DAILY_INTERVAL_OPTIONS),
      week: values(WEEKLY_INTERVAL_OPTIONS),
      month: values(MONTHLY_INTERVAL_OPTIONS),
    });
    expect(PAYMENT_REMIND_DAYS).toEqual(values(PAYMENT_REMINDER_OPTIONS));
    expect(PAYMENT_REPEAT_EVERY).toEqual({
      week: values(BILL_WEEKLY_OPTIONS),
      month: values(BILL_MONTHLY_OPTIONS),
    });
  });
});

describe("reminders", () => {
  it("go in the unit that can fire: minutes with a time, days without one", () => {
    const timed = { date: "2026-12-21", time: "17:00" };
    const dated = { date: "2026-12-21", time: null };
    expect(taskReminder({}, timed)).toEqual(NO_REMINDER);
    expect(taskReminder({ remind_minutes_before: 0 }, timed)).toEqual({
      remind_minutes_before: 0,
      remind_days_before: null,
    });
    expect(taskReminder({ remind_days_before: 1 }, dated)).toEqual({
      remind_minutes_before: null,
      remind_days_before: 1,
    });
    expect(() => taskReminder({ remind_minutes_before: 15 }, dated, "items[0].")).toThrow(
      "items[0].remind_minutes_before needs a time. With only a date, use remind_days_before.",
    );
    expect(() => taskReminder({ remind_days_before: 1 }, timed)).toThrow(
      "This one is due at 17:00: use remind_minutes_before.",
    );
    expect(() => taskReminder({ remind_days_before: 1 }, { date: null, time: null })).toThrow(
      "remind_days_before needs a date.",
    );
    expect(() => eventReminder(15, null)).toThrow("remind_minutes_before needs start_time.");
  });

  it("name the choices for any other number, so the AI app asks", () => {
    expect(() =>
      taskReminder({ remind_minutes_before: 10 }, { date: "2026-12-21", time: "17:00" }),
    ).toThrow(
      "remind_minutes_before: 10 is not a choice. The app has 0, 15, 30, 60, 120 minutes. Ask the member which one they want.",
    );
    expect(() => eventReminder(60, "17:00")).toThrow("The app has 5, 15, 30 minutes.");
  });

  it("go out in the minute the push job computes", () => {
    for (const time of ["00:00", "00:15", "08:05", "17:00", "23:59"]) {
      for (const minutes of [...TASK_REMIND_MINUTES, ...EVENT_REMIND_MINUTES]) {
        expect(reminderMinute("2027-01-01", time, minutes)).toEqual(
          eventLocalFireTime("2027-01-01", `${time}:00`, minutes),
        );
      }
    }
  });

  it("say when they go out, and refuse a minute that has passed", () => {
    const at = (date: string, time: string, minutes: number, nameDay = false) =>
      reminderMoment(
        { ...NO_REMINDER, remind_minutes_before: minutes },
        { date, time },
        NOW,
        nameDay,
      );
    expect(at("2026-12-21", "17:00", 15)).toEqual({ when: "u 16:45", past: false });
    expect(at("2026-12-23", "17:00", 15, true)?.when).toBe("u sredu 23. decembra u 16:45");
    expect(at("2026-12-21", "00:15", 30)).toEqual({
      when: "u nedelju 20. decembra u 23:45",
      past: false,
    });
    // The current minute's run has already started.
    expect(at("2026-12-20", "10:00", 0)?.past).toBe(true);
    expect(at("2026-12-20", "10:01", 0)?.past).toBe(false);

    const morning = (date: string, days: number) =>
      reminderMoment({ ...NO_REMINDER, remind_days_before: days }, { date, time: null }, NOW);
    expect(morning("2026-12-21", 0)).toEqual({
      when: "u ponedeljak 21. decembra ujutru (obično u 08:00)",
      past: false,
    });
    expect(morning("2026-12-21", 1)?.past).toBe(true);

    expect(() => assertReminderAhead(at("2026-12-20", "10:15", 30), "Zvati majstora")).toThrow(
      '„Zvati majstora": podsetnik u 09:45 ne bi stigao, jer je to vreme već prošlo. Ništa nije promenjeno.',
    );
    expect(() => assertReminderAhead(null, "x")).not.toThrow();
  });

  it("on a repeating task start with the first repeat that is far enough away", () => {
    const first = (
      repeat: RepeatArgs,
      due: string,
      args: Parameters<typeof taskReminder>[0],
      rows: TaskOccurrenceRecord[] = [],
    ) => {
      const time = args.remind_minutes_before === undefined ? null : "17:00";
      return firstRepeatReminder(
        newSeries(due, taskRepeatColumns(repeat, due)),
        time,
        taskReminder(args, { date: due, time }),
        Map.groupBy(rows, (row) => `new|${row.occurrence_date}`),
        NOW,
      );
    };
    const row = (occurrence_date: string, over: Partial<TaskOccurrenceRecord>) => ({
      task_id: "new",
      occurrence_date,
      person_id: null,
      status: "done" as const,
      moved_to_date: null,
      ...over,
    });
    const weekly: RepeatArgs = { unit: "week" };
    // Two weeks' notice: the repeats on 21 and 28 December are too close.
    expect(first(weekly, "2026-12-21", { remind_days_before: 14 })).toEqual({
      on: "2027-01-04",
      when: "u ponedeljak 21. decembra ujutru (obično u 08:00)",
      past: false,
    });
    // A finished and a skipped repeat have no reminder, and a moved one goes with its day.
    expect(
      first(weekly, "2026-12-21", { remind_minutes_before: 60 }, [
        row("2026-12-21", {}),
        row("2026-12-28", { status: "skipped" }),
        row("2027-01-04", { status: "moved", moved_to_date: "2027-01-06" }),
      ]),
    ).toMatchObject({ on: "2027-01-06", when: "u sredu 6. januara 2027. u 16:00" });
    // The first repeat can be moved to before the series starts.
    expect(
      first(weekly, "2026-12-28", { remind_minutes_before: 60 }, [
        row("2026-12-28", { status: "moved", moved_to_date: "2026-12-26" }),
      ]),
    ).toMatchObject({ on: "2026-12-26", when: "u subotu 26. decembra u 16:00" });
    // Twice a year, two weeks ahead, just missed: the widest wait the form can make.
    expect(
      first({ unit: "month", every: 6 }, "2027-01-02", { remind_days_before: 14 }),
    ).toMatchObject({ on: "2027-07-02" });
    expect(
      first({ unit: "day", until: "2026-12-22" }, "2026-12-20", { remind_days_before: 3 }),
    ).toBeNull();
  });

  it("say who gets them, without promising that a push arrives", () => {
    expect(reminderAudience([])).toBe("");
    expect(reminderAudience([{ personal: true }])).toBe(
      " Podsetnik važi samo za tebe, ako su ti obaveštenja uključena.",
    );
    expect(reminderAudience([{ personal: false }, { personal: false }])).toBe(
      " Podsetnici važe za sve članove kojima su obaveštenja uključena.",
    );
    expect(reminderAudience([{ personal: true }, { personal: false }])).toContain(
      "privatne zadatke važe samo za tebe",
    );
  });

  it("are said once for every repeat", () => {
    const minutes = (n: number) => repeatReminderText({ ...NO_REMINDER, remind_minutes_before: n });
    const days = (n: number) => repeatReminderText({ ...NO_REMINDER, remind_days_before: n });
    expect(TASK_REMIND_MINUTES.map(minutes)).toEqual([
      "podsetnik u to vreme",
      "podsetnik 15 minuta ranije",
      "podsetnik 30 minuta ranije",
      "podsetnik sat ranije",
      "podsetnik 2 sata ranije",
    ]);
    expect(TASK_REMIND_DAYS.map(days)).toEqual([
      "podsetnik istog dana ujutru",
      "podsetnik dan pre ujutru",
      "podsetnik 3 dana pre ujutru",
      "podsetnik 7 dana pre ujutru",
      "podsetnik 14 dana pre ujutru",
    ]);
  });
});

describe("repeats", () => {
  const TUESDAY = "2026-12-22";

  it("write the columns the app's task form writes", () => {
    const cases: { args: RepeatArgs; draft: Parameters<typeof emptyTaskDraft>[0] }[] = [
      { args: { unit: "day" }, draft: { recurrencePeriod: "daily" } },
      {
        args: { unit: "week", every: 2, weekdays: ["wednesday", "monday", "monday"] },
        draft: { recurrencePeriod: "weekly", recurrenceInterval: 2, recurrenceWeekdays: [2, 0] },
      },
      { args: { unit: "week" }, draft: { recurrencePeriod: "weekly" } },
      {
        args: { unit: "month", every: 3, until: "2027-06-30" },
        draft: {
          recurrencePeriod: "monthly",
          recurrenceInterval: 3,
          recurrenceUntil: "2027-06-30",
        },
      },
    ];
    for (const { args, draft } of cases) {
      const app = taskDraftToCreateInput(emptyTaskDraft({ ...draft, dueDate: TUESDAY }), null);
      expect(app).toMatchObject(taskRepeatColumns(args, TUESDAY));
    }
    expect(taskRepeatColumns(undefined, null)).toBe(NO_REPEAT);
  });

  it("refuse what the form cannot show", () => {
    expect(() => taskRepeatColumns({ unit: "week" }, null, "items[1].")).toThrow(
      "items[1].repeat needs due_date, the first date.",
    );
    expect(() => taskRepeatColumns({ unit: "week", every: 3 }, TUESDAY)).toThrow(
      'repeat.every: 3 is not a choice for "week". The app has every 1, 2, 4 weeks.',
    );
    expect(() => taskRepeatColumns({ unit: "day", weekdays: ["monday"] }, TUESDAY)).toThrow(
      'repeat.weekdays goes only with unit "week".',
    );
    expect(() => taskRepeatColumns({ unit: "day", until: "2026-12-21" }, TUESDAY)).toThrow(
      "repeat.until (2026-12-21) is before due_date (2026-12-22).",
    );
  });

  it("start on the first date that really repeats, not always on due_date", () => {
    const first = (args: RepeatArgs) =>
      firstRepeat(TUESDAY, taskRepeatColumns(args, TUESDAY), "items[0]");
    expect(first({ unit: "week", weekdays: ["monday"] })).toBe("2026-12-28");
    // Every 2 weeks counts from the first date's week, so Monday comes later.
    expect(first({ unit: "week", every: 2, weekdays: ["monday"] })).toBe("2027-01-04");
    expect(first({ unit: "week", every: 4, weekdays: ["monday"] })).toBe("2027-01-18");
    expect(first({ unit: "week" })).toBe(TUESDAY);
    expect(first({ unit: "month" })).toBe(TUESDAY);
    expect(() => first({ unit: "week", weekdays: ["monday"], until: "2026-12-27" })).toThrow(
      "there is no date left to repeat on",
    );
  });

  it("are said as the app's labels say them", () => {
    const said = (args: RepeatArgs) => srRepeat(taskRepeatColumns(args, TUESDAY), TUESDAY);
    for (const { value, label } of DAILY_INTERVAL_OPTIONS) {
      expect(said({ unit: "day", every: value })).toBe(label);
    }
    for (const { value, label } of WEEKLY_INTERVAL_OPTIONS) {
      expect(said({ unit: "week", every: value })).toBe(`${label}, utorkom`);
    }
    for (const { value, label } of MONTHLY_INTERVAL_OPTIONS) {
      expect(said({ unit: "month", every: value })).toBe(label);
    }
    expect(
      said({ unit: "week", every: 2, weekdays: ["wednesday", "monday"], until: "2026-12-31" }),
    ).toBe("svake 2 nedelje, ponedeljkom i sredom, do 31. decembra 2026.");
  });
});
