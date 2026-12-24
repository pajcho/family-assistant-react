// supabase/functions/_shared/mcp/taskChanges.ts
//
// What the list and task tools besides add_tasks check, write and answer:
// create_list, complete_tasks, reopen_task, change_task, move_task_repeat and
// skip_task_repeat. The shell (functions/mcp/taskTools.ts) loads the rows and
// sends the writes planned here. Each one mirrors the app code that makes the
// same change: `useCreateList`, `useToggleTask` with `taskTickSlot`,
// `useUpdateTask` with `taskDraftColumns`, `useMoveOccurrence` and
// `useSkipOccurrence`.
//
// Two things stay in the app because they delete a row: unticking one repeat,
// and bringing back a skipped or moved one. How a task repeats and who does it
// stay there too. No screen moves a task to another list, so no tool does.
//
// Pure: no Supabase client and no Deno globals, so vitest runs it as is.

import { addDays } from "../agenda.ts";
import {
  expandTaskOccurrences,
  isRecurringTask,
  isTaskDoneOn,
  type TaskCompletionMode,
  type TaskOccurrenceRecord,
  taskOccurrenceKey,
} from "../expandTask.ts";
import { assertDate, assertTime, hhmm, type Today } from "./dates.ts";
import { fold, foldLoose, type Named } from "./names.ts";
import { appLinks, type ListRow, type TaskRow } from "./reads.ts";
import { MemberRefusal, ToolError } from "./results.ts";
import {
  assertReminderAhead,
  firstRepeatReminder,
  hasReminder,
  NO_REMINDER,
  noReminderLeft,
  type ReminderColumns,
  reminderAudience,
  reminderMoment,
  repeatReminderText,
  taskReminder,
} from "./schedule.ts";
import { PUSHED, quoted, sentence, srDate, srList, wasNow } from "./serbian.ts";
import { assertId, changedText, cleanText, MAX_TASK_ITEMS, oneLine } from "./writes.ts";

// ──── create_list ────

export interface NewList {
  name: string;
  scope: "family" | "personal";
}

/** Whether two list names are the same to a member: case and diacritics ignored. */
function sameName(a: string, b: string): boolean {
  // A name of emoji alone folds to nothing.
  return fold(a) && fold(b) ? foldLoose(a) === foldLoose(b) : a.trim() === b.trim();
}

/**
 * Checks create_list. Only the asking member sees the list unless they said it
 * is for the family. A name that a list they can see already has is refused,
 * so an AI app never makes a second "Kupovina"; another member's private list
 * is not given away.
 */
export function prepareCreateList(input: {
  name: string;
  forFamily: boolean;
  lists: ListRow[];
  callerId: string;
}): NewList {
  const name = oneLine(input.name);
  if (!name) throw new ToolError("name is empty.");
  const taken = input.lists.find(
    (l) => (l.scope === "family" || l.owner_id === input.callerId) && sameName(l.name, name),
  );
  if (taken) {
    const who = taken.scope === "family" ? "vidi je cela porodica" : "vidiš je samo ti";
    throw new MemberRefusal(
      `Lista „${taken.name}" već postoji (${who}). Izaberi drugo ime, ili dodaj u postojeću.`,
    );
  }
  return { name, scope: input.forFamily ? "family" : "personal" };
}

export function createListResult(input: { list: NewList; listId: string; appUrl: string }) {
  const { list } = input;
  const who =
    list.scope === "family"
      ? ` Vidi je cela porodica.${PUSHED}`
      : " Vidiš je samo ti. Sa porodicom se deli u aplikaciji.";
  return {
    done: `Napravljena lista „${list.name}".${who}`,
    fix_in_app: appLinks(input.appUrl).list(input.listId),
    list_id: input.listId,
  };
}

// ──── Tasks as the change tools read them ────

/** One task with what its changes depend on. */
export interface TaskContext {
  task: TaskRow;
  /** Who it was given to. */
  assignees: Named[];
  /** This task's rows of `task_occurrences`. */
  occurrences: TaskOccurrenceRecord[];
}

/** The refusal for an id that names no task the member can see. */
export function noSuchTask(value: string): ToolError {
  return new ToolError(
    `No task with id "${value}". Find it with list_tasks, get_agenda or search.`,
  );
}

/** Throws unless `value` can be a task id, so a made-up id never reaches the database. */
export function assertTaskId(value: string): string {
  return assertId(value, noSuchTask);
}

