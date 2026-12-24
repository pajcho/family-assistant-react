import { describe, expect, it } from "vitest";

import type { TaskOccurrenceRecord } from "../expandTask.ts";
import type { Today } from "./dates.ts";
import type { ListRow, TaskRow } from "./reads.ts";
import {
  changeTaskResult,
  type CompleteTaskArgs,
  completeTaskIds,
  completeTasksResult,
  createListResult,
  moveRepeatResult,
  planChangeTask,
  planCompleteTasks,
  planMoveRepeat,
  planReopenTask,
  planSkipRepeat,
  prepareCreateList,
  reopenTaskResult,
  skipRepeatResult,
  type TaskContext,
  tickSlot,
} from "./taskChanges.ts";
import { taskDraftToUpdateInput, taskToDraft } from "@/components/tasks/taskDraft";
import { taskTickSlot } from "@/components/tasks/taskItemModel";
import type { Task } from "@/types/database";

const APP = "https://pajcho.github.io/family-assistant-react";
const TODAY = "2026-12-20"; // a Sunday
const NOW: Today = { date: TODAY, weekday: "Sunday", time: "10:00", time_zone: "Europe/Belgrade" };
const AT = new Date("2026-12-20T09:00:00Z");

const NIKOLA = { id: "11111111-1111-4111-8111-111111111111", name: "Nikola" };
const JELENA = { id: "22222222-2222-4222-8222-222222222222", name: "Jelena" };
const LUCA = { id: "33333333-3333-4333-8333-333333333333", name: "Luca" };
const BIANCA = { id: "44444444-4444-4444-8444-444444444444", name: "Bianca" };

const KITCHEN = "e085952f-3c31-4076-a5e2-486cf4513f57";

function list(over: Partial<ListRow>): ListRow {
  return {
    id: KITCHEN,
    name: "Kupovina",
    scope: "family",
    owner_id: JELENA.id,
    smart_sort_enabled: true,
    ...over,
  };
}

/** A task id that differs in its last digit. */
const id = (n: number) => `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${n}`;

