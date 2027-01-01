import { describe, expect, it } from "vitest";

import type { ActivityRow, ScheduleRuleRow, ShiftAnchorRow } from "../agenda.ts";
import { convertToRsd } from "../money.ts";
import type { Today } from "./dates.ts";
import type { Named } from "./names.ts";
import type { ListRow } from "./reads.ts";
import {
  type AddEventArgs,
  addEventResult,
  addExpenseResult,
  addTasksResult,
  assertEventId,
  cancelEventResult,
  cancelTerminResult,
  expenseColumns,
  findTermin,
  moveEventResult,
  moveTerminResult,
  type OverrideValues,
  parseMoveTo,
  planCancelEvent,
  planCancelTermin,
  planMoveEvent,
  planMoveTermin,
  planRestoreEvent,
  prepareAddEvent,
  prepareAddExpense,
  prepareAddTasks,
  resolveTaskList,
  restoreEventResult,
  shiftedEndDate,
  type StoredEvent,
  type TaskItemArgs,
  type TerminSetup,
} from "./writes.ts";
import { eventWhen, srDate } from "./serbian.ts";
import { shiftedEventEndDate } from "@/utils/event";
import {
  emptyTaskDraft,
  privateDraftDefaults,
  type TaskDraft,
  taskDraftToCreateInput,
} from "@/components/tasks/taskDraft";

const APP = "https://pajcho.github.io/family-assistant-react";
const TODAY = "2026-12-20"; // a Sunday

const NIKOLA = { id: "11111111-1111-4111-8111-111111111111", name: "Nikola" };
const JELENA = { id: "22222222-2222-4222-8222-222222222222", name: "Jelena" };
const LUCA = { id: "33333333-3333-4333-8333-333333333333", name: "Luca" };
const BIANCA = { id: "44444444-4444-4444-8444-444444444444", name: "Bianca" };
const MEMBERS = [NIKOLA, JELENA, LUCA, BIANCA];

/** TODAY at 10:00. */
const NOW: Today = { date: TODAY, weekday: "Sunday", time: "10:00", time_zone: "Europe/Belgrade" };
const prepareEvent = (args: AddEventArgs, members: Named[]) => prepareAddEvent(args, members, NOW);
const prepareTasks = (input: Omit<Parameters<typeof prepareAddTasks>[0], "now">) =>
  prepareAddTasks({ ...input, now: NOW });
/** The result with the new rows' ids: "t0", "t1"... in the order of the items. */
const tasksResult = (input: Omit<Parameters<typeof addTasksResult>[0], "taskIds">) =>
  addTasksResult({ ...input, taskIds: input.tasks.map((_, i) => `t${i}`) });

describe("Serbian dates", () => {
  it("says the weekday and the month in the genitive, and the year only when it differs", () => {
    expect(srDate("2026-12-22", TODAY)).toBe("utorak 22. decembra");
    expect(srDate("2027-01-05", TODAY)).toBe("utorak 5. januara 2027.");
    expect(srDate("2027-01-05")).toBe("utorak 5. januara");
  });

  it("says an event's time, or its span over several days", () => {
    const day = { date: "2026-12-20", end_date: null };
    expect(eventWhen({ ...day, start_time: "14:00:00", end_time: "17:00:00" }, TODAY)).toBe(
      "nedelja 20. decembra, 14:00-17:00",
    );
    expect(eventWhen({ ...day, start_time: null, end_time: null }, TODAY)).toBe(
      "nedelja 20. decembra, ceo dan",
    );
    expect(eventWhen({ ...day, start_time: "09:00", end_time: null }, TODAY)).toBe(
      "nedelja 20. decembra, od 09:00",
    );
    expect(
      eventWhen(
        { date: "2026-12-26", end_date: "2026-12-28", start_time: "10:00", end_time: null },
        TODAY,
      ),
    ).toBe("od subote 26. decembra u 10:00 do ponedeljka 28. decembra");
  });
});

describe("a date in another year, which ends with its own period", () => {
  it("drops it before another mark", () => {
    const event = prepareEvent({ title: "Ručak", date: "2027-01-03", start_time: "13:00" }, []);
    expect(
      addEventResult({
        ...event,
        eventId: "e1",
        participantsSaved: true,
        today: TODAY,
        appUrl: APP,
      }).done,
    ).toContain('„Ručak", nedelja 3. januara 2027, od 13:00.');
  });

  it("gets no second one", () => {
    const event: StoredEvent = {
      id: "e1",
      name: "Zimovanje",
      date: "2026-12-30",
      end_date: "2027-01-03",
      start_time: null,
      end_time: null,
      canceled_at: null,
    };
    const when = "od srede 30. decembra do nedelje 3. januara 2027.";
    const at = { today: TODAY, appUrl: APP };
    expect(restoreEventResult({ event, ...at }).done).toBe(
      `Vraćen događaj „Zimovanje", ${when} Više nije otkazan.`,
    );
    expect(cancelEventResult({ event, reason: null, ...at }).done).toContain(`${when} Ostaje`);
    const planned = prepareEvent(
      { title: "Zimovanje", date: "2026-12-30", end_date: "2027-01-03" },
      [],
    );
    const added = { ...planned, eventId: "e1", participantsSaved: true, ...at };
    expect(addEventResult(added).done).toBe(
      `Dodat događaj „Zimovanje", ${when} Ostali članovi dobijaju obaveštenje.`,
    );
  });
});

