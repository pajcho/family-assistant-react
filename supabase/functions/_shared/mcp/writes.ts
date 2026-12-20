// supabase/functions/_shared/mcp/writes.ts
//
// What the eight write tools check, write and answer (plan 019, 7.3 and 7.4).
// The shell (functions/mcp/index.ts) loads the rows these functions read and
// sends the writes they plan; the rules live here. Each write mirrors the app
// code that makes the same change, column for column: `useCreateEvent` with
// `replaceEventParticipants`, `useCreateTask` with `taskDraftColumns` and
// `replaceTaskAssignees`, `useCreateExpense`, the event detail dialog's move,
// cancel and restore, and `useUpsertActivityOverride`.
//
// Every answer is `{ done, fix_in_app, ...id }`: `done` is one Serbian
// sentence the AI app relays to the member, and `fix_in_app` the link where
// the member fixes or deletes what was written. An argument the AI app can fix
// on its own is an English ToolError; a refusal the member must hear is a
// Serbian MemberRefusal.
//
// Pure: no Supabase client and no Deno globals, so vitest runs it as is.

import {
  type ActivityRow,
  addDays,
  eventLastDay,
  matchesRuleOnDate,
  mondayFirstDowFor,
  type ScheduleRuleRow,
  type ShiftAnchorRow,
} from "../agenda.ts";
import { convertToRsd } from "../money.ts";
import {
  assertDate,
  assertTime,
  daysBetween,
  hhmm,
  minutesOf,
  TIME_ZONE,
  timeOf,
} from "./dates.ts";
import { type Named, resolveByName } from "./names.ts";
import { appLinks, type ListRow, type MemberRow, memberName } from "./reads.ts";
import { MemberRefusal, ToolError } from "./results.ts";

// ──── Serbian words for `done` ────

const WEEKDAYS = ["ponedeljak", "utorak", "sreda", "četvrtak", "petak", "subota", "nedelja"];

/** "On Mondays": how a weekly schedule is said. */
const WEEKDAYS_PLURAL = [
  "ponedeljkom",
  "utorkom",
  "sredom",
  "četvrtkom",
  "petkom",
  "subotom",
  "nedeljom",
];

/** Month names in the genitive, as a date is said: "22. decembra". */
const MONTHS = [
  "januara",
  "februara",
  "marta",
  "aprila",
  "maja",
  "juna",
  "jula",
  "avgusta",
  "septembra",
  "oktobra",
  "novembra",
  "decembra",
];

/**
 * Said when a write pushes to every other member: a new event, or a family
 * task with a due date and no assignee.
 */
export const PUSHED = " Ostali članovi dobijaju obaveštenje.";

/**
 * "utorak 22. decembra". With `today`, the year is added when it is not
 * today's year: "utorak 5. januara 2027.".
 */
export function srDate(date: string, today?: string): string {
  const [year, month, day] = date.split("-").map(Number);
  const otherYear = today !== undefined && today.slice(0, 4) !== date.slice(0, 4);
  return `${WEEKDAYS[mondayFirstDowFor(date)]} ${day}. ${MONTHS[month - 1]}${otherYear ? ` ${year}.` : ""}`;
}

/** "1. septembra 2026.": a season's bound, always with its year. */
function srDay(date: string): string {
  const [year, month, day] = date.split("-").map(Number);
  return `${day}. ${MONTHS[month - 1]} ${year}.`;
}

/** "14:00-17:00", "od 14:00", "do 17:00", or "ceo dan" with no times. */
export function timeRange(
  start: string | null | undefined,
  end: string | null | undefined,
): string {
  const s = hhmm(start);
  const e = hhmm(end);
  if (s && e) return `${s}-${e}`;
  if (s) return `od ${s}`;
  if (e) return `do ${e}`;
  return "ceo dan";
}

/** The columns that say when an event is. */
export interface EventTimes {
  date: string;
  end_date: string | null;
  start_time: string | null;
  end_time: string | null;
}

/**
 * "nedelja 20. decembra, 14:00-17:00", or for an event over several days
 * "od petka..." with its times on the edges of the span, as the app shows it.
 */
export function eventWhen(event: EventTimes, today: string): string {
  const last = eventLastDay(event);
  if (last === event.date) {
    return `${srDate(event.date, today)}, ${timeRange(event.start_time, event.end_time)}`;
  }
  const s = hhmm(event.start_time);
  const e = hhmm(event.end_time);
  return `od ${srDate(event.date, today)}${s ? ` u ${s}` : ""} do ${srDate(last, today)}${e ? ` u ${e}` : ""}`;
}

