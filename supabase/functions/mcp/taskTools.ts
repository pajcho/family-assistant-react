// supabase/functions/mcp/taskTools.ts
//
// The tools that create a list and change tasks. The rules and the answers are
// in _shared/mcp/taskChanges.ts; this file loads the rows and sends the
// planned writes. Unticking a repeat and bringing one back delete a row, so
// those two stay in the app.

import type { McpServer } from "npm:@modelcontextprotocol/server@2.6.0";
import { z } from "npm:zod@4.6.7";

import type { TaskOccurrenceRecord } from "../_shared/expandTask.ts";
import { belgradeToday } from "../_shared/mcp/dates.ts";
import type { TaskRow } from "../_shared/mcp/reads.ts";
import {
  assertTaskId,
  type ChangeTaskArgs,
  changeTaskResult,
  type CompleteTaskArgs,
  completeTaskIds,
  completeTasksResult,
  createListResult,
  moveRepeatResult,
  noSuchTask,
  type PlannedRepeatChange,
  planChangeTask,
  planCompleteTasks,
  planMoveRepeat,
  planReopenTask,
  planSkipRepeat,
  prepareCreateList,
  reopenTaskResult,
  skipRepeatResult,
  TASK_REMOVABLE,
  type TaskContext,
} from "../_shared/mcp/taskChanges.ts";
import { WRITE_TOOL_TEXTS } from "../_shared/mcp/texts.ts";
import { namedMembers } from "../_shared/mcp/writes.ts";
import {
  allPages,
  assertOneUpdated,
  DataError,
  type Db,
  type Deps,
  insertedId,
  loadLists,
  loadMembers,
  OCCURRENCE_COLUMNS,
  rows,
  secondStep,
  TASK_COLUMNS,
  today,
} from "./db.ts";
import { writeTool } from "./register.ts";

export function registerTaskTools(server: McpServer, deps: Deps): void {
  const w = WRITE_TOOL_TEXTS;

  writeTool(
    server,
    deps,
    "create_list",
    "add",
    z.object({
      name: z.string().describe(w.create_list.args.name),
      visible_to: z.enum(["me", "family"]).optional().describe(w.create_list.args.visible_to),
    }),
    (family, args) => createList(deps, family, args.name, args.visible_to === "family"),
  );

  writeTool(
    server,
    deps,
    "complete_tasks",
    "change",
    z.object({
      tasks: z
        .array(
          z.strictObject({
            task_id: z.string().describe(w.complete_tasks.args["tasks.task_id"]),
            repeat_date: z.string().optional().describe(w.complete_tasks.args["tasks.repeat_date"]),
          }),
        )
        .describe(w.complete_tasks.args.tasks),
    }),
    (family, args) => completeTasks(deps, family, args.tasks),
  );

  writeTool(
    server,
    deps,
    "reopen_task",
    "change",
    z.object({ task_id: z.string().describe(w.reopen_task.args.task_id) }),
    (family, args) => reopenTask(deps, family, args.task_id),
  );

  writeTool(
    server,
    deps,
    "change_task",
    "change",
    z.object({
      task_id: z.string().describe(w.change_task.args.task_id),
      new_title: z.string().optional().describe(w.change_task.args.new_title),
      new_description: z.string().optional().describe(w.change_task.args.new_description),
      new_date: z.string().optional().describe(w.change_task.args.new_date),
      new_time: z.string().optional().describe(w.change_task.args.new_time),
      remind_minutes_before: z
        .number()
        .int()
        .optional()
        .describe(w.change_task.args.remind_minutes_before),
      remind_days_before: z
        .number()
        .int()
        .optional()
        .describe(w.change_task.args.remind_days_before),
      remove: z.array(z.enum(TASK_REMOVABLE)).optional().describe(w.change_task.args.remove),
    }),
    (family, args) => changeTask(deps, family, args.task_id, args),
  );

  writeTool(
    server,
    deps,
    "move_task_repeat",
    "change",
    z.object({
      task_id: z.string().describe(w.move_task_repeat.args.task_id),
      repeat_date: z.string().describe(w.move_task_repeat.args.repeat_date),
      new_date: z.string().describe(w.move_task_repeat.args.new_date),
    }),
    (family, args) => moveRepeat(deps, family, args),
  );

  writeTool(
    server,
    deps,
    "skip_task_repeat",
    "change",
    z.object({
      task_id: z.string().describe(w.skip_task_repeat.args.task_id),
      repeat_date: z.string().describe(w.skip_task_repeat.args.repeat_date),
    }),
    (family, args) => skipRepeat(deps, family, args),
  );
}

/** `useCreateList`: after the last list, with nothing deleted by itself. */
async function createList(
  { db, callerId, appUrl }: Deps,
  familyId: string,
  name: string,
  forFamily: boolean,
) {
  const [lists, last] = await Promise.all([
    loadLists(db, familyId),
    db
      .from("lists")
      .select("sort_order")
      .eq("family_id", familyId)
      .order("sort_order", { ascending: false })
      .limit(1),
  ]);
  const list = prepareCreateList({ name, forFamily, lists, callerId });
  const listId = insertedId(
    await db
      .from("lists")
      .insert({
        family_id: familyId,
        owner_id: callerId,
        ...list,
        sort_order: Number(rows(last)[0]?.sort_order ?? 0) + 1,
        auto_delete_completed_after_hours: null,
        description: null,
      })
      .select("id")
      .single(),
  );
  return createListResult({ list, listId, appUrl });
}