describe("add_event", () => {
  it("writes the event and answers as in the plan", () => {
    const { event, participants } = prepareEvent(
      {
        title: " Rođendan kod Anje ",
        date: "2026-12-20",
        start_time: "14:00",
        end_time: "17:00",
        participants: ["bianca", BIANCA.id],
      },
      MEMBERS,
    );
    expect(event).toEqual({
      name: "Rođendan kod Anje",
      date: "2026-12-20",
      end_date: null,
      start_time: "14:00",
      end_time: "17:00",
      notes: null,
      remind_minutes_before: null,
    });
    expect(participants).toEqual([BIANCA]);

    const result = addEventResult({
      event,
      eventId: "0fc8faae-fed7-408b-8112-e8e27c291ebf",
      participants,
      participantsSaved: true,
      reminder: null,
      today: TODAY,
      appUrl: APP,
    });
    expect(result).toEqual({
      done: 'Dodat događaj „Rođendan kod Anje", nedelja 20. decembra, 14:00-17:00. Učesnici: Bianca. Ostali članovi dobijaju obaveštenje.',
      fix_in_app: `${APP}/calendar?day=2026-12-20`,
      event_id: "0fc8faae-fed7-408b-8112-e8e27c291ebf",
    });
  });

  it("says what was saved when the participants were not", () => {
    const { event } = prepareEvent({ title: "Bazen", date: "2026-12-22" }, MEMBERS);
    const { done } = addEventResult({
      event,
      eventId: "e",
      participants: [LUCA, BIANCA],
      participantsSaved: false,
      reminder: null,
      today: TODAY,
      appUrl: APP,
    });
    expect(done).toBe(
      'Dodat događaj „Bazen", utorak 22. decembra, ceo dan. Učesnici (Luca, Bianca) nisu sačuvani: dodaj ih u aplikaciji. Ostali članovi dobijaju obaveštenje.',
    );
  });

  it("keeps end_date only for a span, and refuses what the app form would not write", () => {
    const same = prepareEvent({ title: "X", date: "2026-12-22", end_date: "2026-12-22" }, []);
    expect(same.event.end_date).toBeNull();
    const span = prepareEvent(
      {
        title: "X",
        date: "2026-12-22",
        end_date: "2026-12-24",
        start_time: "18:00",
        end_time: "10:00",
      },
      [],
    );
    expect(span.event).toMatchObject({
      end_date: "2026-12-24",
      start_time: "18:00",
      end_time: "10:00",
    });

    expect(() => prepareEvent({ title: "  ", date: "2026-12-22" }, [])).toThrow("title is empty.");
    expect(() =>
      prepareEvent({ title: "X", date: "2026-12-22", end_date: "2026-12-21" }, []),
    ).toThrow("is before date");
    expect(() => prepareEvent({ title: "X", date: "2026-12-22", end_time: "10:00" }, [])).toThrow(
      "end_time needs start_time.",
    );
    expect(() =>
      prepareEvent({ title: "X", date: "2026-12-22", start_time: "22:00", end_time: "02:00" }, []),
    ).toThrow("set end_date to the next day");
    expect(() => prepareEvent({ title: "X", date: "2026-12-22", start_time: "25:00" }, [])).toThrow(
      'start_time: "25:00" is not a time.',
    );
    expect(() =>
      prepareEvent({ title: "X", date: "2026-12-22", participants: ["Lu"] }, MEMBERS),
    ).toThrow('No member called "Lu". Members: Nikola, Jelena, Luca, Bianca.');
  });

  it("sets a reminder, says when it goes out, and refuses one that has passed", () => {
    const { event, reminder } = prepareEvent(
      { title: "Zubar", date: "2026-12-22", start_time: "09:00", remind_minutes_before: 30 },
      [],
    );
    expect(event.remind_minutes_before).toBe(30);
    const { done } = addEventResult({
      event,
      eventId: "e",
      participants: [],
      participantsSaved: true,
      reminder,
      today: TODAY,
      appUrl: APP,
    });
    expect(done).toBe(
      'Dodat događaj „Zubar", utorak 22. decembra, od 09:00. Ima podsetnik u 08:30. Podsetnik važi za sve članove kojima su obaveštenja uključena. Ostali članovi dobijaju obaveštenje.',
    );
    expect(() =>
      prepareEvent(
        { title: "Zubar", date: TODAY, start_time: "10:15", remind_minutes_before: 30 },
        [],
      ),
    ).toThrow('„Zubar": podsetnik u 09:45 ne bi stigao, jer je to vreme već prošlo.');
  });

  it("warns when the whole event is in the past", () => {
    const { event } = prepareEvent({ title: "Ručak", date: "2026-12-19" }, []);
    const { done } = addEventResult({
      event,
      eventId: "e",
      participants: [],
      participantsSaved: true,
      reminder: null,
      today: TODAY,
      appUrl: APP,
    });
    expect(done).toContain("Pažnja: datum je u prošlosti.");
  });
});

const SHOPPING: ListRow = {
  id: "e085952f-3c31-4076-a5e2-486cf4513f57",
  name: "Kupovina",
  scope: "family",
  owner_id: JELENA.id,
  smart_sort_enabled: true,
};