/** " Razlog: <reason>.", the member's own closing punctuation dropped, or nothing. */
export function because(reason: string | null | undefined): string {
  const text = reason?.trim().replace(/[.!?]+$/, "");
  return text ? ` Razlog: ${text}.` : "";
}

/** An amount as `done` says it: "3200", "5858,76". No grouping, as in the plan's examples. */
export function srAmount(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(".", ",");
}

/** "Ana", "Ana i Vuk", "Ana, Vuk i Milan". */
export function srList(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} i ${items[items.length - 1]}`;
}

/** "Engleski" becomes "engleski" inside a sentence; a start like "FK Partizan" stays. */
function lowerFirst(name: string): string {
  return /^\p{Lu}\p{Ll}/u.test(name) ? name.charAt(0).toLowerCase() + name.slice(1) : name;
}

// ──── Shared checks ────

/** A free-text argument as the app saves it: trimmed, or null when empty. */
export function cleanText(value: string | null | undefined): string | null {
  const text = value?.trim();
  return text ? text : null;
}

/** Members as names resolve them: the app's display name. */
export function namedMembers(members: MemberRow[]): Named[] {
  return members.map((m) => ({ id: m.id, name: memberName(m) }));
}

function uniqueById<T extends Named>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The refusal for an event id that names no event of the family. */
export function noSuchEvent(value: string): ToolError {
  return new ToolError(
    `No event with id "${value}". Find it with get_agenda or search. Mirrored Google events cannot be changed here.`,
  );
}

/** Throws unless `value` can be an event id, so a made-up id never reaches the database. */
export function assertEventId(value: string): string {
  const id = value.trim();
  if (!UUID.test(id)) throw noSuchEvent(value);
  return id;
}

/** Where a move goes: what the call gives, checked. Null keeps the current value. */
export interface MoveTo {
  date: string | null;
  start: string | null;
  end: string | null;
}

/**
 * Checks a move's new date and times: at least one, each well formed.
 * `whenUnknown` finishes the English refusal for a move with neither.
 */
export function parseMoveTo(
  args: { new_date?: string; new_start_time?: string; new_end_time?: string },
  whenUnknown: string,
): MoveTo {
  if (!args.new_date && !args.new_start_time && !args.new_end_time) {
    throw new ToolError(
      `A move needs new_date or a new time. If the member did not say when, ask; ${whenUnknown}`,
    );
  }
  return {
    date: args.new_date ? assertDate(args.new_date, "new_date") : null,
    start: args.new_start_time ? assertTime(args.new_start_time, "new_start_time") : null,
    end: args.new_end_time ? assertTime(args.new_end_time, "new_end_time") : null,
  };
}

// ──── add_event ────

export interface AddEventArgs {
  title: string;
  date: string;
  end_date?: string;
  start_time?: string;
  end_time?: string;
  participants?: string[];
  note?: string;
}

/** The `events` columns add_event writes, besides `family_id`, as `useCreateEvent` does. */
export interface NewEvent extends EventTimes {
  name: string;
  notes: string | null;
}

/**
 * Checks add_event's arguments. No description, reminder or birthday link:
 * the AI app sets only what the member said.
 */
export function prepareAddEvent(
  args: AddEventArgs,
  members: Named[],
): { event: NewEvent; participants: Named[] } {
  const name = args.title.trim();
  if (!name) throw new ToolError("title is empty.");
  const date = assertDate(args.date, "date");
  let endDate: string | null = null;
  if (args.end_date) {
    assertDate(args.end_date, "end_date");
    if (args.end_date < date) throw new ToolError(`end_date (${args.end_date}) is before date.`);
    // The same day is a one-day event: `end_date` is set only for a span.
    if (args.end_date > date) endDate = args.end_date;
  }
  const start = args.start_time ? assertTime(args.start_time, "start_time") : null;
  const end = args.end_time ? assertTime(args.end_time, "end_time") : null;
  if (end && !start) throw new ToolError("end_time needs start_time.");
  if (!endDate && start && end && minutesOf(end) <= minutesOf(start)) {
    throw new ToolError(
      "end_time must be after start_time on a one-day event. For an event that goes past midnight, set end_date to the next day.",
    );
  }
  const participants = uniqueById(
    (args.participants ?? []).map((value) => resolveByName(members, value, "member")),
  );
  return {
    event: {
      name,
      date,
      end_date: endDate,
      start_time: start,
      end_time: end,
      notes: cleanText(args.note),
    },
    participants,
  };
}

export function addEventResult(input: {
  event: NewEvent;
  eventId: string;
  participants: Named[];
  /** False when the event landed but its participants did not. */
  participantsSaved: boolean;
  today: string;
  appUrl: string;
}) {
  const { event, today } = input;
  const names = input.participants.map((p) => p.name).join(", ");
  const who =
    input.participants.length === 0
      ? ""
      : input.participantsSaved
        ? ` Učesnici: ${names}.`
        : ` Učesnici (${names}) nisu sačuvani: dodaj ih u aplikaciji.`;
  const past = eventLastDay(event) < today ? " Pažnja: datum je u prošlosti." : "";
  return {
    done: `Dodat događaj „${event.name}", ${eventWhen(event, today)}.${who}${past}${PUSHED}`,
    fix_in_app: appLinks(input.appUrl).day(event.date),
    event_id: input.eventId,
  };
}