function rowsByKey(ctx: TaskContext): Map<string, TaskOccurrenceRecord[]> {
  const byKey = new Map<string, TaskOccurrenceRecord[]>();
  for (const row of ctx.occurrences) {
    const key = taskOccurrenceKey(row.task_id, row.occurrence_date);
    byKey.set(key, [...(byKey.get(key) ?? []), row]);
  }
  return byKey;
}

/** One repeat of a task, found by the date the series gives it. */
interface Repeat {
  /** The series date: what its row is keyed by. */
  date: string;
  /** Where it sits now: another day once it was moved. */
  on: string;
  skipped: boolean;
}

/** How far ahead a refusal looks for the next repeats. */
const NEXT_REPEAT_DAYS = 200;

/**
 * The repeat `value` names. A date the series does not have is refused with
 * the next ones it does: a row is never written for a repeat that is not there.
 */
function findRepeat(ctx: TaskContext, value: string | undefined, today: string): Repeat {
  const { task } = ctx;
  if (!value) {
    throw new ToolError(
      `"${task.name}" repeats: pass repeat_date, as list_tasks or get_agenda gives it.`,
    );
  }
  const date = assertDate(value, "repeat_date");
  if (expandTaskOccurrences(task, date, date, new Map()).length === 0) {
    const next = expandTaskOccurrences(
      task,
      today,
      addDays(today, NEXT_REPEAT_DAYS),
      rowsByKey(ctx),
    )
      .filter((instance) => !instance.isDone && !instance.isSkipped)
      .slice(0, 3)
      .map((instance) => instance.occurrenceDate);
    const known = next.length > 0 ? ` Its next repeats: ${next.join(", ")}.` : "";
    throw new ToolError(
      `"${task.name}" has no repeat on ${date}.${known} Pass repeat_date as list_tasks or get_agenda gives it.`,
    );
  }
  const row = ctx.occurrences.find((r) => r.occurrence_date === date && r.person_id === null);
  return { date, on: row?.moved_to_date ?? date, skipped: row?.status === "skipped" };
}

/** Throws unless the task repeats. */
function assertRepeats(task: TaskRow): void {
  if (!isRecurringTask(task)) {
    throw new ToolError(
      `"${task.name}" does not repeat. Change its date with change_task, or finish it with complete_tasks.`,
    );
  }
}

/** Refuses a skipped repeat: bringing one back deletes its row, which only the app does. */
function assertNotSkipped(ctx: TaskContext, repeat: Repeat, today: string): void {
  if (repeat.skipped) {
    throw new MemberRefusal(
      sentence(
        `„${ctx.task.name}", ${srDate(repeat.date, today)}: to ponavljanje je preskočeno. Vraća se samo u aplikaciji`,
      ),
    );
  }
}

/** Whether everybody the repeat was given to has finished it. */
function wholeRepeatDone(ctx: TaskContext, repeat: Repeat): boolean {
  const { task, assignees } = ctx;
  const byKey = rowsByKey(ctx);
  if (task.completion_mode === "per_assignee" && assignees.length > 0) {
    return assignees.every((a) => isTaskDoneOn(task, repeat.date, byKey, a.id));
  }
  return isTaskDoneOn(task, repeat.date, byKey);
}

/** The open repeat a move or a skip acts on. */
function openRepeat(ctx: TaskContext, value: string | undefined, today: string): Repeat {
  assertRepeats(ctx.task);
  const repeat = findRepeat(ctx, value, today);
  assertNotSkipped(ctx, repeat, today);
  if (wholeRepeatDone(ctx, repeat)) {
    throw new MemberRefusal(
      sentence(`„${ctx.task.name}", ${srDate(repeat.on, today)}: to ponavljanje je već završeno`),
    );
  }
  return repeat;
}

/**
 * Whose tick finishes the task, and whether the member may give it: the rule
 * of `taskTickSlot` in src/components/tasks/taskItemModel.ts. With several
 * people on a task only they finish it, and with "svako svoje" each only
 * their own.
 */
export function tickSlot(
  completionMode: TaskCompletionMode,
  assigneeIds: string[],
  callerId: string,
): { personId: string | null; canTick: boolean } {
  if (assigneeIds.length === 0) return { personId: null, canTick: true };
  const mine = assigneeIds.includes(callerId);
  if (completionMode !== "per_assignee") {
    return { personId: null, canTick: mine || assigneeIds.length === 1 };
  }
  return mine ? { personId: callerId, canTick: true } : { personId: null, canTick: false };
}