describe("add_tasks", () => {
  it("adds to a list at its end, with the list's scope left to the trigger", () => {
    const tasks = prepareTasks({
      items: [{ title: "Mleko" }, { title: "Jaja" }],
      list: SHOPPING,
      callerId: NIKOLA.id,
      members: MEMBERS,
      maxSortOrder: 7,
    });
    expect(tasks.map((t) => t.row.sort_order)).toEqual([8, 9]);
    expect(tasks[0].row).not.toHaveProperty("scope");
    expect(tasks[0].row.list_id).toBe(SHOPPING.id);
    expect(
      tasksResult({
        list: SHOPPING,
        tasks,
        assigneesSaved: true,
        callerId: NIKOLA.id,
        today: TODAY,
        appUrl: APP,
      }),
    ).toEqual({
      done: 'Dodato u listu „Kupovina": Mleko; Jaja.',
      fix_in_app: `${APP}/tasks/${SHOPPING.id}`,
      tasks: [
        { task_id: "t0", title: "Mleko" },
        { task_id: "t1", title: "Jaja" },
      ],
    });
  });

  it("saves a description and says it, cut when it is long", () => {
    const tasks = prepareTasks({
      items: [
        { title: "Bojler", description: " Curi.\n- model Tiki ", due_date: "2026-12-21" },
        { title: "Filter\nza vodu", description: " " },
        { title: "Krečenje", description: "š".repeat(201) },
      ],
      list: SHOPPING,
      callerId: NIKOLA.id,
      members: MEMBERS,
      maxSortOrder: 0,
    });
    expect(tasks.map((t) => t.row.description)).toEqual([
      "Curi.\n- model Tiki",
      null,
      "š".repeat(201),
    ]);
    const said = { list: SHOPPING, tasks, assigneesSaved: true, callerId: NIKOLA.id };
    expect(tasksResult({ ...said, today: TODAY, appUrl: APP }).done).toContain(
      `Bojler (rok: ponedeljak 21. decembra), opis „Curi. - model Tiki"; Filter za vodu; Krečenje, opis „${"š".repeat(200)}...".`,
    );
  });

  it("keeps a task with no list private to its author, as the app does", () => {
    const tasks = prepareTasks({
      items: [{ title: "Platiti račun za struju", due_date: "2026-12-21" }],
      list: null,
      callerId: NIKOLA.id,
      members: MEMBERS,
      maxSortOrder: 0,
    });
    expect(tasks[0]).toMatchObject({ scope: "personal", assignees: [NIKOLA] });
    expect(tasks[0].row.scope).toBe("personal");
    expect(
      tasksResult({
        list: null,
        tasks,
        assigneesSaved: true,
        callerId: NIKOLA.id,
        today: TODAY,
        appUrl: APP,
      }),
    ).toEqual({
      done: "Dodato u Inbox: Platiti račun za struju (rok: ponedeljak 21. decembra) [Nikola]. Vidiš ga samo ti.",
      fix_in_app: `${APP}/tasks/inbox`,
      tasks: [{ task_id: "t0", title: "Platiti račun za struju" }],
    });
  });

  it("shows a task with no list to the family once someone else is assigned", () => {
    const tasks = prepareTasks({
      items: [{ title: "Zakazati servis bojlera", due_date: "2026-12-25", assignees: ["Jelena"] }],
      list: null,
      callerId: NIKOLA.id,
      members: MEMBERS,
      maxSortOrder: 3,
    });
    expect(tasks[0]).toMatchObject({ scope: "family", assignees: [JELENA] });
    expect(
      tasksResult({
        list: null,
        tasks,
        assigneesSaved: true,
        callerId: NIKOLA.id,
        today: TODAY,
        appUrl: APP,
      }).done,
    ).toBe(
      "Dodato u Inbox: Zakazati servis bojlera (rok: petak 25. decembra) [Jelena]. Vidi ga cela porodica. Obaveštenje dobija Jelena.",
    );
  });

  it("says who gets the push, and what was not saved", () => {
    const tasks = prepareTasks({
      items: [
        { title: "Ja", due_date: "2026-12-21", due_time: "9:30" },
        { title: "Svi", due_date: "2026-12-22", assignees: ["Luca", "Nikola"] },
        { title: "Bez roka", assignees: ["Luca"] },
      ],
      list: null,
      callerId: NIKOLA.id,
      members: MEMBERS,
      maxSortOrder: 0,
    });
    expect(tasks[0].row.due_time).toBe("09:30");
    expect(
      tasksResult({
        list: null,
        tasks,
        assigneesSaved: false,
        callerId: NIKOLA.id,
        today: TODAY,
        appUrl: APP,
      }).done,
    ).toBe(
      "Dodato u Inbox: Ja (rok: ponedeljak 21. decembra u 09:30); Svi (rok: utorak 22. decembra); Bez roka. Zadaci dodeljeni samo tebi su privatni. Osobe (Nikola, Luca) nisu dodeljene: dodeli ih u aplikaciji. Ostali članovi dobijaju obaveštenje.",
    );
  });

  it("names who gets the push: the assignees with a due date, never the caller", () => {
    const plan = (items: { title: string; due_date?: string; assignees?: string[] }[]) =>
      prepareTasks({
        items,
        list: SHOPPING,
        callerId: NIKOLA.id,
        members: MEMBERS,
        maxSortOrder: 0,
      });
    const done = (items: Parameters<typeof plan>[0]) =>
      tasksResult({
        list: SHOPPING,
        tasks: plan(items),
        assigneesSaved: true,
        callerId: NIKOLA.id,
        today: TODAY,
        appUrl: APP,
      }).done;
    expect(
      done([
        { title: "Kupiti kartu", due_date: "2026-12-22", assignees: ["Luca", "Nikola"] },
        { title: "Kupiti cveće", due_date: "2026-12-23", assignees: ["Bianca"] },
        { title: "Kupiti hleb", assignees: ["Jelena"] },
      ]),
    ).toContain(". Obaveštenje dobijaju Luca i Bianca.");
    expect(done([{ title: "Kupiti kartu", due_date: "2026-12-22", assignees: ["Nikola"] }])).toBe(
      'Dodato u listu „Kupovina": Kupiti kartu (rok: utorak 22. decembra) [Nikola].',
    );
    expect(done([{ title: "Kupiti kartu", due_date: "2026-12-22" }])).toContain(
      "Ostali članovi dobijaju obaveštenje.",
    );
  });

  it("refuses items the app would not write", () => {
    const base = { list: null, callerId: NIKOLA.id, members: MEMBERS, maxSortOrder: 0 };
    expect(() => prepareTasks({ ...base, items: [] })).toThrow("items is empty");
    expect(() =>
      prepareTasks({ ...base, items: Array.from({ length: 51 }, () => ({ title: "x" })) }),
    ).toThrow("At most 50 items per call; this call has 51.");
    expect(() => prepareTasks({ ...base, items: [{ title: "x", due_time: "10:00" }] })).toThrow(
      "items[0].due_time needs due_date.",
    );
  });

  it("says the reminder, and how a task repeats and when it really starts", () => {
    const tasks = prepareTasks({
      items: [
        { title: "Zvati majstora", due_date: TODAY, due_time: "17:00", remind_minutes_before: 0 },
        // 22 December is a Tuesday, so the first Monday is the 28th.
        {
          title: "Izbaciti smeće",
          due_date: "2026-12-22",
          due_time: "19:00",
          remind_minutes_before: 15,
          repeat: { unit: "week", weekdays: ["monday"] },
          assignees: ["Luca", "Bianca"],
          each_does_own: true,
        },
      ],
      list: null,
      callerId: NIKOLA.id,
      members: MEMBERS,
      maxSortOrder: 0,
    });
    expect(tasks[1].row).toMatchObject({
      due_date: "2026-12-22",
      recurrence_period: "weekly",
      recurrence_weekdays: [0],
      completion_mode: "per_assignee",
    });
    expect(
      tasksResult({
        list: null,
        tasks,
        assigneesSaved: true,
        callerId: NIKOLA.id,
        today: TODAY,
        appUrl: APP,
      }),
    ).toEqual({
      done: "Dodato u Inbox: Zvati majstora (rok: nedelja 20. decembra u 17:00, podsetnik u 17:00) [Nikola]; Izbaciti smeće (svake nedelje, ponedeljkom, prvi put u ponedeljak 28. decembra u 19:00, podsetnik 15 minuta ranije) [Luca, Bianca, svako svoje]. Zadaci dodeljeni samo tebi su privatni. Podsetnici za privatne zadatke važe samo za tebe, a za ostale za sve članove, ako su obaveštenja uključena. Obaveštenje dobijaju Luca i Bianca.",
      fix_in_app: `${APP}/tasks/inbox`,
      tasks: [
        { task_id: "t0", title: "Zvati majstora" },
        { task_id: "t1", title: "Izbaciti smeće", repeat_date: "2026-12-28" },
      ],
    });
  });

  it("refuses a reminder that has passed, unless a later repeat still has one", () => {
    const base = { list: SHOPPING, callerId: NIKOLA.id, members: MEMBERS, maxSortOrder: 0 };
    const late = { title: "Lek", due_date: TODAY, due_time: "09:00", remind_minutes_before: 0 };
    expect(() => prepareTasks({ ...base, items: [late] })).toThrow(
      '„Lek": podsetnik u 09:00 ne bi stigao, jer je to vreme već prošlo.',
    );
    const tasks = prepareTasks({ ...base, items: [{ ...late, repeat: { unit: "day" } }] });
    const { done } = tasksResult({
      list: SHOPPING,
      tasks,
      assigneesSaved: true,
      callerId: NIKOLA.id,
      today: TODAY,
      appUrl: APP,
    });
    expect(done).toContain(
      "Lek (svaki dan, prvi put u nedelju 20. decembra u 09:00, podsetnik u to vreme, prvi u ponedeljak 21. decembra u 09:00)",
    );
    expect(() =>
      prepareTasks({ ...base, items: [{ ...late, repeat: { unit: "day", until: TODAY } }] }),
    ).toThrow("ne bi stigao, jer je njegovo vreme prošlo za sva ponavljanja.");
    expect(() => prepareTasks({ ...base, items: [{ title: "Lek", each_does_own: true }] })).toThrow(
      "items[0].each_does_own needs a repeat and two or more assignees.",
    );
  });

  it("gives nobody else a task in a private list, as in the app", () => {
    const mine: ListRow = { ...SHOPPING, name: "Moje", scope: "personal", owner_id: NIKOLA.id };
    const add = (assignees: string[]) =>
      prepareTasks({
        items: [{ title: "Poklon", assignees }],
        list: mine,
        callerId: NIKOLA.id,
        members: MEMBERS,
        maxSortOrder: 0,
      });
    expect(add(["Nikola"])[0].assignees).toEqual([NIKOLA]);
    expect(() => add(["Nikola", "Jelena"])).toThrow(
      'Only you see the list "Moje", so items[0] cannot be given to Jelena.',
    );
  });

  it("points out a due date that has passed", () => {
    const base = { list: SHOPPING, callerId: NIKOLA.id };
    const done = (items: TaskItemArgs[]) =>
      tasksResult({
        ...base,
        tasks: prepareTasks({ ...base, items, members: MEMBERS, maxSortOrder: 0 }),
        assigneesSaved: true,
        today: TODAY,
        appUrl: APP,
      }).done;
    const late = { title: "Struja", due_date: "2026-12-18" };
    expect(done([late])).toContain(" Pažnja: datum je u prošlosti. ");
    expect(done([late, { title: "Voda", due_date: TODAY }])).toContain(
      " Pažnja, datum je u prošlosti za: Struja. ",
    );
    expect(done([{ title: "Voda", due_date: TODAY }])).not.toContain("Pažnja");
  });

  it("finds a list only among the lists the member can see", () => {
    const mine: ListRow = {
      ...SHOPPING,
      id: "l2",
      name: "Moje",
      scope: "personal",
      owner_id: NIKOLA.id,
    };
    const hers: ListRow = {
      ...SHOPPING,
      id: "l3",
      name: "Njene",
      scope: "personal",
      owner_id: JELENA.id,
    };
    const lists = [SHOPPING, mine, hers];
    expect(resolveTaskList(lists, "kupovina", NIKOLA.id)).toBe(SHOPPING);
    expect(resolveTaskList(lists, "Moje", NIKOLA.id)).toBe(mine);
    expect(() => resolveTaskList(lists, "Njene", NIKOLA.id)).toThrow("Lists: Kupovina, Moje.");
  });

  it("writes the columns the app's task form writes for the same draft", () => {
    // taskDraftToCreateInput is what the app sends to useCreateTask, which adds
    // list_id, sort_order and description: null around it.
    const cases: { item: TaskItemArgs; list: ListRow | null; form?: Partial<TaskDraft> }[] = [
      { item: { title: "Mleko" }, list: SHOPPING },
      { item: { title: "Struja", due_date: "2026-12-21", due_time: "09:00" }, list: null },
      { item: { title: "Bojler", due_date: "2026-12-25", assignees: ["Jelena"] }, list: null },
      {
        item: { title: "Voda", due_date: "2026-12-25", remind_days_before: 1 },
        list: null,
        form: { remindDaysBefore: 1 },
      },
      {
        item: {
          title: "Smeće",
          due_date: "2026-12-21",
          due_time: "19:00",
          remind_minutes_before: 15,
          repeat: { unit: "week", every: 2, weekdays: ["monday"], until: "2027-06-30" },
          assignees: ["Luca", "Bianca"],
          each_does_own: true,
        },
        list: null,
        form: {
          remindMinutesBefore: 15,
          recurrencePeriod: "weekly",
          recurrenceInterval: 2,
          recurrenceWeekdays: [0],
          recurrenceUntil: "2027-06-30",
          completionMode: "per_assignee",
        },
      },
    ];
    for (const { item, list, form } of cases) {
      const [task] = prepareTasks({
        items: [item],
        list,
        callerId: NIKOLA.id,
        members: MEMBERS,
        maxSortOrder: 0,
      });
      const draft = emptyTaskDraft({
        ...(list ? {} : privateDraftDefaults(NIKOLA.id)),
        name: item.title,
        dueDate: item.due_date ?? null,
        dueTime: item.due_time ?? null,
        ...form,
        ...(task.scope === "family" && !list
          ? { onlyMe: false, assigneeIds: task.assignees.map((a) => a.id) }
          : {}),
      });
      const { assigneeIds, ...app } = taskDraftToCreateInput(draft, list?.id ?? null);
      const { sort_order: _order, description: _description, ...ours } = task.row;
      expect(ours).toEqual(app);
      expect(task.assignees.map((a) => a.id)).toEqual(assigneeIds);
    }
  });
});