// ──── add_tasks ────

export const MAX_TASK_ITEMS = 50;

export interface TaskItemArgs {
  title: string;
  due_date?: string;
  due_time?: string;
  assignees?: string[];
}

type TaskScope = "family" | "personal";

/**
 * The `tasks` columns `useCreateTask` writes for a new task, with
 * `taskDraftColumns`' defaults: no repeat, no reminder, shared completion.
 * `family_id` and `owner_id` come from the `set_task_defaults` trigger.
 */
export interface NewTask {
  list_id: string | null;
  name: string;
  sort_order: number;
  description: null;
  due_date: string | null;
  due_time: string | null;
  recurrence_period: null;
  recurrence_interval: 1;
  recurrence_weekdays: null;
  recurrence_until: null;
  completion_mode: "shared";
  remind_minutes_before: null;
  remind_days_before: null;
  /** Only with no list: in a list, the trigger takes the list's scope. */
  scope?: TaskScope;
}

export interface PlannedTask {
  row: NewTask;
  /** Who sees it: the list's scope, or the Inbox rule. */
  scope: TaskScope;
  assignees: Named[];
}

/** The list add_tasks names, among the lists the member can see. */
export function resolveTaskList(lists: ListRow[], value: string, callerId: string): ListRow {
  const visible = lists.filter((l) => l.scope === "family" || l.owner_id === callerId);
  return resolveByName(visible, value, "list");
}

/**
 * Checks add_tasks' items and builds their rows. `maxSortOrder` is the
 * highest `sort_order` already in the list (or the Inbox), so the items land
 * at its end in the order given, as the hook appends them.
 */
export function prepareAddTasks(input: {
  items: TaskItemArgs[];
  list: ListRow | null;
  callerId: string;
  members: Named[];
  maxSortOrder: number;
}): PlannedTask[] {
  const { items, list, callerId, members } = input;
  if (items.length === 0) throw new ToolError("items is empty: pass 1 to 50 items.");
  if (items.length > MAX_TASK_ITEMS) {
    throw new ToolError(`At most ${MAX_TASK_ITEMS} items per call; this call has ${items.length}.`);
  }
  const caller = members.find((m) => m.id === callerId) ?? { id: callerId, name: "?" };

  return items.map((item, index): PlannedTask => {
    const field = `items[${index}]`;
    const name = item.title.trim();
    if (!name) throw new ToolError(`${field}.title is empty.`);
    const dueDate = item.due_date ? assertDate(item.due_date, `${field}.due_date`) : null;
    const dueTime = item.due_time ? assertTime(item.due_time, `${field}.due_time`) : null;
    if (dueTime && !dueDate) throw new ToolError(`${field}.due_time needs due_date.`);

    let assignees = uniqueById(
      (item.assignees ?? []).map((value) => resolveByName(members, value, "member")),
    );
    let scope: TaskScope;
    if (list) {
      scope = list.scope === "family" ? "family" : "personal";
    } else {
      // The app's add outside a list (`privateDraftDefaults`): private to the
      // author and assigned to them, unless someone else is assigned.
      const onlyMe = assignees.every((a) => a.id === callerId);
      if (onlyMe) assignees = [caller];
      scope = onlyMe ? "personal" : "family";
    }

    return {
      scope,
      assignees,
      row: {
        list_id: list?.id ?? null,
        name,
        sort_order: input.maxSortOrder + index + 1,
        description: null,
        due_date: dueDate,
        due_time: dueTime,
        recurrence_period: null,
        recurrence_interval: 1,
        recurrence_weekdays: null,
        recurrence_until: null,
        completion_mode: "shared",
        remind_minutes_before: null,
        remind_days_before: null,
        ...(list ? {} : { scope }),
      },
    };
  });
}