/** The slot the member ticks, or a refusal that names who may. */
function assertMayTick(ctx: TaskContext, callerId: string): string | null {
  const { task, assignees } = ctx;
  const slot = tickSlot(
    task.completion_mode,
    assignees.map((a) => a.id),
    callerId,
  );
  if (slot.canTick) return slot.personId;
  const names = srList(assignees.map((a) => a.name));
  throw new MemberRefusal(
    task.completion_mode === "per_assignee"
      ? `„${task.name}" svako završava za sebe, a dodeljen je drugima: ${names}.`
      : `„${task.name}" mogu da završe samo oni kojima je dodeljen: ${names}.`,
  );
}

function listLink(task: Pick<TaskRow, "list_id">, appUrl: string): string {
  const links = appLinks(appUrl);
  return task.list_id ? links.list(task.list_id) : links.inbox;
}

// ──── complete_tasks, reopen_task ────

export interface CompleteTaskArgs {
  task_id: string;
  repeat_date?: string;
}

/** What `useToggleTask` stamps on a tick. */
interface TickStamp {
  completed_at: string;
  completed_by_person_id: string;
}

export interface PlannedTicks {
  /** One-time tasks to finish, and the columns that do it. */
  taskIds: string[];
  taskPatch: { is_completed: true } & TickStamp;
  /**
   * Rows to upsert for repeats, besides `family_id`. `moved_to_date` is left
   * out on purpose: sent as null, it would put a moved repeat back on its old
   * day.
   */
  occurrences: ({
    task_id: string;
    occurrence_date: string;
    person_id: string | null;
    status: "done";
  } & TickStamp)[];
  /** How `done` names each of them, in the order of `taskIds` and `occurrences`. */
  tasks: string[];
  repeats: string[];
  /** What was finished before the call. */
  already: string[];
}

/** The ids complete_tasks loads, each once: how many there are and their form are checked first. */
export function completeTaskIds(items: CompleteTaskArgs[]): string[] {
  if (items.length === 0) throw new ToolError("tasks is empty: pass 1 to 50 tasks.");
  if (items.length > MAX_TASK_ITEMS) {
    throw new ToolError(`At most ${MAX_TASK_ITEMS} tasks per call; this call has ${items.length}.`);
  }
  return [...new Set(items.map((item) => assertTaskId(item.task_id)))];
}

/**
 * Checks complete_tasks and plans its ticks. One bad item refuses the whole
 * call, so the member never has to work out which half was saved.
 */
export function planCompleteTasks(input: {
  items: CompleteTaskArgs[];
  /** The tasks that exist, by id. */
  contexts: Map<string, TaskContext>;
  callerId: string;
  now: Date;
  today: string;
}): PlannedTicks {
  const { items, contexts, callerId, today } = input;
  const stamp: TickStamp = {
    completed_at: input.now.toISOString(),
    completed_by_person_id: callerId,
  };
  const plan: PlannedTicks = {
    taskIds: [],
    taskPatch: { is_completed: true, ...stamp },
    occurrences: [],
    tasks: [],
    repeats: [],
    already: [],
  };
  const seen = new Set<string>();
  for (const item of items) {
    const ctx = contexts.get(assertTaskId(item.task_id));
    if (!ctx) throw noSuchTask(item.task_id);
    const { task } = ctx;
    const personId = assertMayTick(ctx, callerId);
    const repeat = isRecurringTask(task) ? findRepeat(ctx, item.repeat_date, today) : null;
    const key = taskOccurrenceKey(task.id, repeat?.date ?? "");
    if (seen.has(key)) continue;
    seen.add(key);

    if (!repeat) {
      if (task.is_completed) {
        plan.already.push(task.name);
      } else {
        plan.taskIds.push(task.id);
        plan.tasks.push(task.name);
      }
      continue;
    }
    assertNotSkipped(ctx, repeat, today);
    const own = personId ? ", tvoj deo" : "";
    const said = `${task.name} (${srDate(repeat.on, today)}${own})`;
    if (isTaskDoneOn(task, repeat.date, rowsByKey(ctx), personId)) {
      plan.already.push(said);
      continue;
    }
    plan.repeats.push(said);
    plan.occurrences.push({
      task_id: task.id,
      occurrence_date: repeat.date,
      person_id: personId,
      status: "done",
      ...stamp,
    });
  }
  if (plan.taskIds.length === 0 && plan.occurrences.length === 0) throw allFinished(plan.already);
  return plan;
}