const RESTAURANTS = { id: "c1", name: "Restorani i dostava" };

it("saves a title and the note of an event or an expense on one line, as their fields in the app do", () => {
  const note = "Poneti:\n- knjižicu\n- vodu\n";
  const line = "Poneti: - knjižicu - vodu";
  const title = "Zubar\nza Vuka";
  const { event } = prepareEvent({ title, date: TODAY, note }, []);
  expect(event).toMatchObject({ name: "Zubar za Vuka", notes: line });
  const ctx = { categories: [RESTAURANTS], members: MEMBERS, today: TODAY };
  const expense = { amount: 100, spent_on: TODAY, category: RESTAURANTS.id, note };
  expect(prepareAddExpense(expense, ctx).note).toBe(line);
});

describe("add_expense", () => {
  it("writes an RSD expense and answers as in the plan", () => {
    const planned = prepareAddExpense(
      { amount: 3200, spent_on: "2026-12-19", category: "restorani i dostava", note: "Pica" },
      { categories: [RESTAURANTS], members: MEMBERS, today: TODAY },
    );
    const columns = expenseColumns(planned, null);
    expect(columns).toEqual({
      amount: 3200,
      spent_on: "2026-12-19",
      category_id: "c1",
      person_id: null,
      note: "Pica",
      currency: "RSD",
      original_amount: null,
      exchange_rate: null,
      source: "manual",
    });
    expect(
      addExpenseResult({ planned, columns, expenseId: "e1", today: TODAY, appUrl: APP }),
    ).toEqual({
      done: 'Dodat trošak 3200 RSD, kategorija Restorani i dostava, subota 19. decembra, „Pica". Može da se ispravi i ovde, a briše se u aplikaciji.',
      fix_in_app: `${APP}/money?tab=expenses`,
      expense_id: "e1",
    });
  });

  it("converts a foreign amount at the day's rate and freezes the rate", () => {
    const planned = prepareAddExpense(
      { amount: 50, currency: "EUR", category: "c1", person: "Jelena" },
      { categories: [RESTAURANTS], members: MEMBERS, today: TODAY },
    );
    expect(planned.spentOn).toBe(TODAY);
    const columns = expenseColumns(planned, 117.3751);
    expect(columns).toMatchObject({
      amount: convertToRsd(50, 117.3751),
      currency: "EUR",
      original_amount: 50,
      exchange_rate: 117.3751,
      person_id: JELENA.id,
    });
    expect(columns.amount).toBe(5868.76);
    expect(
      addExpenseResult({ planned, columns, expenseId: "e1", today: TODAY, appUrl: APP }).done,
    ).toBe(
      "Dodat trošak 50 EUR (5868,76 RSD po kursu 117,3751), kategorija Restorani i dostava, nedelja 20. decembra, Jelena. Može da se ispravi i ovde, a briše se u aplikaciji.",
    );
  });

  it("refuses what is not money already spent, or a category the family does not have", () => {
    const ctx = { categories: [RESTAURANTS], members: MEMBERS, today: TODAY };
    expect(() => prepareAddExpense({ amount: 0, category: "c1" }, ctx)).toThrow(
      "amount must be more than 0.",
    );
    expect(() => prepareAddExpense({ amount: 0.001, category: "c1" }, ctx)).toThrow(
      "amount must be more than 0.",
    );
    expect(() =>
      prepareAddExpense({ amount: 10, category: "c1", spent_on: "2026-12-21" }, ctx),
    ).toThrow("spent_on is in the future.");
    expect(() => prepareAddExpense({ amount: 10, category: "Hrana" }, ctx)).toThrow(
      'No category called "Hrana". Categories: Restorani i dostava.',
    );
    const huge = prepareAddExpense({ amount: 1e9, currency: "EUR", category: "c1" }, ctx);
    expect(() => expenseColumns(huge, 117)).toThrow("amount is too large.");
  });
});