export function addTasksResult(input: {
  list: ListRow | null;
  tasks: PlannedTask[];
  /** False when the tasks landed but their assignees did not. */
  assigneesSaved: boolean;
  /** The member who asked: their own tasks never push to them. */
  callerId: string;
  today: string;
  appUrl: string;
}) {
  const { list, tasks, today, assigneesSaved } = input;
  const links = appLinks(input.appUrl);
  const describe = (task: PlannedTask) => {
    const { due_date: dueDate, due_time: dueTime } = task.row;
    const due = dueDate ? ` (rok: ${srDate(dueDate, today)}${dueTime ? ` u ${dueTime}` : ""})` : "";
    const who =
      assigneesSaved && task.assignees.length > 0
        ? ` [${task.assignees.map((a) => a.name).join(", ")}]`
        : "";
    return `${task.row.name}${due}${who}`;
  };

  const where = list ? `u listu „${list.name}"` : "u Inbox";
  const it = tasks.length === 1 ? "ga" : "ih";
  const personal = tasks.filter((t) => t.scope === "personal").length;
  // A list's visibility is the list's: nothing to say. The Inbox rule is not obvious.
  const privacy = list
    ? ""
    : personal === tasks.length
      ? ` Vidiš ${it} samo ti.`
      : personal > 0
        ? " Zadaci dodeljeni samo tebi su privatni."
        : ` Vidi ${it} cela porodica.`;
  const assigned = uniqueById(tasks.flatMap((t) => t.assignees)).map((a) => a.name);
  const unsaved =
    !assigneesSaved && assigned.length > 0
      ? ` Osobe (${assigned.join(", ")}) nisu dodeljene: dodeli ih u aplikaciji.`
      : "";
  // Who the push reaches (`notify_on_task_create`, then notify-outbox): a
  // family task with a due date goes to its assignees, or to every other
  // member when it has none, and never to the caller. Assignees that did not
  // save leave the task with none.
  const pushing = tasks.filter((t) => t.scope === "family" && t.row.due_date);
  const toEveryone = pushing.some((t) => !assigneesSaved || t.assignees.length === 0);
  const named = uniqueById(pushing.flatMap((t) => t.assignees))
    .filter((a) => a.id !== input.callerId)
    .map((a) => a.name);
  const push = toEveryone
    ? PUSHED
    : named.length > 0
      ? ` Obaveštenje ${named.length === 1 ? "dobija" : "dobijaju"} ${srList(named)}.`
      : "";

  return {
    done: `Dodato ${where}: ${tasks.map(describe).join("; ")}.${privacy}${unsaved}${push}`,
    fix_in_app: list ? links.list(list.id) : links.inbox,
    count: tasks.length,
  };
}

// ──── add_expense ────

export type ExpenseCurrency = "RSD" | "EUR" | "USD";

export interface AddExpenseArgs {
  amount: number;
  currency?: ExpenseCurrency;
  spent_on?: string;
  category: string;
  person?: string;
  note?: string;
}

export interface PlannedExpense {
  /** In `currency`, rounded to 2 decimals. */
  amount: number;
  currency: ExpenseCurrency;
  spentOn: string;
  category: Named;
  person: Named | null;
  note: string | null;
}

/** `expenses.amount` is NUMERIC(12, 2): anything from here up does not fit. */
const MAX_AMOUNT_RSD = 1e10;

/** Checks add_expense's arguments. Category and person are resolved, never created. */
export function prepareAddExpense(
  args: AddExpenseArgs,
  ctx: { categories: Named[]; members: Named[]; today: string },
): PlannedExpense {
  if (typeof args.amount !== "number" || !Number.isFinite(args.amount)) {
    throw new ToolError("amount must be a number.");
  }
  const amount = Math.round((args.amount + Number.EPSILON) * 100) / 100;
  if (!(amount > 0)) throw new ToolError("amount must be more than 0.");
  const spentOn = args.spent_on ? assertDate(args.spent_on, "spent_on") : ctx.today;
  if (spentOn > ctx.today) {
    throw new ToolError("spent_on is in the future. An expense is money already spent.");
  }
  return {
    amount,
    currency: args.currency ?? "RSD",
    spentOn,
    category: resolveByName(ctx.categories, args.category, "category"),
    person: args.person ? resolveByName(ctx.members, args.person, "member") : null,
    note: cleanText(args.note),
  };
}