export function completeTasksResult(input: {
  plan: PlannedTicks;
  /** The one-time tasks this call ticked. One it did not was ticked by somebody else meanwhile. */
  savedTaskIds: ReadonlySet<string>;
  /** False when the repeats' ticks, one statement, did not land. */
  repeatsSaved: boolean;
  appUrl: string;
}) {
  const { plan, savedTaskIds, repeatsSaved } = input;
  const landed = plan.taskIds.map((taskId) => savedTaskIds.has(taskId));
  const finished = [
    ...plan.tasks.filter((_, i) => landed[i]),
    ...(repeatsSaved ? plan.repeats : []),
  ];
  const before = [...plan.already, ...plan.tasks.filter((_, i) => !landed[i])];
  const unsaved = repeatsSaved ? [] : plan.repeats;
  if (finished.length === 0 && unsaved.length === 0) throw allFinished(before);
  const already =
    before.length > 0 ? ` ${sentence(`Već je bilo završeno: ${before.join("; ")}`)}` : "";
  const failed =
    unsaved.length > 0
      ? ` ${sentence(`Nije sačuvano: ${unsaved.join("; ")}`)} Pokušaj ponovo samo to.`
      : "";
  return {
    done: `${sentence(`Završeno: ${finished.join("; ")}`)}${already}${failed}`,
    fix_in_app: appLinks(input.appUrl).finishedTasks,
  };
}

function allFinished(names: string[]): MemberRefusal {
  return new MemberRefusal(sentence(`Već je završeno: ${names.join("; ")}`));
}

/** What reopen_task writes: `useToggleTask`'s untick of a one-time task. */
export function planReopenTask(ctx: TaskContext, callerId: string) {
  const { task } = ctx;
  if (isRecurringTask(task)) {
    throw new MemberRefusal(
      `„${task.name}" se ponavlja, a završeno ponavljanje se vraća samo u aplikaciji.`,
    );
  }
  assertMayTick(ctx, callerId);
  if (!task.is_completed) throw new MemberRefusal(`Zadatak „${task.name}" nije završen.`);
  return { is_completed: false, completed_at: null, completed_by_person_id: null };
}

export function reopenTaskResult(input: { task: TaskRow; today: string; appUrl: string }) {
  const { task } = input;
  const due = task.due_date ? ` (rok: ${dueText(task.due_date, task.due_time, input.today)})` : "";
  return {
    done: `${sentence(`Vraćen zadatak „${task.name}"${due}`)} Više nije završen.`,
    fix_in_app: listLink(task, input.appUrl),
    task_id: task.id,
  };
}

function dueText(date: string, time: string | null, today: string): string {
  const at = hhmm(time);
  return `${srDate(date, today)}${at ? ` u ${at}` : ""}`;
}

// ──── change_task ────

export const TASK_REMOVABLE = ["description", "date", "time", "reminder"] as const;

export interface ChangeTaskArgs {
  new_title?: string;
  new_description?: string;
  new_date?: string;
  new_time?: string;
  remind_minutes_before?: number;
  remind_days_before?: number;
  remove?: (typeof TASK_REMOVABLE)[number][];
}

/** The `tasks` columns change_task can touch. */
export interface TaskPatch extends ReminderColumns {
  name: string;
  description: string | null;
  due_date: string | null;
  due_time: string | null;
}

export interface PlannedTaskChange {
  /** Only what differs, so two members changing different things do not collide. */
  patch: Partial<TaskPatch>;
  /** What changed, as `done` lists it. */
  said: string[];
  /** The sentences after that list: who a reminder goes to, and what to watch out for. */
  notes: string;
}

/**
 * Checks change_task and plans its update. The result is the row
 * `taskDraftColumns` gives for the same edit: with no date there is no time
 * and no reminder, and a reminder stays only in the unit that can still fire
 * (minutes with a time, days without one).
 */