const EVENT: StoredEvent = {
  id: "c0a17be8-77fe-40b4-8bdd-766122718db8",
  name: "Roditeljski sastanak",
  date: "2026-12-24",
  end_date: null,
  start_time: "18:00:00",
  end_time: "19:00:00",
  canceled_at: null,
};

describe("move_event", () => {
  it("moves the day and keeps the times, as in the plan", () => {
    const move = planMoveEvent(EVENT, { new_date: "2026-12-25" });
    expect(move).toEqual({
      date: "2026-12-25",
      end_date: null,
      start_time: "18:00",
      end_time: "19:00",
      reschedule_reason: null,
    });
    expect(moveEventResult({ before: EVENT, move, today: TODAY, appUrl: APP })).toEqual({
      done: 'Pomeren događaj „Roditeljski sastanak": bilo je četvrtak 24. decembra, 18:00-19:00, sada je petak 25. decembra, 18:00-19:00.',
      fix_in_app: `${APP}/calendar?day=2026-12-25`,
      event_id: EVENT.id,
    });
  });

  it("keeps the length for a new start, past midnight included", () => {
    expect(planMoveEvent(EVENT, { new_start_time: "17:30", reason: "Gužva." })).toMatchObject({
      start_time: "17:30",
      end_time: "18:30",
      reschedule_reason: "Gužva.",
    });
    const party = { ...EVENT, start_time: "22:00:00", end_time: "02:00:00" };
    expect(planMoveEvent(party, { new_start_time: "21:00" })).toMatchObject({
      start_time: "21:00",
      end_time: "01:00",
    });
  });

  it("keeps the days of an event over several days", () => {
    const trip = { ...EVENT, date: "2026-12-26", end_date: "2026-12-28", end_time: "12:00:00" };
    const move = planMoveEvent(trip, { new_date: "2027-01-02", new_start_time: "08:00" });
    expect(move).toMatchObject({
      date: "2027-01-02",
      end_date: "2027-01-04",
      start_time: "08:00",
      end_time: "12:00",
    });
  });

  it("refuses a cancelled event in Serbian, and a move with nowhere to go in English", () => {
    expect(() =>
      planMoveEvent({ ...EVENT, canceled_at: "2026-12-19T10:00:00Z" }, { new_date: "2026-12-25" }),
    ).toThrow(
      'Događaj „Roditeljski sastanak" je otkazan, pa ne može da se pomeri. Prvo ga vrati, pa ga pomeri. Ništa nije promenjeno.',
    );
    expect(() => planMoveEvent(EVENT, { reason: "ne znam" })).toThrow(
      "A move needs new_date or a new time. If the member did not say when, ask; if they do not know yet, cancel the event with the reason instead.",
    );
    expect(() => planMoveEvent(EVENT, { new_end_time: "17:00" })).toThrow(
      "new_end_time must be after the start time.",
    );
    const allDay = { ...EVENT, start_time: null, end_time: null };
    expect(() => planMoveEvent(allDay, { new_end_time: "17:00" })).toThrow(
      "new_end_time needs a start time",
    );
  });

  it("shifts a span's last day as the app's reschedule does", () => {
    const spans = [
      { date: "2026-12-24", end_date: null },
      { date: "2026-12-24", end_date: "2026-12-24" },
      { date: "2026-12-30", end_date: "2027-01-02" },
      { date: "2027-02-27", end_date: "2027-03-01" },
      { date: "2026-03-28", end_date: "2026-03-30" },
    ];
    const targets = ["2026-12-31", "2027-02-27", "2028-02-28", "2026-10-24", "2026-03-29"];
    for (const span of spans) {
      for (const target of targets) {
        expect(shiftedEndDate({ ...span, start_time: null, end_time: null }, target)).toBe(
          shiftedEventEndDate(span, target),
        );
      }
    }
  });
});