/**
 * The `expenses` columns `useCreateExpense` writes, besides `family_id`: the
 * amount in RSD, and for EUR or USD the typed amount and the frozen rate.
 * `rate` is that day's NBS rate from `exchange-rate`, null for RSD. No link to
 * an activity, event or birthday.
 */
export function expenseColumns(planned: PlannedExpense, rate: number | null) {
  const foreign = planned.currency !== "RSD";
  if (foreign && !(rate !== null && rate > 0)) throw new Error("a foreign expense needs a rate");
  const amount = foreign ? convertToRsd(planned.amount, rate as number) : planned.amount;
  if (amount >= MAX_AMOUNT_RSD) throw new ToolError("amount is too large.");
  return {
    amount,
    spent_on: planned.spentOn,
    category_id: planned.category.id,
    person_id: planned.person?.id ?? null,
    note: planned.note,
    currency: planned.currency,
    original_amount: foreign ? planned.amount : null,
    exchange_rate: foreign ? rate : null,
    source: "manual" as const,
  };
}

export function addExpenseResult(input: {
  planned: PlannedExpense;
  columns: ReturnType<typeof expenseColumns>;
  today: string;
  appUrl: string;
}) {
  const { planned, columns, today } = input;
  const money =
    planned.currency === "RSD"
      ? `${srAmount(columns.amount)} RSD`
      : `${srAmount(planned.amount)} ${planned.currency} (${srAmount(columns.amount)} RSD po kursu ${String(columns.exchange_rate).replace(".", ",")})`;
  const who = planned.person ? `, ${planned.person.name}` : "";
  const note = planned.note ? `, „${planned.note}"` : "";
  return {
    done: `Dodat trošak ${money}, kategorija ${planned.category.name}, ${srDate(planned.spentOn, today)}${who}${note}. Iznos se ispravlja ili trošak briše u aplikaciji.`,
    fix_in_app: appLinks(input.appUrl).expenses,
  };
}

// ──── move_event, cancel_event, restore_event ────

/** An `events` row as the change tools read it. */
export interface StoredEvent extends EventTimes {
  id: string;
  name: string;
  canceled_at: string | null;
}

export interface MoveEventArgs {
  new_date?: string;
  new_start_time?: string;
  new_end_time?: string;
  reason?: string;
}

/** The columns the event dialog's "Pomeri" writes. */
export interface EventMove extends EventTimes {
  reschedule_reason: string | null;
}

/**
 * Where move_event puts an event. What is not given keeps its value; a new
 * start with no new end keeps the length (an event past midnight included);
 * an event over several days keeps its days (`shiftedEventEndDate`).
 */
export function planMoveEvent(event: StoredEvent, args: MoveEventArgs): EventMove {
  // The app offers "Pomeri" only on an event that is not cancelled.
  if (event.canceled_at) {
    throw new MemberRefusal(
      `Događaj „${event.name}" je otkazan, pa ne može da se pomeri. Prvo ga vrati, pa ga pomeri.`,
    );
  }
  const to = parseMoveTo(
    args,
    "if they do not know yet, cancel the event with the reason instead.",
  );
  const oneDay = eventLastDay(event) === event.date;
  const date = to.date ?? event.date;
  const start = to.start ?? hhmm(event.start_time);
  let end = to.end ?? hhmm(event.end_time);
  if (to.start && !to.end && oneDay && event.start_time && event.end_time) {
    const length = (minutesOf(event.end_time) - minutesOf(event.start_time) + 1440) % 1440;
    end = timeOf((minutesOf(to.start) + length) % 1440);
  }
  if (to.end && !start) {
    throw new ToolError("new_end_time needs a start time: pass new_start_time too.");
  }
  if (to.end && oneDay && start && minutesOf(to.end) <= minutesOf(start)) {
    throw new ToolError("new_end_time must be after the start time.");
  }
  return {
    date,
    end_date: shiftedEndDate(event, date),
    start_time: start,
    end_time: end,
    reschedule_reason: cleanText(args.reason),
  };
}