export function planChangeTask(
  ctx: TaskContext,
  args: ChangeTaskArgs,
  now: Today,
): PlannedTaskChange {
  const { task } = ctx;
  const remove = new Set(args.remove ?? []);
  const remindGiven =
    args.remind_minutes_before !== undefined || args.remind_days_before !== undefined;
  const clash =
    (remove.has("date") && (args.new_date || args.new_time || remindGiven)) ||
    (remove.has("time") && args.new_time) ||
    (remove.has("reminder") && remindGiven) ||
    (remove.has("description") && args.new_description !== undefined);
  if (clash)
    throw new ToolError("remove names something this call also sets. Pass one of the two.");

  const repeats = isRecurringTask(task);
  if (repeats && (args.new_date || remove.has("date"))) {
    throw new ToolError(
      `"${task.name}" repeats. To move one repeat, use move_task_repeat. Its first date and how it repeats are changed in the app only.`,
    );
  }
  const name = args.new_title === undefined ? task.name : oneLine(args.new_title);
  if (!name) throw new ToolError("new_title is empty.");
  const oldDescription = cleanText(task.description);
  const description = remove.has("description")
    ? null
    : changedText("description", args.new_description, oldDescription);

  const oldTime = hhmm(task.due_time);
  const date = remove.has("date")
    ? null
    : args.new_date
      ? assertDate(args.new_date, "new_date")
      : task.due_date;
  if (args.new_time && !date) throw new ToolError("new_time needs a date: pass new_date too.");
  const time =
    !date || remove.has("time")
      ? null
      : args.new_time
        ? assertTime(args.new_time, "new_time")
        : oldTime;

  let reminder: ReminderColumns;
  if (remove.has("reminder")) reminder = NO_REMINDER;
  else if (remindGiven) reminder = taskReminder(args, { date, time });
  else {
    reminder = {
      remind_minutes_before: time ? task.remind_minutes_before : null,
      remind_days_before: date && !time ? task.remind_days_before : null,
    };
  }

  const before: TaskPatch = {
    name: task.name,
    description: oldDescription,
    due_date: task.due_date,
    due_time: oldTime,
    remind_minutes_before: task.remind_minutes_before,
    remind_days_before: task.remind_days_before,
  };
  const after: TaskPatch = { name, description, due_date: date, due_time: time, ...reminder };
  const patch: Partial<TaskPatch> = Object.fromEntries(
    Object.entries(after).filter(([column, value]) => before[column as keyof TaskPatch] !== value),
  );
  if (Object.keys(patch).length === 0) {
    throw new MemberRefusal(`Zadatak „${task.name}" je već takav.`);
  }

  const said: string[] = [];
  if (patch.name !== undefined) said.push(`novi naziv je „${name}"`);
  if (patch.description !== undefined) {
    said.push(wasNow("opis", quoted(oldDescription), quoted(description), "bio"));
  }
  if (repeats && patch.due_time !== undefined) {
    said.push(
      time
        ? `sva ponavljanja su ${oldTime ? `bila u ${oldTime}, sada su` : "sada"} u ${time}`
        : `sva ponavljanja su sada bez vremena (bilo je ${oldTime})`,
    );
  } else if (patch.due_date !== undefined || patch.due_time !== undefined) {
    const was = task.due_date ? dueText(task.due_date, task.due_time, now.date) : null;
    const is = date ? dueText(date, time, now.date) : null;
    if (was && is) said.push(`rok je bio ${was}, sada je ${is}`);
    else said.push(is ? `rok je ${is} (pre nije imao rok)` : `više nema rok (bio je ${was})`);
  }

  const newDue = patch.due_date !== undefined || patch.due_time !== undefined;
  const finished = !repeats && task.is_completed;
  let audience = "";
  if (!hasReminder(reminder)) {
    if (hasReminder(task)) said.push("podsetnik je skinut");
  } else if (finished) {
    // A finished task has no reminder, so a kept one is not promised here.
    if (remindGiven) {
      throw new MemberRefusal(
        `Zadatak „${task.name}" je završen, pa podsetnik ne bi stigao. Prvo ga vrati, pa onda dodaj podsetnik.`,
      );
    }
  } else if (date && (remindGiven || newDue)) {
    // A kept reminder goes with the new date or time, so the member hears when it is now.
    let ahead: boolean;
    if (repeats) {
      const first = firstRepeatReminder(task, time, reminder, rowsByKey(ctx), now);
      if (!first && remindGiven) throw noReminderLeft(reminder, name);
      ahead = first !== null;
      const text = repeatReminderText(reminder);
      said.push(first ? `${text}, prvi ${first.when}` : `${text} više neće stići`);
    } else {
      const moment = reminderMoment(reminder, { date, time }, now, !newDue);
      if (remindGiven) assertReminderAhead(moment, name);
      ahead = moment?.past === false;
      const late = ahead ? "" : " neće stići, jer je to vreme već prošlo";
      said.push(`podsetnik ${moment?.when}${late}`);
    }
    if (ahead) audience = reminderAudience([{ personal: task.scope === "personal" }]);
  }
  const still = finished ? " Zadatak je i dalje završen." : "";
  const past = patch.due_date && patch.due_date < now.date ? " Pažnja: datum je u prošlosti." : "";
  return { patch, said, notes: `${audience}${still}${past}` };
}