describe("cancel_event and restore_event", () => {
  const lunch: StoredEvent = {
    id: "603185cd-e99f-40e7-a62a-f74a6b086f00",
    name: "Ručak kod bake Đurđe",
    date: "2026-12-20",
    end_date: null,
    start_time: "12:00:00",
    end_time: "14:00:00",
    canceled_at: null,
  };

  it("cancels with the reason, as in the plan", () => {
    const now = new Date("2026-12-20T08:00:00Z");
    expect(planCancelEvent(lunch, " bolesni smo ", now)).toEqual({
      canceled_at: "2026-12-20T08:00:00.000Z",
      cancel_reason: "bolesni smo",
    });
    expect(
      cancelEventResult({ event: lunch, reason: "bolesni smo", today: TODAY, appUrl: APP }),
    ).toEqual({
      done: 'Otkazan događaj „Ručak kod bake Đurđe", nedelja 20. decembra, 12:00-14:00. Ostaje u kalendaru kao otkazan i može da se vrati. Razlog: bolesni smo.',
      fix_in_app: `${APP}/events`,
      event_id: lunch.id,
    });
    expect(() => planCancelEvent({ ...lunch, canceled_at: "x" }, undefined, now)).toThrow(
      'Događaj „Ručak kod bake Đurđe" je već otkazan. Ništa nije promenjeno.',
    );
  });

  it("restores only a cancelled event, as in the plan", () => {
    const choirs: StoredEvent = {
      id: "06f6640a-28e4-4c93-b109-9a1d818ef88b",
      name: "Takmičenje horova",
      date: "2026-12-26",
      end_date: null,
      start_time: "09:00:00",
      end_time: "13:00:00",
      canceled_at: "2026-12-19T10:00:00Z",
    };
    expect(planRestoreEvent(choirs)).toEqual({ canceled_at: null, cancel_reason: null });
    expect(restoreEventResult({ event: choirs, today: TODAY, appUrl: APP }).done).toBe(
      'Vraćen događaj „Takmičenje horova", subota 26. decembra, 09:00-13:00. Više nije otkazan.',
    );
    expect(() => planRestoreEvent({ ...choirs, canceled_at: null })).toThrow(
      'Događaj „Takmičenje horova" nije otkazan. Ništa nije promenjeno.',
    );
  });

  it("refuses a made-up event id before asking the database", () => {
    expect(assertEventId(` ${EVENT.id} `)).toBe(EVENT.id);
    expect(() => assertEventId("rodjendan-ane")).toThrow('No event with id "rodjendan-ane".');
  });
});

// ──── Termins ────

function activity(overrides: Partial<ActivityRow> = {}): ActivityRow {
  return {
    id: "a1",
    family_id: "f1",
    name: "Hor",
    active_from: null,
    active_to: null,
    is_paused: false,
    remind_minutes_before: null,
    created_at: "2026-09-01T10:00:00Z",
    ...overrides,
  };
}