/** New `end_date` for a span moved to start on `date`: same length. Null for one day. */
export function shiftedEndDate(event: EventTimes, date: string): string | null {
  const last = eventLastDay(event);
  if (last === event.date) return null;
  return addDays(date, daysBetween(event.date, last));
}

export function moveEventResult(input: {
  before: StoredEvent;
  move: EventMove;
  today: string;
  appUrl: string;
}) {
  const { before, move, today } = input;
  return {
    done: `Pomeren događaj „${before.name}": bilo je ${eventWhen(before, today)}, sada je ${eventWhen(move, today)}.${because(move.reschedule_reason)}`,
    fix_in_app: appLinks(input.appUrl).day(move.date),
    event_id: before.id,
  };
}

/** What cancel_event writes: `canceled_at` now and the reason. */
export function planCancelEvent(event: StoredEvent, reason: string | undefined, now: Date) {
  if (event.canceled_at) throw new MemberRefusal(`Događaj „${event.name}" je već otkazan.`);
  return { canceled_at: now.toISOString(), cancel_reason: cleanText(reason) };
}

export function cancelEventResult(input: {
  event: StoredEvent;
  reason: string | null;
  today: string;
  appUrl: string;
}) {
  const { event, today } = input;
  return {
    done: `Otkazan događaj „${event.name}", ${eventWhen(event, today)}. Ostaje u kalendaru kao otkazan i može da se vrati.${because(input.reason)}`,
    // Not the day: the Kalendar leaves a cancelled event out, the events list
    // shows it struck through, and its sheet has "Vrati događaj".
    fix_in_app: appLinks(input.appUrl).events,
    event_id: event.id,
  };
}

/** What restore_event writes: no cancellation and no reason, as the app's "Vrati". */
export function planRestoreEvent(event: StoredEvent) {
  if (!event.canceled_at) throw new MemberRefusal(`Događaj „${event.name}" nije otkazan.`);
  return { canceled_at: null, cancel_reason: null };
}

export function restoreEventResult(input: { event: StoredEvent; today: string; appUrl: string }) {
  const { event, today } = input;
  return {
    done: `Vraćen događaj „${event.name}", ${eventWhen(event, today)}. Više nije otkazan.`,
    fix_in_app: appLinks(input.appUrl).day(event.date),
    event_id: event.id,
  };
}

// ──── move_termin, cancel_termin ────

/** How far ahead a refusal looks for the next termins. */
const NEXT_TERMIN_DAYS = 120;

/** Everything the termin check reads for one activity and one person. */
export interface TerminSetup {
  /** Paused or not: a paused activity has no termins, as in the app. */
  activity: ActivityRow;
  /** The activity's weekly rules. */
  rules: ScheduleRuleRow[];
  /** Who attends the activity. */
  attendees: Named[];
  person: Named;
  /** The person's school shift anchor, for rules that follow the shift. */
  anchor: ShiftAnchorRow | undefined;
  today: string;
}

export interface TerminArgs {
  date: string;
  start_time?: string;
}

/** A row of `activity_overrides`, as the upsert writes it besides its key and `family_id`. */
export interface OverrideValues {
  action: "cancel" | "reschedule";
  override_start_time: string | null;
  override_end_time: string | null;
  override_date: string | null;
  note: string | null;
}

/** The termin a change tool names, as its result repeats it. */
export function terminKey(setup: TerminSetup, rule: ScheduleRuleRow, date: string) {
  return {
    activity: setup.activity.name,
    person: setup.person.name,
    date,
    schedule_id: rule.id,
    person_id: setup.person.id,
  };
}

function byDayAndStart(rules: ScheduleRuleRow[]): ScheduleRuleRow[] {
  return rules
    .slice()
    .sort((a, b) => a.day_of_week - b.day_of_week || a.start_time.localeCompare(b.start_time));
}

function ruleTimes(rule: ScheduleRuleRow): string {
  return `${hhmm(rule.start_time)}-${hhmm(rule.end_time)}`;
}

/**
 * The rule that puts the person's termin on `date`, by the rule check
 * `get_agenda` uses (`matchesRuleOnDate`). With two that day, `start_time`
 * picks one. With none, a refusal that says why and names the next two real
 * termins: a change is never written for a termin that does not exist.
 */