export function changeTaskResult(input: {
  task: TaskRow;
  change: PlannedTaskChange;
  appUrl: string;
}) {
  const { task, change } = input;
  return {
    done: `${sentence(`Izmenjen zadatak „${task.name}": ${change.said.join("; ")}`)}${change.notes}`,
    fix_in_app: listLink(task, input.appUrl),
    task_id: task.id,
  };
}

// ──── move_task_repeat, skip_task_repeat ────

/** The row a move or a skip upserts, besides `family_id`, as `useUpsertOccurrenceOverride` has it. */
export interface RepeatOverride {
  task_id: string;
  /** The series date, never the day the repeat was moved to. */
  occurrence_date: string;
  /** Null: the whole repeat, for everybody it was given to. */
  person_id: null;
  status: "moved" | "skipped";
  moved_to_date: string | null;
  completed_at: null;
  completed_by_person_id: null;
}

export interface PlannedRepeatChange {
  row: RepeatOverride;
  /** The day the repeat was on before this call. */
  from: string;
}

function repeatOverride(
  ctx: TaskContext,
  repeat: Repeat,
  values: Pick<RepeatOverride, "status" | "moved_to_date">,
): PlannedRepeatChange {
  return {
    row: {
      task_id: ctx.task.id,
      occurrence_date: repeat.date,
      person_id: null,
      ...values,
      completed_at: null,
      completed_by_person_id: null,
    },
    from: repeat.on,
  };
}

export function planMoveRepeat(
  ctx: TaskContext,
  args: { repeat_date?: string; new_date: string },
  today: string,
): PlannedRepeatChange {
  const newDate = assertDate(args.new_date, "new_date");
  const repeat = openRepeat(ctx, args.repeat_date, today);
  if (newDate === repeat.on) throw new ToolError(`That repeat is already on ${newDate}.`);
  if (newDate === repeat.date) {
    // The app's "Vrati ponavljanje" deletes the row.
    throw new MemberRefusal(
      sentence(
        `Redovan dan tog ponavljanja je ${srDate(newDate, today)}, a na njega se vraća samo u aplikaciji`,
      ),
    );
  }
  return repeatOverride(ctx, repeat, { status: "moved", moved_to_date: newDate });
}

export function planSkipRepeat(
  ctx: TaskContext,
  args: { repeat_date?: string },
  today: string,
): PlannedRepeatChange {
  const repeat = openRepeat(ctx, args.repeat_date, today);
  return repeatOverride(ctx, repeat, { status: "skipped", moved_to_date: null });
}

/** " Važi za sve kojima je dodeljen (Luca i Bianca).": one repeat moves for everybody on it. */
function forEverybody(assignees: Named[]): string {
  return assignees.length > 1
    ? ` Važi za sve kojima je dodeljen (${srList(assignees.map((a) => a.name))}).`
    : "";
}

export function moveRepeatResult(input: {
  ctx: TaskContext;
  change: PlannedRepeatChange;
  today: string;
  appUrl: string;
}) {
  const { ctx, change, today } = input;
  const to = change.row.moved_to_date as string;
  const past = to < today ? " Pažnja: datum je u prošlosti." : "";
  return {
    done: `${sentence(`Pomereno jedno ponavljanje zadatka „${ctx.task.name}": bilo je ${srDate(change.from, today)}, sada je ${srDate(to, today)}`)} Ostala ostaju kako jesu.${forEverybody(ctx.assignees)}${past}`,
    fix_in_app: appLinks(input.appUrl).day(to),
    task_id: ctx.task.id,
    repeat_date: change.row.occurrence_date,
  };
}

export function skipRepeatResult(input: {
  ctx: TaskContext;
  change: PlannedRepeatChange;
  today: string;
  appUrl: string;
}) {
  const { ctx, change, today } = input;
  return {
    done: `${sentence(`Preskočeno jedno ponavljanje zadatka „${ctx.task.name}": ${srDate(change.from, today)}`)} Ostala ostaju kako jesu.${forEverybody(ctx.assignees)} Vraća se u aplikaciji, u istoriji zadatka.`,
    // Not the day: the agenda leaves a skipped repeat out. The task in its
    // list opens "Istorija", which has "Vrati ponavljanje".
    fix_in_app: listLink(ctx.task, input.appUrl),
    task_id: ctx.task.id,
    repeat_date: change.row.occurrence_date,
  };
}