function rule(overrides: Partial<ScheduleRuleRow> = {}): ScheduleRuleRow {
  return {
    id: "b63098cf-60ac-41c1-b276-f6cbeee2dc44",
    activity_id: "a1",
    day_of_week: 6, // Sunday
    start_time: "10:00:00",
    end_time: "11:30:00",
    week_pattern: "every",
    recurrence_interval_weeks: 1,
    ...overrides,
  };
}

function setup(overrides: Partial<TerminSetup> = {}): TerminSetup {
  return {
    activity: activity(),
    rules: [rule()],
    attendees: [LUCA, BIANCA],
    person: LUCA,
    anchor: undefined,
    today: TODAY,
    ...overrides,
  };
}

describe("finding a termin", () => {
  it("finds the rule that puts it on the day", () => {
    expect(findTermin(setup(), { date: "2026-12-20" }).id).toBe(rule().id);
  });

  it("refuses in the other shift week, with the reason and the next termins, as in the plan", () => {
    const english = setup({
      activity: activity({ name: "Engleski" }),
      rules: [
        rule({ day_of_week: 1, start_time: "09:00:00", end_time: "10:00:00", week_pattern: "A" }),
      ],
      person: BIANCA,
      // Morning shift in the week of Dec 28, alternating every week.
      anchor: {
        person_id: BIANCA.id,
        anchor_week_start: "2026-12-28",
        anchor_shift: "morning",
        flip_interval_weeks: 1,
        is_alternating: true,
      } satisfies ShiftAnchorRow,
    });
    expect(() => findTermin(english, { date: "2026-12-22" })).toThrow(
      "Nema termina: Engleski - Bianca, utorak 22. decembra. Te nedelje Bianca ide u drugu smenu, pa engleski nije na rasporedu. Sledeći termini: utorak 29. decembra 09:00-10:00, utorak 12. januara 09:00-10:00. Ništa nije promenjeno.",
    );
    expect(() => findTermin({ ...english, anchor: undefined }, { date: "2026-12-22" })).toThrow(
      "Bianca nema podešenu smenu u školi, pa engleski nije na rasporedu. Sledećih termina nema u naredna četiri meseca.",
    );
  });

  it("says when the activity meets, when it is not that weekday", () => {
    const twice = setup({
      rules: [
        rule(),
        rule({ id: "r2", day_of_week: 2, start_time: "17:00:00", end_time: "18:30:00" }),
      ],
    });
    expect(() => findTermin(twice, { date: "2026-12-22" })).toThrow(
      "Nema termina: Hor - Luca, utorak 22. decembra. Hor je sredom 17:00-18:30 i nedeljom 10:00-11:30. Sledeći termini: sreda 23. decembra 17:00-18:30, nedelja 27. decembra 10:00-11:30.",
    );
  });

  it("says why for a paused activity, a season and an every-two-weeks gap", () => {
    expect(() =>
      findTermin(setup({ activity: activity({ is_paused: true }) }), { date: "2026-12-20" }),
    ).toThrow(
      "Aktivnost Hor je pauzirana. Sledećih termina nema u naredna četiri meseca. Ništa nije promenjeno.",
    );
    expect(() =>
      findTermin(
        setup({ activity: activity({ active_from: "2027-01-10", active_to: "2027-06-15" }) }),
        {
          date: "2026-12-20",
        },
      ),
    ).toThrow(
      "Hor tada nije u sezoni (od 10. januara 2027. do 15. juna 2027). Sledeći termini: nedelja 10. januara 10:00-11:30",
    );
    const biweekly = setup({
      activity: activity({ active_from: "2026-12-06" }),
      rules: [rule({ recurrence_interval_weeks: 2 })],
    });
    expect(findTermin(biweekly, { date: "2026-12-20" }).id).toBe(rule().id);
    expect(() => findTermin(biweekly, { date: "2026-12-27" })).toThrow(
      "Hor je svake druge nedelje, a ta nedelja nije na redu. Sledeći termini: nedelja 3. januara 10:00-11:30, nedelja 17. januara 10:00-11:30.",
    );
  });

  it("counts every-N weeks from the Belgrade day the activity was made, with no active_from", () => {
    // Made Monday 30 November at 00:30 in Belgrade, still Sunday 29 November in
    // UTC. The weeks of 30 November, 14 December... are on; in UTC they would
    // be those of 23 November, 7 December... This pins all three rule checks
    // (the finder, the refusal's reason and its next termins) to TIME_ZONE.
    const biweekly = setup({
      activity: activity({ created_at: "2026-11-29T23:30:00Z" }),
      rules: [rule({ recurrence_interval_weeks: 2 })],
    });
    expect(findTermin(biweekly, { date: "2026-12-20" }).id).toBe(rule().id);
    expect(() => findTermin(biweekly, { date: "2026-12-13" })).toThrow(
      "Hor je svake druge nedelje, a ta nedelja nije na redu. Sledeći termini: nedelja 20. decembra 10:00-11:30, nedelja 3. januara 10:00-11:30.",
    );
  });

  it("refuses a member who does not attend", () => {
    expect(() => findTermin(setup({ person: JELENA }), { date: "2026-12-20" })).toThrow(
      "Jelena ne ide na aktivnost Hor. Na nju idu: Luca, Bianca. Ništa nije promenjeno.",
    );
  });

  it("asks for start_time when the activity meets twice that day", () => {
    const twice = setup({
      rules: [rule({ id: "late", start_time: "17:00:00", end_time: "18:00:00" }), rule()],
    });
    expect(() => findTermin(twice, { date: "2026-12-20" })).toThrow(
      "Hor meets more than once on 2026-12-20: at 10:00, 17:00. Pass start_time to pick one.",
    );
    expect(findTermin(twice, { date: "2026-12-20", start_time: "17:00" }).id).toBe("late");
    expect(() => findTermin(twice, { date: "2026-12-20", start_time: "12:00" })).toThrow(
      "Hor starts at 10:00, 17:00 on 2026-12-20, not at 12:00.",
    );
  });
});