export function findTermin(setup: TerminSetup, args: TerminArgs): ScheduleRuleRow {
  const { activity, person } = setup;
  const date = assertDate(args.date, "date");
  const startTime = args.start_time ? assertTime(args.start_time, "start_time") : null;

  if (!setup.attendees.some((a) => a.id === person.id)) {
    const who =
      setup.attendees.length > 0
        ? `Na nju idu: ${setup.attendees.map((a) => a.name).join(", ")}.`
        : "Na nju ne ide niko.";
    throw new MemberRefusal(`${person.name} ne ide na aktivnost ${activity.name}. ${who}`);
  }

  const firing = activity.is_paused
    ? []
    : byDayAndStart(setup.rules).filter((rule) =>
        matchesRuleOnDate(activity, rule, setup.anchor, date, TIME_ZONE),
      );
  const times = firing.map((rule) => hhmm(rule.start_time)).join(", ");
  let candidates = firing;
  if (startTime && firing.length > 0) {
    candidates = firing.filter((rule) => hhmm(rule.start_time) === startTime);
    if (candidates.length === 0) {
      throw new ToolError(
        `${activity.name} starts at ${times} on ${date}, not at ${startTime}. Pass one of those as start_time, or leave start_time out.`,
      );
    }
  }
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) {
    throw new ToolError(
      `${activity.name} meets more than once on ${date}: at ${times}. Pass start_time to pick one.`,
    );
  }

  const next = nextTermins(setup, date, 2);
  const nextText =
    next.length > 0
      ? ` Sledeći termini: ${next.join(", ")}.`
      : " Sledećih termina nema u naredna četiri meseca.";
  throw new MemberRefusal(
    `Nema termina: ${activity.name} - ${person.name}, ${srDate(date, setup.today)}. ${terminBlocker(setup, date)}${nextText}`,
  );
}

/**
 * Why no rule puts a termin on `date`, checked in `matchesRuleOnDate`'s order:
 * the weekday, the season, the every-N-weeks gap, then the school shift. The
 * last two ask `matchesRuleOnDate` itself, so they cannot drift from it.
 */
function terminBlocker(setup: TerminSetup, date: string): string {
  const { activity, person, anchor } = setup;
  if (activity.is_paused) return `Aktivnost ${activity.name} je pauzirana.`;
  const rules = byDayAndStart(setup.rules);
  if (rules.length === 0) return `${activity.name} nema raspored.`;

  const sameDay = rules.filter((rule) => rule.day_of_week === mondayFirstDowFor(date));
  if (sameDay.length === 0) {
    const week = rules.map((rule) => `${WEEKDAYS_PLURAL[rule.day_of_week]} ${ruleTimes(rule)}`);
    return `${activity.name} je ${srList(week)}.`;
  }
  const { active_from: from, active_to: to } = activity;
  if ((from && date < from) || (to && date > to)) {
    const season =
      from && to
        ? `od ${srDay(from)} do ${srDay(to)}`
        : from
          ? `od ${srDay(from)}`
          : `do ${srDay(to as string)}`;
    return `${activity.name} tada nije u sezoni (${season}).`;
  }

  const rule = sameDay[0];
  if (!matchesRuleOnDate(activity, { ...rule, week_pattern: "every" }, anchor, date, TIME_ZONE)) {
    const weeks = Math.max(1, Math.floor(rule.recurrence_interval_weeks || 1));
    return `${activity.name} je svake ${weeks === 2 ? "druge" : `${weeks}.`} nedelje, a ta nedelja nije na redu.`;
  }
  // Only the school shift is left.
  const subject = lowerFirst(activity.name);
  if (!anchor)
    return `${person.name} nema podešenu smenu u školi, pa ${subject} nije na rasporedu.`;
  return `Te nedelje ${person.name} ide u drugu smenu, pa ${subject} nije na rasporedu.`;
}

/** The next `count` termins after `after`, as "utorak 29. decembra 09:00-10:00". */
function nextTermins(setup: TerminSetup, after: string, count: number): string[] {
  if (setup.activity.is_paused) return [];
  const rules = byDayAndStart(setup.rules);
  const found: string[] = [];
  for (let i = 1; i <= NEXT_TERMIN_DAYS && found.length < count; i++) {
    const date = addDays(after, i);
    for (const rule of rules) {
      if (
        found.length < count &&
        matchesRuleOnDate(setup.activity, rule, setup.anchor, date, TIME_ZONE)
      ) {
        found.push(`${srDate(date)} ${ruleTimes(rule)}`);
      }
    }
  }
  return found;
}