/** The tasks `ids` name, with who does them and what was done to their repeats. */
async function loadTasks(
  db: Db,
  familyId: string,
  ids: string[],
): Promise<Map<string, TaskContext>> {
  const [tasks, assigned, occurrences, members] = await Promise.all([
    db.from("tasks").select(TASK_COLUMNS).eq("family_id", familyId).in("id", ids),
    db
      .from("task_assignees")
      .select("task_id, person_id")
      .eq("family_id", familyId)
      .in("task_id", ids),
    allPages<TaskOccurrenceRecord>((from, to) =>
      db
        .from("task_occurrences")
        .select(OCCURRENCE_COLUMNS)
        .eq("family_id", familyId)
        .in("task_id", ids)
        .order("id")
        .range(from, to),
    ),
    loadMembers(db, familyId),
  ]);
  const named = namedMembers(members);
  const people = rows(assigned) as { task_id: string; person_id: string }[];
  return new Map(
    (rows(tasks) as TaskRow[]).map((task): [string, TaskContext] => {
      const assigneeIds = new Set(
        people.filter((a) => a.task_id === task.id).map((a) => a.person_id),
      );
      return [
        task.id,
        {
          task,
          assignees: named.filter((m) => assigneeIds.has(m.id)),
          occurrences: occurrences.filter((o) => o.task_id === task.id),
        },
      ];
    }),
  );
}

async function loadTask(db: Db, familyId: string, taskId: string): Promise<TaskContext> {
  const id = assertTaskId(taskId);
  const found = (await loadTasks(db, familyId, [id])).get(id);
  if (!found) throw noSuchTask(taskId);
  return found;
}

/** `useToggleTask`'s tick, for several tasks at once. */
async function completeTasks(
  { db, callerId, appUrl }: Deps,
  familyId: string,
  items: CompleteTaskArgs[],
) {
  const contexts = await loadTasks(db, familyId, completeTaskIds(items));
  const plan = planCompleteTasks({
    items,
    contexts,
    callerId,
    now: new Date(),
    today: today(),
  });

  const savedTaskIds = new Set<string>();
  if (plan.taskIds.length > 0) {
    const updated = rows(
      await db
        .from("tasks")
        .update(plan.taskPatch)
        .eq("family_id", familyId)
        // Someone else's tick, made since the read, keeps its own stamp.
        .eq("is_completed", false)
        .in("id", plan.taskIds)
        .select("id"),
    );
    for (const task of updated) savedTaskIds.add(task.id as string);
  }
  let repeatsSaved = true;
  if (plan.occurrences.length > 0) {
    repeatsSaved = await secondStep(
      "task_occurrences",
      db.from("task_occurrences").upsert(
        plan.occurrences.map((o) => ({ ...o, family_id: familyId })),
        { onConflict: "task_id,occurrence_date,person_id" },
      ),
    );
  }
  if (savedTaskIds.size === 0 && !repeatsSaved) throw new DataError("no tick was saved");
  return completeTasksResult({ plan, savedTaskIds, repeatsSaved, appUrl });
}

/** `useUpdateTask` with the columns given. */
async function updateTask(
  db: Db,
  familyId: string,
  taskId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  assertOneUpdated(
    "tasks",
    await db.from("tasks").update(patch).eq("family_id", familyId).eq("id", taskId).select("id"),
  );
}

async function reopenTask({ db, callerId, appUrl }: Deps, familyId: string, taskId: string) {
  const ctx = await loadTask(db, familyId, taskId);
  await updateTask(db, familyId, ctx.task.id, planReopenTask(ctx, callerId));
  return reopenTaskResult({ task: ctx.task, today: today(), appUrl });
}

async function changeTask(
  { db, appUrl }: Deps,
  familyId: string,
  taskId: string,
  args: ChangeTaskArgs,
) {
  const ctx = await loadTask(db, familyId, taskId);
  const change = planChangeTask(ctx, args, belgradeToday(new Date()));
  await updateTask(db, familyId, ctx.task.id, { ...change.patch });
  return changeTaskResult({ task: ctx.task, change, appUrl });
}

/** `useUpsertOccurrenceOverride`: one change per repeat. */
async function saveRepeat(db: Db, familyId: string, change: PlannedRepeatChange): Promise<void> {
  insertedId(
    await db
      .from("task_occurrences")
      .upsert(
        { ...change.row, family_id: familyId },
        { onConflict: "task_id,occurrence_date,person_id" },
      )
      .select("id")
      .single(),
  );
}

async function moveRepeat(
  { db, appUrl }: Deps,
  familyId: string,
  args: { task_id: string; repeat_date: string; new_date: string },
) {
  const ctx = await loadTask(db, familyId, args.task_id);
  const day = today();
  const change = planMoveRepeat(ctx, args, day);
  await saveRepeat(db, familyId, change);
  return moveRepeatResult({ ctx, change, today: day, appUrl });
}

async function skipRepeat(
  { db, appUrl }: Deps,
  familyId: string,
  args: { task_id: string; repeat_date: string },
) {
  const ctx = await loadTask(db, familyId, args.task_id);
  const day = today();
  const change = planSkipRepeat(ctx, args, day);
  await saveRepeat(db, familyId, change);
  return skipRepeatResult({ ctx, change, today: day, appUrl });
}