function task(over: Partial<TaskRow> = {}): TaskRow {
  return {
    id: id(1),
    name: "Zvati majstora",
    description: null,
    list_id: null,
    scope: "family",
    owner_id: NIKOLA.id,
    due_date: "2026-12-22",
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

/** Mondays and Thursdays from 2026-12-07. */
const trash = (over: Partial<TaskRow> = {}) =>
  task({
    id: id(2),
    name: "Izbaciti smeće",
    due_date: "2026-12-07",
    recurrence_period: "weekly",
    recurrence_weekdays: [0, 3],
    ...over,
  });

function occurrence(over: Partial<TaskOccurrenceRecord>): TaskOccurrenceRecord {
  return {
    task_id: id(2),
    occurrence_date: "2026-12-21",
    person_id: null,
    status: "done",
    moved_to_date: null,
    ...over,
  };
}

function context(over: Partial<TaskContext> = {}): TaskContext {
  return { task: task(), assignees: [], occurrences: [], ...over };
}

describe("create_list", () => {
  const mine = list({ id: "l2", name: "Pokloni", scope: "personal", owner_id: NIKOLA.id });
  const hers = list({ id: "l3", name: "Iznenađenje", scope: "personal", owner_id: JELENA.id });
  const lists = [list({}), mine, hers];
  const prepare = (name: string, forFamily = false) =>
    prepareCreateList({ name, forFamily, lists, callerId: NIKOLA.id });

  it("is the member's own unless they said it is for the family", () => {
    expect(prepare("  Selidba\n2027 ")).toEqual({ name: "Selidba 2027", scope: "personal" });
    const family = prepare("Selidba", true);
    expect(family).toEqual({ name: "Selidba", scope: "family" });
    expect(createListResult({ list: family, listId: "l9", appUrl: APP })).toEqual({
      done: 'Napravljena lista „Selidba". Vidi je cela porodica. Ostali članovi dobijaju obaveštenje.',
      fix_in_app: `${APP}/tasks/l9`,
      list_id: "l9",
    });
    expect(createListResult({ list: prepare("Selidba"), listId: "l9", appUrl: APP }).done).toBe(
      'Napravljena lista „Selidba". Vidiš je samo ti. Sa porodicom se deli u aplikaciji.',
    );
  });

  it("refuses a name a visible list has, and does not give away a private one", () => {
    expect(() => prepare("KUPOVINA")).toThrow(
      'Lista „Kupovina" već postoji (vidi je cela porodica). Izaberi drugo ime, ili dodaj u postojeću. Ništa nije promenjeno.',
    );
    expect(() => prepare("pokloni", true)).toThrow("vidiš je samo ti");
    expect(prepare("Iznenadjenje").name).toBe("Iznenadjenje");
    expect(() => prepare("  ")).toThrow("name is empty.");
  });
});

describe("who may tick", () => {
  it("is the app's rule", () => {
    const people = [[], [NIKOLA.id], [LUCA.id], [NIKOLA.id, LUCA.id], [LUCA.id, BIANCA.id]];
    for (const assignees of people) {
      for (const mode of ["shared", "per_assignee"] as const) {
        const { personId, canTick } = taskTickSlot(
          { completion_mode: mode } as Task,
          assignees,
          NIKOLA.id,
        );
        expect(tickSlot(mode, assignees, NIKOLA.id)).toEqual({ personId, canTick });
      }
    }
  });
});

describe("complete_tasks", () => {
  function plan(items: CompleteTaskArgs[], ...contexts: TaskContext[]) {
    completeTaskIds(items);
    return planCompleteTasks({
      items,
      contexts: new Map(contexts.map((c) => [c.task.id, c])),
      callerId: NIKOLA.id,
      now: AT,
      today: TODAY,
    });
  }
  const stamp = { completed_at: AT.toISOString(), completed_by_person_id: NIKOLA.id };

  it("ticks one-time tasks and repeats in one call, and says what was done before", () => {
    const ticks = plan(
      [
        { task_id: id(1) },
        { task_id: id(1) },
        { task_id: id(3) },
        { task_id: id(2), repeat_date: "2026-12-21" },
        { task_id: id(2), repeat_date: "2026-12-17" },
      ],
      context(),
      context({ task: task({ id: id(3), name: "Hleb", is_completed: true }) }),
      context({
        task: trash(),
        occurrences: [
          occurrence({ occurrence_date: "2026-12-17" }),
          occurrence({ status: "moved", moved_to_date: "2026-12-22" }),
        ],
      }),
    );
    expect(ticks.taskIds).toEqual([id(1)]);
    expect(ticks.taskPatch).toEqual({ is_completed: true, ...stamp });
    // No moved_to_date: sent as null it would put the repeat back on its old day.
    expect(ticks.occurrences).toEqual([
      {
        task_id: id(2),
        occurrence_date: "2026-12-21",
        person_id: null,
        status: "done",
        ...stamp,
      },
    ]);
    const saved = { plan: ticks, savedTaskIds: new Set([id(1)]), appUrl: APP };
    expect(completeTasksResult({ ...saved, repeatsSaved: true })).toEqual({
      done: "Završeno: Zvati majstora; Izbaciti smeće (utorak 22. decembra). Već je bilo završeno: Hleb; Izbaciti smeće (četvrtak 17. decembra).",
      fix_in_app: `${APP}/tasks/done`,
    });
    expect(completeTasksResult({ ...saved, repeatsSaved: false }).done).toBe(
      "Završeno: Zvati majstora. Već je bilo završeno: Hleb; Izbaciti smeće (četvrtak 17. decembra). Nije sačuvano: Izbaciti smeće (utorak 22. decembra). Pokušaj ponovo samo to.",
    );
    // Somebody else ticked the task between the read and the write.
    const beaten = { ...saved, savedTaskIds: new Set<string>() };
    expect(completeTasksResult({ ...beaten, repeatsSaved: true }).done).toBe(
      "Završeno: Izbaciti smeće (utorak 22. decembra). Već je bilo završeno: Hleb; Izbaciti smeće (četvrtak 17. decembra); Zvati majstora.",
    );
    const one = plan([{ task_id: id(1) }], context());
    expect(() => completeTasksResult({ ...beaten, plan: one, repeatsSaved: true })).toThrow(
      "Već je završeno: Zvati majstora. Ništa nije promenjeno.",
    );
  });

  it("ticks only the member's own copy when each person finishes the task", () => {
    const both = context({
      task: trash({ completion_mode: "per_assignee" }),
      assignees: [NIKOLA, LUCA],
      occurrences: [occurrence({ person_id: LUCA.id })],
    });
    const ticks = plan([{ task_id: id(2), repeat_date: "2026-12-21" }], both);
    expect(ticks.occurrences[0].person_id).toBe(NIKOLA.id);
    expect(ticks.repeats).toEqual(["Izbaciti smeće (ponedeljak 21. decembra, tvoj deo)"]);
    expect(() =>
      plan([{ task_id: id(2), repeat_date: "2026-12-21" }], {
        ...both,
        assignees: [LUCA, BIANCA],
      }),
    ).toThrow('„Izbaciti smeće" svako završava za sebe, a dodeljen je drugima: Luca i Bianca.');
  });

  it("refuses the whole call for one bad item", () => {
    const good = context();
    expect(() => plan([{ task_id: id(1) }, { task_id: id(8) }], good)).toThrow(
      `No task with id "${id(8)}". Find it with list_tasks, get_agenda or search.`,
    );
    expect(() => plan([{ task_id: "hleb" }], good)).toThrow('No task with id "hleb".');
    expect(() => plan([], good)).toThrow("tasks is empty");
    expect(() =>
      plan(
        Array.from({ length: 51 }, () => ({ task_id: id(1) })),
        good,
      ),
    ).toThrow("At most 50 tasks per call; this call has 51.");
    expect(completeTaskIds([{ task_id: id(1).toUpperCase() }, { task_id: id(1) }])).toEqual([
      id(1),
    ]);
    expect(() => plan([{ task_id: id(2) }], context({ task: trash() }))).toThrow(
      '"Izbaciti smeće" repeats: pass repeat_date',
    );
    // 2026-12-22 is a Tuesday: the real repeats are named.
    expect(() =>
      plan([{ task_id: id(2), repeat_date: "2026-12-22" }], context({ task: trash() })),
    ).toThrow(
      '"Izbaciti smeće" has no repeat on 2026-12-22. Its next repeats: 2026-12-21, 2026-12-24, 2026-12-28.',
    );
    expect(() =>
      plan(
        [{ task_id: id(2), repeat_date: "2026-12-21" }],
        context({ task: trash(), occurrences: [occurrence({ status: "skipped" })] }),
      ),
    ).toThrow("to ponavljanje je preskočeno. Vraća se samo u aplikaciji.");
    expect(() => plan([{ task_id: id(1) }], context({ assignees: [LUCA, BIANCA] }))).toThrow(
      '„Zvati majstora" mogu da završe samo oni kojima je dodeljen: Luca i Bianca.',
    );
    expect(() =>
      plan([{ task_id: id(1) }], context({ task: task({ is_completed: true }) })),
    ).toThrow("Već je završeno: Zvati majstora.");
  });
});

describe("reopen_task", () => {
  it("unticks a one-time task, as the app does", () => {
    const done = context({ task: task({ is_completed: true, due_time: "17:00:00" }) });
    expect(planReopenTask(done, NIKOLA.id)).toEqual({
      is_completed: false,
      completed_at: null,
      completed_by_person_id: null,
    });
    expect(reopenTaskResult({ task: done.task, today: TODAY, appUrl: APP })).toEqual({
      done: 'Vraćen zadatak „Zvati majstora" (rok: utorak 22. decembra u 17:00). Više nije završen.',
      fix_in_app: `${APP}/tasks/inbox`,
      task_id: id(1),
    });
  });

  it("leaves a finished repeat to the app, whose undo deletes its row", () => {
    expect(() => planReopenTask(context({ task: trash() }), NIKOLA.id)).toThrow(
      "završeno ponavljanje se vraća samo u aplikaciji",
    );
    expect(() => planReopenTask(context(), NIKOLA.id)).toThrow("nije završen");
  });
});

describe("change_task", () => {
  it("writes only what changes and says the old and the new", () => {
    const ctx = context({ task: task({ due_time: "17:00:00", list_id: KITCHEN }) });
    const change = planChangeTask(ctx, { new_title: "Zvati\nPeru", new_date: "2026-12-23" }, NOW);
    expect(change.patch).toEqual({ name: "Zvati Peru", due_date: "2026-12-23" });
    expect(changeTaskResult({ task: ctx.task, change, appUrl: APP })).toEqual({
      done: 'Izmenjen zadatak „Zvati majstora": novi naziv je „Zvati Peru"; rok je bio utorak 22. decembra u 17:00, sada je sreda 23. decembra u 17:00.',
      fix_in_app: `${APP}/tasks/${KITCHEN}`,
      task_id: id(1),
    });
  });

  it("changes the description, and says the old one and the new one", () => {
    const said = (description: string | null, args: Parameters<typeof planChangeTask>[1]) => {
      const ctx = context({ task: task({ description }) });
      const { patch, said } = planChangeTask(ctx, args, NOW);
      return { patch, said };
    };
    expect(said(null, { new_description: " Bojler curi.\n- model: Tiki " })).toEqual({
      patch: { description: "Bojler curi.\n- model: Tiki" },
      said: ['opis je sada „Bojler curi. - model: Tiki"'],
    });
    expect(said("Bojler curi", { new_description: "Bojler curi, model Tiki" })).toEqual({
      patch: { description: "Bojler curi, model Tiki" },
      said: ['opis je bio „Bojler curi", sada je „Bojler curi, model Tiki"'],
    });
    expect(said("Bojler curi", { remove: ["description"] })).toEqual({
      patch: { description: null },
      said: ['opis je sklonjen (bio je „Bojler curi")'],
    });
    // An empty text never takes the old one off by accident.
    expect(() => said("Bojler curi", { new_description: " " })).toThrow(
      'new_description is empty. To take it off, pass remove: ["description"].',
    );
    expect(() => said("Bojler curi", { new_description: "Bojler curi" })).toThrow("je već takav");
    expect(() => said(null, { remove: ["description"] })).toThrow("je već takav");
  });

  it("leaves the row the app's form leaves after the same edit", () => {
    const stored = task({ due_time: "17:00:00", remind_minutes_before: 30 });
    const cases = [
      { args: { new_date: "2026-12-24" }, draft: { dueDate: "2026-12-24" } },
      { args: { new_time: "9:30" }, draft: { dueTime: "09:30" } },
      { args: { remove: ["time" as const] }, draft: { dueTime: null } },
      { args: { remove: ["date" as const] }, draft: { dueDate: null } },
      { args: { remove: ["reminder" as const] }, draft: { remindMinutesBefore: null } },
      { args: { remind_minutes_before: 60 }, draft: { remindMinutesBefore: 60 } },
      {
        args: { remove: ["time" as const], remind_days_before: 1 },
        draft: { dueTime: null, remindDaysBefore: 1 },
      },
    ];
    for (const { args, draft } of cases) {
      const { patch } = planChangeTask(context({ task: stored }), args, NOW);
      const app = taskDraftToUpdateInput(
        { ...taskToDraft(stored as unknown as Task, []), ...draft },
        null,
        null,
      );
      const { due_time: time, ...rest } = { ...stored, ...patch };
      expect({ ...rest, due_time: time?.slice(0, 5) ?? null }).toMatchObject({
        name: app.name,
        due_date: app.due_date,
        due_time: app.due_time,
        remind_minutes_before: app.remind_minutes_before,
        remind_days_before: app.remind_days_before,
      });
    }
  });

  it("says what happens to a reminder", () => {
    const said = (over: Partial<TaskRow>, args: Parameters<typeof planChangeTask>[1]) => {
      const ctx = context({ task: task(over) });
      const change = planChangeTask(ctx, args, NOW);
      return changeTaskResult({ task: ctx.task, change, appUrl: APP }).done;
    };
    const timed = { due_time: "17:00:00", remind_minutes_before: 30 };
    expect(said(timed, { new_time: "18:00" })).toBe(
      'Izmenjen zadatak „Zvati majstora": rok je bio utorak 22. decembra u 17:00, sada je utorak 22. decembra u 18:00; podsetnik u 17:30. Podsetnik važi za sve članove kojima su obaveštenja uključena.',
    );
    expect(said(timed, { remove: ["time"] })).toContain(
      "sada je utorak 22. decembra; podsetnik je skinut.",
    );
    expect(said(timed, { remove: ["date"] })).toBe(
      'Izmenjen zadatak „Zvati majstora": više nema rok (bio je utorak 22. decembra u 17:00); podsetnik je skinut.',
    );
    // Only the reminder changes, so its day has to be said.
    expect(said({ ...timed, scope: "personal" }, { remind_minutes_before: 0 })).toBe(
      'Izmenjen zadatak „Zvati majstora": podsetnik u utorak 22. decembra u 17:00. Podsetnik važi samo za tebe, ako su ti obaveštenja uključena.',
    );
    // An earlier reminder that the new date leaves behind does not block the change...
    expect(said(timed, { new_date: "2026-12-20", new_time: "10:15" })).toBe(
      'Izmenjen zadatak „Zvati majstora": rok je bio utorak 22. decembra u 17:00, sada je nedelja 20. decembra u 10:15; podsetnik u 09:45 neće stići, jer je to vreme već prošlo.',
    );
    // ...but a new one that could never arrive does.
    expect(() =>
      said(timed, { new_date: "2026-12-20", new_time: "10:15", remind_minutes_before: 30 }),
    ).toThrow("podsetnik u 09:45 ne bi stigao");
    expect(said({ due_date: null }, { new_date: "2026-12-24" })).toContain(
      "rok je četvrtak 24. decembra (pre nije imao rok)",
    );
    expect(said({}, { new_date: "2026-12-18" })).toContain("Pažnja: datum je u prošlosti.");
  });

  it("promises no reminder on a finished task, which has none", () => {
    const finished = context({
      task: task({ is_completed: true, due_time: "17:00:00", remind_minutes_before: 30 }),
    });
    const change = planChangeTask(finished, { new_time: "18:00" }, NOW);
    expect(changeTaskResult({ task: finished.task, change, appUrl: APP }).done).toBe(
      'Izmenjen zadatak „Zvati majstora": rok je bio utorak 22. decembra u 17:00, sada je utorak 22. decembra u 18:00. Zadatak je i dalje završen.',
    );
    expect(() => planChangeTask(finished, { remind_minutes_before: 60 }, NOW)).toThrow(
      "je završen, pa podsetnik ne bi stigao. Prvo ga vrati",
    );
  });

  it("on a repeating task changes the title, description, time and reminder, for every repeat", () => {
    const ctx = context({ task: trash({ due_time: "19:00:00" }) });
    const change = planChangeTask(
      ctx,
      { new_description: "Plava kanta", new_time: "20:00", remind_minutes_before: 15 },
      NOW,
    );
    expect(change.patch).toEqual({
      description: "Plava kanta",
      due_time: "20:00",
      remind_minutes_before: 15,
    });
    expect(change.said).toEqual([
      'opis je sada „Plava kanta"',
      "sva ponavljanja su bila u 19:00, sada su u 20:00",
      "podsetnik 15 minuta ranije, prvi u ponedeljak 21. decembra u 19:45",
    ]);
    const ended = context({ task: trash({ due_time: "19:00", recurrence_until: "2026-12-18" }) });
    expect(() => planChangeTask(ended, { remind_minutes_before: 15 }, NOW)).toThrow(
      '„Izbaciti smeće": podsetnik 15 minuta ranije ne bi stigao, jer je njegovo vreme prošlo za sva ponavljanja.',
    );
    expect(() => planChangeTask(ctx, { new_date: "2026-12-22" }, NOW)).toThrow(
      "To move one repeat, use move_task_repeat.",
    );
    expect(() => planChangeTask(ctx, { remove: ["date"] }, NOW)).toThrow(
      "are changed in the app only",
    );
  });

  it("refuses a call that changes nothing or contradicts itself", () => {
    const ctx = context({ task: task({ due_time: "17:00:00" }) });
    expect(() => planChangeTask(ctx, {}, NOW)).toThrow('Zadatak „Zvati majstora" je već takav.');
    expect(() => planChangeTask(ctx, { new_time: "17:00" }, NOW)).toThrow("je već takav");
    for (const clash of [
      { remove: ["time"], new_time: "18:00" },
      { remove: ["description"], new_description: "Bojler" },
    ] satisfies Parameters<typeof planChangeTask>[1][]) {
      expect(() => planChangeTask(ctx, clash, NOW)).toThrow(
        "remove names something this call also sets",
      );
    }
    expect(() => planChangeTask(ctx, { new_title: " " }, NOW)).toThrow("new_title is empty.");
    expect(() =>
      planChangeTask(context({ task: task({ due_date: null }) }), { new_time: "18:00" }, NOW),
    ).toThrow("new_time needs a date: pass new_date too.");
  });
});

describe("move_task_repeat and skip_task_repeat", () => {
  it("move one repeat, keyed by its usual date", () => {
    const ctx = context({ task: trash(), assignees: [LUCA, BIANCA] });
    const change = planMoveRepeat(
      ctx,
      { repeat_date: "2026-12-21", new_date: "2026-12-22" },
      TODAY,
    );
    // The row of `useUpsertOccurrenceOverride`.
    expect(change.row).toEqual({
      task_id: id(2),
      occurrence_date: "2026-12-21",
      person_id: null,
      status: "moved",
      moved_to_date: "2026-12-22",
      completed_at: null,
      completed_by_person_id: null,
    });
    expect(moveRepeatResult({ ctx, change, today: TODAY, appUrl: APP })).toEqual({
      done: 'Pomereno jedno ponavljanje zadatka „Izbaciti smeće": bilo je ponedeljak 21. decembra, sada je utorak 22. decembra. Ostala ostaju kako jesu. Važi za sve kojima je dodeljen (Luca i Bianca).',
      fix_in_app: `${APP}/calendar?day=2026-12-22`,
      task_id: id(2),
      repeat_date: "2026-12-21",
    });
  });

  it("move a moved repeat again, but leave the way back to the app", () => {
    const ctx = context({
      task: trash(),
      occurrences: [occurrence({ status: "moved", moved_to_date: "2026-12-22" })],
    });
    const move = (newDate: string) =>
      planMoveRepeat(ctx, { repeat_date: "2026-12-21", new_date: newDate }, TODAY);
    expect(move("2026-12-23").from).toBe("2026-12-22");
    expect(() => move("2026-12-22")).toThrow("already on 2026-12-22");
    expect(() => move("2026-12-21")).toThrow(
      "Redovan dan tog ponavljanja je ponedeljak 21. decembra, a na njega se vraća samo u aplikaciji.",
    );
  });

  it("skip one repeat", () => {
    const ctx = context({ task: trash({ list_id: KITCHEN }) });
    const change = planSkipRepeat(ctx, { repeat_date: "2026-12-24" }, TODAY);
    expect(change.row).toMatchObject({ status: "skipped", moved_to_date: null, person_id: null });
    expect(skipRepeatResult({ ctx, change, today: TODAY, appUrl: APP })).toEqual({
      done: 'Preskočeno jedno ponavljanje zadatka „Izbaciti smeće": četvrtak 24. decembra. Ostala ostaju kako jesu. Vraća se u aplikaciji, u istoriji zadatka.',
      fix_in_app: `${APP}/tasks/${KITCHEN}`,
      task_id: id(2),
      repeat_date: "2026-12-24",
    });
  });

  it("refuse a finished or skipped repeat, and a task that does not repeat", () => {
    const skip = (over: Partial<TaskContext>, date = "2026-12-21") =>
      planSkipRepeat(context({ task: trash(), ...over }), { repeat_date: date }, TODAY);
    expect(() => skip({ occurrences: [occurrence({})] })).toThrow("već završeno");
    expect(() => skip({ occurrences: [occurrence({ status: "skipped" })] })).toThrow("preskočeno");
    expect(() => skip({ task: task() })).toThrow('"Zvati majstora" does not repeat.');

    // Each does their own: open until everybody has finished.
    const own = { task: trash({ completion_mode: "per_assignee" }), assignees: [LUCA, BIANCA] };
    const luca = occurrence({ person_id: LUCA.id });
    expect(skip({ ...own, occurrences: [luca] }).row.status).toBe("skipped");
    expect(() =>
      skip({ ...own, occurrences: [luca, occurrence({ person_id: BIANCA.id })] }),
    ).toThrow("već završeno");
  });
});