/** What cancel_termin upserts, as "Otkaži ovaj termin" does: no times, no new date. */
export function planCancelTermin(reason: string | undefined): OverrideValues {
  return {
    action: "cancel",
    override_start_time: null,
    override_end_time: null,
    override_date: null,
    note: cleanText(reason),
  };
}

/**
 * What move_termin upserts, as "Pomeri" does: both times always, and a date
 * only when the day is not the usual one. What the call leaves out comes from
 * the termin as it is now, where the app's form starts: an earlier move
 * (`current`) keeps its day, times and note, anything else the usual slot. A
 * new start keeps the length.
 */
export function planMoveTermin(
  rule: ScheduleRuleRow,
  date: string,
  to: MoveTo,
  reason: string | undefined,
  current: OverrideValues | null = null,
): OverrideValues {
  const usualStart = hhmm(rule.start_time) as string;
  const usualEnd = hhmm(rule.end_time) as string;
  // A cancel has no day, times or reason for the move to keep.
  const moved = current?.action === "reschedule" ? current : null;
  const nowStart = hhmm(moved?.override_start_time) ?? usualStart;
  const nowEnd = hhmm(moved?.override_end_time) ?? usualEnd;
  const newDate = to.date ?? moved?.override_date ?? date;
  const start = to.start ?? nowStart;
  let end = to.end ?? nowEnd;
  if (to.start && !to.end) {
    const length = minutesOf(nowEnd) - minutesOf(nowStart);
    const endMinutes = minutesOf(start) + length;
    if (endMinutes > 23 * 60 + 59) {
      throw new ToolError(
        `The termin lasts ${length} minutes, so from ${start} it would end after midnight. Pass new_end_time.`,
      );
    }
    end = timeOf(endMinutes);
  }
  if (minutesOf(end) <= minutesOf(start)) {
    throw new ToolError("The new end must be after the new start.");
  }
  if (newDate === date && start === usualStart && end === usualEnd) {
    throw new ToolError(
      `That is the termin's usual date and time, so there is nothing to move. Only the app puts a changed termin back to normal: give the member the calendar link for ${date}.`,
    );
  }
  return {
    action: "reschedule",
    override_start_time: start,
    override_end_time: end,
    override_date: newDate !== date ? newDate : null,
    note: reason === undefined ? (moved?.note ?? null) : cleanText(reason),
  };
}

/** " (zamenjena ranija izmena: otkazano)" when the call replaced an earlier change. */
function replacedText(replaced: OverrideValues["action"] | null): string {
  if (!replaced) return "";
  return ` (zamenjena ranija izmena: ${replaced === "cancel" ? "otkazano" : "pomereno"})`;
}

export function cancelTerminResult(input: {
  setup: TerminSetup;
  rule: ScheduleRuleRow;
  date: string;
  values: OverrideValues;
  /** The change this one replaced, if the termin had one. */
  replaced: OverrideValues["action"] | null;
  appUrl: string;
}) {
  const { setup, rule, date } = input;
  return {
    done: `Otkazan termin: ${setup.activity.name} - ${setup.person.name}, ${srDate(date, setup.today)} ${ruleTimes(rule)}.${because(input.values.note)}${replacedText(input.replaced)} U redovan termin se vraća u aplikaciji.`,
    // Not the day: the Kalendar leaves a cancelled termin out, the Aktivnosti
    // week shows it as a ghost, which opens "Vrati u redovan termin".
    fix_in_app: appLinks(input.appUrl).activityWeek(date),
    termin: terminKey(setup, rule, date),
  };
}

export function moveTerminResult(input: {
  setup: TerminSetup;
  rule: ScheduleRuleRow;
  date: string;
  values: OverrideValues;
  replaced: OverrideValues["action"] | null;
  appUrl: string;
}) {
  const { setup, rule, date, values } = input;
  const newDate = values.override_date ?? date;
  return {
    done: `Pomeren termin: ${setup.activity.name} - ${setup.person.name}, ${srDate(date, setup.today)} ${ruleTimes(rule)}, sada je ${srDate(newDate, setup.today)} ${values.override_start_time}-${values.override_end_time}.${because(values.note)}${replacedText(input.replaced)}`,
    fix_in_app: appLinks(input.appUrl).day(newDate),
    termin: terminKey(setup, rule, date),
  };
}