describe("cancel_termin and move_termin", () => {
  const terminDate = "2026-12-20";

  it("cancels with the reason, as in the plan", () => {
    const values = planCancelTermin("Pomeren zbog slave, novi termin još nije poznat.");
    expect(values).toEqual({
      action: "cancel",
      override_start_time: null,
      override_end_time: null,
      override_date: null,
      note: "Pomeren zbog slave, novi termin još nije poznat.",
    });
    expect(
      cancelTerminResult({
        setup: setup(),
        rule: rule(),
        date: terminDate,
        values,
        replaced: null,
        appUrl: APP,
      }),
    ).toEqual({
      done: "Otkazan termin: Hor - Luca, nedelja 20. decembra 10:00-11:30. Razlog: Pomeren zbog slave, novi termin još nije poznat. U redovan termin se vraća u aplikaciji.",
      fix_in_app: `${APP}/activities?day=2026-12-20`,
      termin: {
        activity: "Hor",
        person: "Luca",
        date: "2026-12-20",
        schedule_id: rule().id,
        person_id: LUCA.id,
      },
    });
  });

  it("moves over a cancel and names the change it replaced, as in the plan", () => {
    const to = parseMoveTo({ new_date: "2026-12-21", new_start_time: "17:00" }, "");
    // The cancel's note is no reason for the move, and it has no times to keep.
    const cancel = planCancelTermin("Pomeren zbog slave, novi termin još nije poznat.");
    const values = planMoveTermin(rule(), terminDate, to, undefined, cancel);
    expect(values).toEqual({
      action: "reschedule",
      override_start_time: "17:00",
      override_end_time: "18:30",
      override_date: "2026-12-21",
      note: null,
    });
    const result = moveTerminResult({
      setup: setup(),
      rule: rule(),
      date: terminDate,
      values,
      replaced: "cancel",
      appUrl: APP,
    });
    expect(result.done).toBe(
      "Pomeren termin: Hor - Luca, nedelja 20. decembra 10:00-11:30, sada je ponedeljak 21. decembra 17:00-18:30. (zamenjena ranija izmena: otkazano)",
    );
    expect(result.fix_in_app).toBe(`${APP}/calendar?day=2026-12-21`);
  });

  describe("over an earlier move", () => {
    // The termin as the app or an earlier call left it: Monday 17:00-19:00,
    // longer than its usual 90 minutes. Times come back from the database as HH:MM:SS.
    const earlier: OverrideValues = {
      action: "reschedule",
      override_start_time: "17:00:00",
      override_end_time: "19:00:00",
      override_date: "2026-12-21",
      note: "zbog slave",
    };

    it("keeps the moved day, the move's length and its note for a new time", () => {
      const to = parseMoveTo({ new_start_time: "18:00" }, "");
      const values = planMoveTermin(rule(), terminDate, to, undefined, earlier);
      expect(values).toEqual({
        action: "reschedule",
        override_start_time: "18:00",
        override_end_time: "20:00",
        override_date: "2026-12-21",
        note: "zbog slave",
      });
      expect(
        moveTerminResult({
          setup: setup(),
          rule: rule(),
          date: terminDate,
          values,
          replaced: "reschedule",
          appUrl: APP,
        }).done,
      ).toBe(
        "Pomeren termin: Hor - Luca, nedelja 20. decembra 10:00-11:30, sada je ponedeljak 21. decembra 18:00-20:00. Razlog: zbog slave. (zamenjena ranija izmena: pomereno)",
      );
    });

    it("keeps the moved times for a new day", () => {
      const to = parseMoveTo({ new_date: "2026-12-22" }, "");
      expect(planMoveTermin(rule(), terminDate, to, undefined, earlier)).toEqual({
        action: "reschedule",
        override_start_time: "17:00",
        override_end_time: "19:00",
        override_date: "2026-12-22",
        note: "zbog slave",
      });
    });

    it("takes a new reason over the old note", () => {
      const to = parseMoveTo({ new_start_time: "18:00" }, "");
      expect(planMoveTermin(rule(), terminDate, to, "trener kasni", earlier).note).toBe(
        "trener kasni",
      );
    });

    it("still leaves putting it back to the usual time to the app", () => {
      const to = parseMoveTo(
        { new_date: terminDate, new_start_time: "10:00", new_end_time: "11:30" },
        "",
      );
      expect(() => planMoveTermin(rule(), terminDate, to, undefined, earlier)).toThrow(
        "That is the termin's usual date and time, so there is nothing to move.",
      );
    });
  });

  it("writes both times always, and a date only when the day changes", () => {
    const later = planMoveTermin(
      rule(),
      terminDate,
      parseMoveTo({ new_end_time: "12:00" }, ""),
      "",
    );
    expect(later).toMatchObject({
      override_start_time: "10:00",
      override_end_time: "12:00",
      override_date: null,
    });
    const sameDay = planMoveTermin(
      rule(),
      terminDate,
      parseMoveTo({ new_date: terminDate, new_start_time: "11:00" }, ""),
      undefined,
    );
    expect(sameDay.override_date).toBeNull();
  });

  it("refuses a move that is no move, or one that ends before it starts", () => {
    expect(() =>
      planMoveTermin(rule(), terminDate, parseMoveTo({ new_date: terminDate }, ""), undefined),
    ).toThrow("That is the termin's usual date and time, so there is nothing to move.");
    expect(() =>
      planMoveTermin(rule(), terminDate, parseMoveTo({ new_start_time: "23:00" }, ""), undefined),
    ).toThrow("The termin lasts 90 minutes, so from 23:00 it would end after midnight.");
    expect(() =>
      planMoveTermin(rule(), terminDate, parseMoveTo({ new_end_time: "09:00" }, ""), undefined),
    ).toThrow("The new end must be after the new start.");
    expect(() =>
      parseMoveTo({}, "if they do not know yet, use cancel_termin with the reason."),
    ).toThrow(
      "A move needs new_date or a new time. If the member did not say when, ask; if they do not know yet, use cancel_termin with the reason.",
    );
  });
});
