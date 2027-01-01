// supabase/functions/_shared/mcp/reads.ts
//
// What the read tools answer (plan 019, 6.6), built from rows the shell
// (functions/mcp/index.ts) has already fetched with the member's own token. The
// newer reads are in files of their own: receiptItems.ts, schoolDays.ts,
// bills.ts (`list_payment_history`) and incomes.ts (`list_incomes`).
// Each answer mirrors an app screen, so an AI app and the app never disagree:
// `get_agenda` is `useAgenda`, `list_expenses` and `get_budget_month` are the
// Money and Budget pages, `search` is the global search. Two answers hold more
// than the screen: one member's agenda has some things that the app's person
// filter hides (`agendaAnswer` says which), and `search` adds looser matches
// after the app's own (`titlePatterns`). RLS already hides what the member
// cannot see; the visibility rules are applied once more here so a policy
// change cannot widen what an AI app gets.
//
// Pure: no Supabase client and no Deno globals, so vitest runs it as is.

import {
  type ActivityOverrideRow,
  type ActivityRow,
  buildActivityIndex,
  eventLastDay,
  type ExternalEventRow,
  externalVisibleTo,
  movedAway,
  type ParticipantRow,
  ruleTerminsOn,
  type ScheduleRuleRow,
  sameDayReschedule,
  type ShiftAnchorRow,
  taskVisibleTo,
  terminsMovedOnto,
} from "../agenda.ts";
import {
  expandTaskOccurrences,
  isRecurringTask,
  isTaskDoneOn,
  lateOccurrences,
  type TaskOccurrenceInstance,
  type TaskOccurrenceRecord,
  taskOccurrenceKey,
  type TaskSeries,
} from "../expandTask.ts";
import {
  type BudgetCategory,
  type BudgetIncome,
  type BudgetIncomeEntry,
  type BudgetPayment,
  computeMonthlyCycle,
  effectivePaymentDueDate,
  expandPaymentOccurrences,
  isPaymentOverdue,
  type PaymentOverrideRow,
  paymentOverrideKey,
  paymentOverridesByKey,
} from "../money.ts";
import { belgradeToday, eachDay, hhmm, TIME_ZONE, weekdayName, weekdayOf } from "./dates.ts";
import type { ReminderColumns } from "./schedule.ts";

// ──── Rows, as the shell selects them ────

/** What a record says besides its title. A table has only some of these columns. */
interface DetailColumns extends Partial<ReminderColumns> {
  description?: string | null;
  notes?: string | null;
}

export interface MemberRow {
  id: string;
  first_name: string | null;
  last_name: string | null;
  has_login?: boolean | null;
}

export interface ListRow extends DetailColumns {
  id: string;
  name: string;
  scope: string;
  owner_id: string;
  smart_sort_enabled: boolean;
}

export interface CategoryRow extends BudgetCategory {
  name: string;
}

export interface EventRow extends DetailColumns {
  id: string;
  name: string;
  date: string;
  end_date: string | null;
  start_time: string | null;
  end_time: string | null;
  canceled_at: string | null;
  cancel_reason: string | null;
  reschedule_reason: string | null;
}

export interface EventParticipantRow {
  event_id: string;
  person_id: string;
}

export interface ExternalRow extends ExternalEventRow {
  owner_user_id: string;
  end_time: string | null;
  is_all_day: boolean;
  location: string | null;
}

/** `external_event_local`: what the app adds to a mirrored Google event. */
export interface ExternalLocalRow {
  ical_uid: string;
  assigned_person_id: string | null;
  remind_minutes_before: number | null;
}

export interface TaskRow extends TaskSeries, ReminderColumns {
  name: string;
  description: string | null;
  list_id: string | null;
  scope: string;
  owner_id: string | null;
  due_time: string | null;
  /** The aisle (department) a shopping item sorts into. */
  category: string | null;
}

export interface TaskAssigneeRow {
  task_id: string;
  person_id: string;
}

export interface PaymentRow extends BudgetPayment, DetailColumns {
  name: string;
  currency: string | null;
  original_amount: number | null;
  /** The amount is different every time, so it is told when the bill is paid. */
  is_variable_amount: boolean;
}

export interface PaymentParticipantRow {
  payment_id: string;
  person_id: string;
}

/** One instalment of a bill moved or cancelled, with why. */
export interface BillOverrideRow extends PaymentOverrideRow {
  reason: string | null;
}

/** An unpaid bill, with what only list_payments shows of it. */
export interface UnpaidPaymentRow extends PaymentRow {
  category_id: string | null;
  payment_participants: { person_id: string }[];
}

export interface BirthdayRow extends DetailColumns {
  id: string;
  name: string;
  birth_date: string;
}

export interface ExpenseRow {
  id: string;
  spent_on: string;
  amount: number;
  currency: string | null;
  original_amount: number | null;
  exchange_rate: number | null;
  category_id: string | null;
  person_id: string | null;
  note: string | null;
  merchant: string | null;
  source: string;
}

/** The name a family gave a shop, by the one its receipts print. */
export interface ShopAliasRow {
  merchant: string;
  display_name: string;
}

// ──── Shared bits ────

/** The app's display name: the first name, else the last name (src/utils/identity.ts). */
export function memberName(member: Pick<MemberRow, "first_name" | "last_name">): string {
  const first = (member.first_name ?? "").trim();
  if (first) return first;
  const last = (member.last_name ?? "").trim();
  return last || "?";
}

export function namesById(members: MemberRow[]): Map<string, string> {
  return new Map(members.map((m) => [m.id, memberName(m)]));
}

function namesOf(ids: string[], names: Map<string, string>): string[] {
  return ids.map((id) => names.get(id) ?? id);
}

/** The family's own name for a shop, or the one its receipts print. */
export function shopNames(aliases: ShopAliasRow[]): (merchant: string | null) => string | null {
  const names = new Map(aliases.map((a) => [a.merchant, a.display_name]));
  return (merchant) => names.get(merchant ?? "") ?? merchant;
}

function group<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const arr = out.get(k);
    if (arr) arr.push(row);
    else out.set(k, [row]);
  }
  return out;
}

/**
 * What is set of a record's description, note and reminder, under the names the
 * write tools take. Never cut: an AI app that adds to a text sends the whole
 * one back.
 */
function details(row: DetailColumns) {
  const description = row.description?.trim();
  const note = row.notes?.trim();
  const { remind_minutes_before: minutes, remind_days_before: days } = row;
  return {
    ...(description ? { description } : {}),
    ...(note ? { note } : {}),
    ...(minutes != null ? { remind_minutes_before: minutes } : {}),
    ...(days != null ? { remind_days_before: days } : {}),
  };
}

/** "17:00-18:30", "from 17:00", "until 12:00" or "all day". */
function timeText(start: string | null | undefined, end: string | null | undefined): string {
  const s = hhmm(start);
  const e = hhmm(end);
  if (s && e) return `${s}-${e}`;
  if (s) return `from ${s}`;
  if (e) return `until ${e}`;
  return "all day";
}

/**
 * Links into the app (plan 019, section 4, "Links"): a day, a list, the Inbox,
 * "Završeno" (where a wrong tick is taken back), a money tab, the school page,
 * and the two pages that still show a cancelled item, which the Kalendar leaves
 * out: the events list and the Aktivnosti week of a date. The incomes sheet has
 * no address of its own: `budget` is the tab it opens from.
 */
export function appLinks(appUrl: string) {
  const base = appUrl.replace(/\/+$/, "");
  return {
    day: (date: string) => `${base}/calendar?day=${date}`,
    events: `${base}/events`,
    activityWeek: (date: string) => `${base}/activities?day=${date}`,
    activities: `${base}/activities`,
    school: `${base}/school`,
    list: (listId: string) => `${base}/tasks/${listId}`,
    inbox: `${base}/tasks/inbox`,
    finishedTasks: `${base}/tasks/done`,
    expenses: `${base}/money?tab=expenses`,
    payments: `${base}/money?tab=payments`,
    budget: `${base}/money?tab=overview`,
  };
}

/** How a payment repeats, in plain English for the AI app. */
export function paymentRepeat(
  p: Pick<PaymentRow, "recurrence_period" | "recurrence_interval" | "remaining_occurrences">,
): string {
  const n = Math.max(1, Math.floor(p.recurrence_interval ?? 1));
  switch (p.recurrence_period) {
    case "weekly":
      return n === 1 ? "weekly" : `every ${n} weeks`;
    case "monthly":
      return n === 1 ? "monthly" : `every ${n} months`;
    case "limited": {
      const left = Math.max(1, p.remaining_occurrences ?? 1);
      return `monthly, ${left} instalment${left === 1 ? "" : "s"} left including this one`;
    }
    default:
      return "one-time";
  }
}

/** How a task repeats, or null for a one-time task. */
export function taskRepeat(task: TaskSeries): string | null {
  if (!isRecurringTask(task)) return null;
  const n = Math.max(1, Math.floor(task.recurrence_interval || 1));
  let text: string;
  switch (task.recurrence_period) {
    case "daily":
      text = n === 1 ? "daily" : `every ${n} days`;
      break;
    case "weekly": {
      text = n === 1 ? "weekly" : `every ${n} weeks`;
      const days = (task.recurrence_weekdays ?? []).map(weekdayName);
      if (days.length > 0) text += ` on ${days.join(", ")}`;
      break;
    }
    default:
      text = n === 1 ? "monthly" : `every ${n} months`;
  }
  return task.recurrence_until ? `${text}, until ${task.recurrence_until}` : text;
}

/** An amount in RSD, with the amount and currency it was typed in when that is another one. */
export function money(row: {
  amount: number;
  currency: string | null;
  original_amount: number | null;
  exchange_rate?: number | null;
}) {
  const foreign = row.currency && row.currency !== "RSD";
  return {
    amount_rsd: row.amount,
    ...(foreign
      ? {
          currency: row.currency,
          original_amount: row.original_amount,
          ...(row.exchange_rate != null ? { rate: row.exchange_rate } : {}),
        }
      : {}),
  };
}

// ──── get_family ────

export interface FamilyInput {
  now: Date;
  appUrl: string;
  callerId: string;
  members: MemberRow[];
  /** Every activity, paused ones included. */
  activities: (ActivityRow & DetailColumns)[];
  schedule: ScheduleRuleRow[];
  participants: ParticipantRow[];
  lists: ListRow[];
  categories: CategoryRow[];
  currencies: string[];
}

export function familyAnswer(input: FamilyInput) {
  const names = namesById(input.members);
  const links = appLinks(input.appUrl);
  const rulesByActivity = group(input.schedule, (r) => r.activity_id);
  const peopleByActivity = group(input.participants, (p) => p.activity_id);

  return {
    today: belgradeToday(input.now),
    you: { id: input.callerId, name: names.get(input.callerId) ?? "?" },
    members: input.members.map((m) => ({
      id: m.id,
      name: memberName(m),
      has_login: m.has_login === true,
    })),
    activities: input.activities.map((a) => ({
      id: a.id,
      name: a.name,
      ...details(a),
      ...(a.is_paused ? { paused: true } : {}),
      ...(a.active_from || a.active_to ? { season: { from: a.active_from, to: a.active_to } } : {}),
      attendees: namesOf(
        (peopleByActivity.get(a.id) ?? []).map((p) => p.person_id),
        names,
      ),
      schedules: (rulesByActivity.get(a.id) ?? [])
        .slice()
        .sort((x, y) => x.day_of_week - y.day_of_week || x.start_time.localeCompare(y.start_time))
        .map((r) => ({
          schedule_id: r.id,
          weekday: weekdayName(r.day_of_week),
          time: timeText(r.start_time, r.end_time),
          ...(r.recurrence_interval_weeks > 1 ? { every_weeks: r.recurrence_interval_weeks } : {}),
          ...(r.week_pattern === "A"
            ? { school_shift: "only in the attendee's morning-shift weeks" }
            : r.week_pattern === "B"
              ? { school_shift: "only in the attendee's afternoon-shift weeks" }
              : {}),
        })),
    })),
    lists: input.lists
      .filter((l) => l.scope === "family" || l.owner_id === input.callerId)
      .map((l) => ({
        id: l.id,
        name: l.name,
        ...details(l),
        visible_to: l.scope === "family" ? "family" : "only you",
        ...(l.smart_sort_enabled ? { shopping: true } : {}),
        link: links.list(l.id),
      })),
    expense_categories: input.categories.map((c) => ({
      id: c.id,
      name: c.name,
      monthly_limit_rsd: c.monthly_limit,
    })),
    currencies: input.currencies,
    links: {
      calendar_day: links.day("YYYY-MM-DD"),
      activities: links.activities,
      tasks_without_list: links.inbox,
      expenses: links.expenses,
      payments: links.payments,
      budget_and_incomes: links.budget,
    },
  };
}

// ──── get_agenda ────

export interface AgendaInput {
  now: Date;
  appUrl: string;
  callerId: string;
  familyId: string;
  from: string;
  to: string;
  /** The `person` argument, already resolved to a member id. */
  personId: string | null;
  members: MemberRow[];
  events: EventRow[];
  eventParticipants: EventParticipantRow[];
  /** Paused activities are left out by the shell, as in the app. */
  activities: ActivityRow[];
  schedule: ScheduleRuleRow[];
  participants: ParticipantRow[];
  overrides: ActivityOverrideRow[];
  anchors: ShiftAnchorRow[];
  external: ExternalRow[];
  externalLocal: ExternalLocalRow[];
  tasks: TaskRow[];
  taskOccurrences: TaskOccurrenceRecord[];
  taskAssignees: TaskAssigneeRow[];
  lists: Pick<ListRow, "id" | "name">[];
  payments: PaymentRow[];
  paymentOverrides: PaymentOverrideRow[];
  paymentParticipants: PaymentParticipantRow[];
  birthdays: BirthdayRow[];
}

/**
 * Day by day, what the app's agenda shows. With `personId`, only that member's
 * items, as the app's person filter keeps them: termins of that person, events,
 * payments and tasks they take part in, Google events assigned to them, and
 * every birthday (birthdays belong to nobody). Unlike that filter it also keeps
 * the events with nobody chosen, which are for the whole family, and gives a
 * private task and a Google event with nobody on them to their owner.
 */
export function agendaAnswer(input: AgendaInput) {
  const names = namesById(input.members);
  const links = appLinks(input.appUrl);
  const today = belgradeToday(input.now);
  const forPerson = (ids: string[]) => input.personId === null || ids.includes(input.personId);

  const eventPeople = group(input.eventParticipants, (p) => p.event_id);
  const aidx = buildActivityIndex(input);
  const localByUid = new Map(input.externalLocal.map((l) => [l.ical_uid, l] as const));
  const externalByDay = group(
    input.external.filter((x) => externalVisibleTo(x, input.callerId)),
    (x) => x.local_date,
  );
  const listNames = new Map(input.lists.map((l) => [l.id, l.name]));
  const taskPeople = group(input.taskAssignees, (a) => a.task_id);
  const occurrencesByKey = group(input.taskOccurrences, (o) =>
    taskOccurrenceKey(o.task_id, o.occurrence_date),
  );
  const paymentOverrides = paymentOverridesByKey(input.paymentOverrides);
  const paymentPeople = group(input.paymentParticipants, (p) => p.payment_id);

  // Tasks and payments are projected over the whole window once, then bucketed.
  const tasksByDay = new Map<string, unknown[]>();
  for (const task of input.tasks) {
    if (!task.due_date || !taskVisibleTo(task, input.callerId)) continue;
    const assignees = (taskPeople.get(task.id) ?? []).map((a) => a.person_id);
    // Nobody else sees a private task, so one with nobody on it is the caller's.
    const nobody = assignees.length === 0 && task.scope === "personal";
    if (!forPerson(nobody ? [input.callerId] : assignees)) continue;
    const repeats = taskRepeat(task);
    for (const inst of expandTaskOccurrences(task, input.from, input.to, occurrencesByKey)) {
      // A skip is a decision, so the row goes, as on the agenda.
      if (inst.isSkipped) continue;
      push(tasksByDay, inst.effectiveDate, {
        task_id: task.id,
        title: task.name,
        ...details(task),
        ...(task.due_time ? { due_time: hhmm(task.due_time) } : {}),
        list: task.list_id ? (listNames.get(task.list_id) ?? null) : "Inbox",
        assignees: namesOf(assignees, names),
        ...(task.scope === "personal" ? { only_you: true } : {}),
        ...(repeats ? { repeats, repeat_date: inst.occurrenceDate } : {}),
        ...(inst.occurrenceDate !== inst.effectiveDate ? { moved_from: inst.occurrenceDate } : {}),
        ...(inst.isDone ? { done: true } : {}),
        ...ownTicks(task, inst.occurrenceDate, assignees, occurrencesByKey, names),
      });
    }
  }

  const paymentsByDay = new Map<string, unknown[]>();
  for (const payment of input.payments) {
    if (payment.is_paid || payment.is_paused) continue;
    const people = (paymentPeople.get(payment.id) ?? []).map((p) => p.person_id);
    if (!forPerson(people)) continue;
    for (const occ of expandPaymentOccurrences(payment, input.from, input.to, paymentOverrides)) {
      push(paymentsByDay, occ.effectiveDate, {
        payment_id: payment.id,
        name: payment.name,
        ...details(payment),
        ...money(payment),
        repeats: paymentRepeat(payment),
        ...(occ.occurrenceDate === payment.due_date &&
        isPaymentOverdue(payment, paymentOverrides, today.date)
          ? { overdue: true }
          : {}),
        ...(occ.occurrenceDate !== occ.effectiveDate ? { moved_from: occ.occurrenceDate } : {}),
      });
    }
  }

  const days = eachDay(input.from, input.to).map((date) => {
    const events = input.events
      .filter((e) => e.date <= date && eventLastDay(e) >= date)
      .filter((e) => {
        const people = (eventPeople.get(e.id) ?? []).map((p) => p.person_id);
        // Nobody chosen is the whole family, so it is on this member's day too.
        return people.length === 0 || forPerson(people);
      })
      .map((e) => {
        const last = eventLastDay(e);
        return {
          event_id: e.id,
          title: e.name,
          ...details(e),
          // On a multi-day span the start belongs to the first day, the end to the last.
          time: timeText(date === e.date ? e.start_time : null, date === last ? e.end_time : null),
          ...(last !== e.date
            ? {
                first_day: e.date,
                first_weekday: weekdayOf(e.date),
                last_day: last,
                last_weekday: weekdayOf(last),
              }
            : {}),
          participants: namesOf(
            (eventPeople.get(e.id) ?? []).map((p) => p.person_id),
            names,
          ),
          // The Kalendar leaves a cancelled event out, so it links to the events
          // list, where it shows struck through with "Vrati događaj".
          ...(e.canceled_at ? { cancelled: { reason: e.cancel_reason, link: links.events } } : {}),
          ...(e.reschedule_reason ? { reschedule_reason: e.reschedule_reason } : {}),
        };
      });

    const termins = ruleTerminsOn(aidx, input.familyId, date, TIME_ZONE)
      .filter((t) => forPerson([t.personId]))
      .map((t) => ({
        activity: t.activity.name,
        activity_id: t.activity.id,
        schedule_id: t.rule.id,
        person: names.get(t.personId) ?? t.personId,
        person_id: t.personId,
        time: timeText(t.rule.start_time, t.rule.end_time),
        ...terminChange(t.override, date, links),
      }))
      .sort((a, b) => a.time.localeCompare(b.time));

    const movedHere = terminsMovedOnto(aidx, input.familyId, date)
      .filter((m) => forPerson([m.personId]))
      .map((m) => ({
        activity: m.activity.name,
        activity_id: m.activity.id,
        schedule_id: m.rule.id,
        person: names.get(m.personId) ?? m.personId,
        person_id: m.personId,
        time: timeText(m.override.override_start_time, m.override.override_end_time),
        moved_from: {
          date: m.override.date,
          weekday: weekdayOf(m.override.date),
          time: timeText(m.rule.start_time, m.rule.end_time),
        },
        ...(m.override.note ? { note: m.override.note } : {}),
      }));

    const google = (externalByDay.get(date) ?? [])
      .filter((x) => forPerson([localByUid.get(x.ical_uid)?.assigned_person_id ?? x.owner_user_id]))
      .map((x) => {
        const local = localByUid.get(x.ical_uid);
        const assigned = local?.assigned_person_id;
        return {
          title: x.title,
          time: x.is_all_day ? "all day" : timeText(x.start_time, x.end_time),
          ...(x.location ? { location: x.location } : {}),
          ...(assigned
            ? { assigned_to: names.get(assigned) ?? assigned }
            : { calendar_of: names.get(x.owner_user_id) ?? x.owner_user_id }),
          // As in the app: an all-day one takes no reminder, whatever is saved.
          ...(x.is_all_day ? {} : details({ remind_minutes_before: local?.remind_minutes_before })),
          source: "google",
          read_only: true,
        };
      });

    const birthdays = input.birthdays
      .filter((b) => birthdayFallsOn(b.birth_date, date))
      .map((b) => ({
        name: b.name,
        ...details(b),
        turns: Number(date.slice(0, 4)) - Number(b.birth_date.slice(0, 4)),
      }));

    const day: Record<string, unknown> = { date, weekday: weekdayOf(date), link: links.day(date) };
    if (events.length) day.events = events;
    if (termins.length) day.termins = termins;
    if (movedHere.length) day.termins_moved_here = movedHere;
    if (google.length) day.google_events = google;
    const tasks = tasksByDay.get(date);
    if (tasks?.length) day.tasks_due = tasks;
    const payments = paymentsByDay.get(date);
    if (payments?.length) day.payments_due = payments;
    if (birthdays.length) day.birthdays = birthdays;
    return day;
  });

  // A filtered read says so, or the AI app takes a missing termin for a fact
  // about the other members (ticket 09).
  const personName = input.personId === null ? null : (names.get(input.personId) ?? input.personId);
  return {
    today,
    ...(personName
      ? {
          only_for: `${personName}, with the events for the whole family. Left out: what is for the others, and tasks and payments with nobody on them. Leave out person to see those.`,
        }
      : {}),
    days,
  };
}

/** For a task each person finishes for themselves: that it is one, and who already has. */
function ownTicks(
  task: TaskSeries,
  occurrenceDate: string,
  assigneeIds: string[],
  occurrencesByKey: Map<string, TaskOccurrenceRecord[]>,
  names: Map<string, string>,
) {
  if (!isRecurringTask(task) || task.completion_mode !== "per_assignee") return {};
  const finished = assigneeIds.filter((id) =>
    isTaskDoneOn(task, occurrenceDate, occurrencesByKey, id),
  );
  return { each_does_own: true, finished_by: namesOf(finished, names) };
}

/** How an override changes a termin, as `get_agenda` shows it on the termin's own day. */
function terminChange(
  override: ActivityOverrideRow | null,
  date: string,
  links: ReturnType<typeof appLinks>,
) {
  if (!override) return {};
  const note = override.note ?? null;
  // The Kalendar leaves a cancelled termin out; the Aktivnosti week shows it as
  // a ghost that opens "Vrati u redovan termin".
  if (override.action === "cancel") {
    return { change: { cancelled: true, note, link: links.activityWeek(date) } };
  }
  // The new day is often outside the range the AI app asked for, so its weekday
  // is nowhere else in the answer.
  const movedTo = (day: string, time: string | null) => ({
    change: { moved_to: { date: day, weekday: weekdayOf(day), time }, note },
  });
  const sameDay = sameDayReschedule(override, date);
  if (sameDay) return movedTo(date, `${sameDay.start}-${sameDay.end}`);
  if (override.override_date && movedAway(override, date)) {
    const both = override.override_start_time && override.override_end_time;
    return movedTo(
      override.override_date,
      both ? timeText(override.override_start_time, override.override_end_time) : null,
    );
  }
  // A reschedule with half its times written: the app keeps the rule's times.
  return {};
}

/**
 * Does a birthday fall on `date`? Feb 29 falls on Feb 28 in other years, as
 * `expandBirthdayOccurrences` in src/utils/birthday.ts has it.
 */
export function birthdayFallsOn(birthDate: string, date: string): boolean {
  const monthDay = birthDate.slice(5);
  if (monthDay === date.slice(5)) return true;
  if (monthDay !== "02-29") return false;
  const year = Number(date.slice(0, 4));
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return !leap && date.slice(5) === "02-28";
}

function push(map: Map<string, unknown[]>, key: string, value: unknown): void {
  const arr = map.get(key);
  if (arr) arr.push(value);
  else map.set(key, [value]);
}

// ──── search ────

export interface SearchInput {
  appUrl: string;
  callerId: string;
  query: string;
  members: MemberRow[];
  events: (Pick<EventRow, "id" | "name" | "date" | "end_date" | "canceled_at"> &
    DetailColumns & { event_participants: { person_id: string }[] })[];
  activities: ({ id: string; name: string } & DetailColumns)[];
  lists: (Pick<ListRow, "id" | "name" | "scope" | "owner_id"> & DetailColumns)[];
  tasks: (Pick<
    TaskRow,
    | "id"
    | "name"
    | "scope"
    | "owner_id"
    | "due_date"
    | "recurrence_period"
    | "is_completed"
    | "description"
    | keyof ReminderColumns
  > & { list_name: string | null })[];
  payments: (Pick<PaymentRow, "id" | "name" | "amount" | "due_date" | "is_paid"> &
    DetailColumns & { paid_date: string | null; payment_overrides: BillOverrideRow[] })[];
  birthdays: (Pick<BirthdayRow, "name" | "birth_date"> & DetailColumns)[];
  external: Pick<ExternalRow, "title" | "local_date" | "visibility" | "owner_user_id">[];
}

export function searchAnswer(input: SearchInput) {
  const names = namesById(input.members);
  const links = appLinks(input.appUrl);
  return {
    query: input.query,
    events: input.events.map((e) => {
      const last = eventLastDay(e);
      return {
        event_id: e.id,
        title: e.name,
        ...details(e),
        date: e.date,
        weekday: weekdayOf(e.date),
        ...(last !== e.date ? { last_day: last, last_weekday: weekdayOf(last) } : {}),
        participants: namesOf(
          e.event_participants.map((p) => p.person_id),
          names,
        ),
        ...(e.canceled_at ? { cancelled: true } : {}),
        // A cancelled event is not on its day in the Kalendar, only in the events list.
        link: e.canceled_at ? links.events : links.day(e.date),
      };
    }),
    activities: input.activities.map((a) => ({ id: a.id, name: a.name, ...details(a) })),
    lists: input.lists
      .filter((l) => l.scope === "family" || l.owner_id === input.callerId)
      .map((l) => ({ id: l.id, name: l.name, ...details(l), link: links.list(l.id) })),
    tasks: input.tasks
      .filter((t) => taskVisibleTo(t, input.callerId))
      .map((t) => ({
        task_id: t.id,
        title: t.name,
        ...details(t),
        list: t.list_name ?? "Inbox",
        // A repeating task's own date is where the series starts, not when it is due.
        ...(isRecurringTask(t) ? { repeats: true } : t.due_date ? { due_date: t.due_date } : {}),
        ...(t.is_completed ? { done: true } : {}),
      })),
    payments: input.payments.map((p) => {
      const overrides = paymentOverridesByKey(p.payment_overrides);
      const change = overrides.get(paymentOverrideKey(p.id, p.due_date));
      const cancelled = {
        cancelled: true,
        ...(change?.reason ? { cancel_reason: change.reason } : {}),
      };
      // A bill whose last instalment was skipped is closed with no payment.
      const closed = p.paid_date ? { paid: true } : { ended: true };
      return {
        payment_id: p.id,
        name: p.name,
        ...details(p),
        amount_rsd: p.amount,
        due_date: effectivePaymentDueDate(p.id, p.due_date, overrides),
        // list_payments leaves all of these out.
        ...(p.is_paid ? closed : change?.action === "cancel" ? cancelled : {}),
      };
    }),
    birthdays: input.birthdays.map((b) => ({
      name: b.name,
      ...details(b),
      birth_date: b.birth_date,
    })),
    google_events: input.external
      .filter((x) => externalVisibleTo(x, input.callerId))
      .map((x) => ({
        title: x.title,
        date: x.local_date,
        weekday: weekdayOf(x.local_date),
        source: "google",
        read_only: true,
      })),
  };
}

// ──── list_tasks ────

export interface TasksInput {
  now: Date;
  appUrl: string;
  callerId: string;
  members: MemberRow[];
  /** The lists to show; one when the `list` argument named it. */
  lists: ListRow[];
  /** Show the tasks with no list too (no `list` argument). */
  withInbox: boolean;
  tasks: TaskRow[];
  taskOccurrences: TaskOccurrenceRecord[];
  taskAssignees: TaskAssigneeRow[];
}

/** How far ahead a recurring task's next open occurrence is looked for. */
const NEXT_DUE_HORIZON_DAYS = 366;

export function tasksAnswer(input: TasksInput) {
  const names = namesById(input.members);
  const links = appLinks(input.appUrl);
  const today = belgradeToday(input.now).date;
  const occurrencesByKey = group(input.taskOccurrences, (o) =>
    taskOccurrenceKey(o.task_id, o.occurrence_date),
  );
  const people = group(input.taskAssignees, (a) => a.task_id);
  const horizon = addDaysUtc(today, NEXT_DUE_HORIZON_DAYS);

  const openTasks = input.tasks
    .filter((t) => taskVisibleTo(t, input.callerId))
    .map((t) => {
      const repeats = taskRepeat(t);
      const assignees = (people.get(t.id) ?? []).map((a) => a.person_id);
      let dueDate = t.due_date;
      let next: TaskOccurrenceInstance | undefined;
      let late: string[] = [];
      if (repeats) {
        // Whose ticks count: everybody's, or the caller's own copy when each
        // person finishes the task for themselves.
        const owing = assignees.includes(input.callerId) ? [input.callerId] : assignees;
        const finished = (inst: TaskOccurrenceInstance) =>
          inst.isDone ||
          (t.completion_mode === "per_assignee" &&
            owing.length > 0 &&
            owing.every((id) => isTaskDoneOn(t, inst.occurrenceDate, occurrencesByKey, id)));
        // A recurring task is open while it has an occurrence left; its due
        // date is the next one nobody has resolved.
        next = expandTaskOccurrences(t, today, horizon, occurrencesByKey).find(
          (inst) => !finished(inst) && !inst.isSkipped,
        );
        late = lateOccurrences(t, today, occurrencesByKey, owing).map((i) => i.occurrenceDate);
        if (!next && late.length === 0) return null;
        dueDate = next?.effectiveDate ?? null;
      } else if (t.is_completed) {
        return null;
      }
      return {
        listId: t.list_id,
        row: {
          task_id: t.id,
          title: t.name,
          ...details(t),
          ...(dueDate ? { due_date: dueDate } : {}),
          ...(t.due_time ? { due_time: hhmm(t.due_time) } : {}),
          ...(assignees.length ? { assignees: namesOf(assignees, names) } : {}),
          ...(t.category ? { department: t.category } : {}),
          ...(repeats ? { repeats } : {}),
          ...(next ? { repeat_date: next.occurrenceDate } : {}),
          ...(late.length ? { late_repeat_dates: late } : {}),
          ...(repeats && t.completion_mode === "per_assignee" ? { each_does_own: true } : {}),
          ...(t.scope === "personal" ? { only_you: true } : {}),
        },
      };
    })
    .filter((t): t is NonNullable<typeof t> => t !== null);

  const byList = group(openTasks, (t) => t.listId ?? "");
  return {
    lists: input.lists
      .filter((l) => l.scope === "family" || l.owner_id === input.callerId)
      .map((l) => ({
        id: l.id,
        name: l.name,
        ...details(l),
        ...(l.smart_sort_enabled ? { shopping: true } : {}),
        link: links.list(l.id),
        open_tasks: (byList.get(l.id) ?? []).map((t) => t.row),
      })),
    ...(input.withInbox
      ? {
          without_list: {
            link: links.inbox,
            open_tasks: (byList.get("") ?? []).map((t) => t.row),
          },
        }
      : {}),
  };
}

function addDaysUtc(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ──── list_expenses ────

/** At most this many rows; the total still covers the whole range. */
export const EXPENSE_ROW_LIMIT = 200;

export interface ExpensesInput {
  appUrl: string;
  from: string;
  to: string;
  members: MemberRow[];
  categories: CategoryRow[];
  aliases: ShopAliasRow[];
  /** Newest first, at most EXPENSE_ROW_LIMIT + 1 rows, so a cut can be told. */
  rows: ExpenseRow[];
  /** Every amount in the range, for the total. */
  totalRsd: number;
  count: number;
}

export function expensesAnswer(input: ExpensesInput) {
  const names = namesById(input.members);
  const categories = new Map(input.categories.map((c) => [c.id, c.name]));
  const shopName = shopNames(input.aliases);
  const truncated = input.rows.length > EXPENSE_ROW_LIMIT;
  return {
    from: input.from,
    to: input.to,
    total_rsd: input.totalRsd,
    count: input.count,
    ...(truncated ? { truncated: true } : {}),
    link: appLinks(input.appUrl).expenses,
    expenses: input.rows.slice(0, EXPENSE_ROW_LIMIT).map((e) => ({
      expense_id: e.id,
      date: e.spent_on,
      ...money(e),
      category: e.category_id ? (categories.get(e.category_id) ?? null) : null,
      person: e.person_id ? (names.get(e.person_id) ?? null) : null,
      note: e.note,
      ...(e.merchant ? { merchant: shopName(e.merchant) } : {}),
      source: e.source,
    })),
  };
}

// ──── list_payments ────

export interface PaymentsInput {
  now: Date;
  appUrl: string;
  members: MemberRow[];
  categories: CategoryRow[];
  payments: UnpaidPaymentRow[];
  paymentOverrides: BillOverrideRow[];
}

/** Unpaid payments, each at its live occurrence, soonest first. */
export function paymentsAnswer(input: PaymentsInput) {
  const today = belgradeToday(input.now).date;
  const overrides = paymentOverridesByKey(input.paymentOverrides);
  const names = namesById(input.members);
  const categories = new Map(input.categories.map((c) => [c.id, c.name]));
  const unpaid = input.payments
    .filter((p) => !p.is_paid)
    // A cancelled live occurrence is not to be paid.
    .filter((p) => overrides.get(paymentOverrideKey(p.id, p.due_date))?.action !== "cancel")
    .map((p) => {
      const due = effectivePaymentDueDate(p.id, p.due_date, overrides);
      const change = overrides.get(paymentOverrideKey(p.id, p.due_date));
      const people = p.payment_participants.map((x) => x.person_id);
      return {
        payment_id: p.id,
        name: p.name,
        ...details(p),
        ...money(p),
        ...(p.is_variable_amount ? { amount_changes: true } : {}),
        category: p.category_id ? (categories.get(p.category_id) ?? null) : null,
        ...(people.length > 0 ? { for: namesOf(people, names) } : {}),
        due_date: due,
        ...(due !== p.due_date
          ? { moved_from: p.due_date, ...(change?.reason ? { move_reason: change.reason } : {}) }
          : {}),
        overdue: isPaymentOverdue(p, overrides, today),
        repeats: paymentRepeat(p),
        ...(p.is_paused ? { paused: true } : {}),
      };
    })
    .sort((a, b) => a.due_date.localeCompare(b.due_date));
  return { today, link: appLinks(input.appUrl).payments, unpaid };
}

// ──── get_budget_month ────

export interface BudgetInput {
  now: Date;
  appUrl: string;
  month: string;
  incomes: BudgetIncome[];
  incomeEntries: BudgetIncomeEntry[];
  expenses: { spent_on: string; amount: number; category_id: string | null }[];
  payments: BudgetPayment[];
  paymentOverrides: PaymentOverrideRow[];
  categories: CategoryRow[];
}

/** Exactly the Budget page's numbers for the month (`computeMonthlyCycle`). */
export function budgetAnswer(input: BudgetInput) {
  const cycle = computeMonthlyCycle({
    month: input.month,
    currentMonth: belgradeToday(input.now).date.slice(0, 7),
    incomes: input.incomes,
    incomeEntries: input.incomeEntries,
    expenses: input.expenses,
    payments: input.payments,
    paymentOverrides: paymentOverridesByKey(input.paymentOverrides),
    categories: input.categories,
  });
  const names = new Map(input.categories.map((c) => [c.id, c.name]));
  return {
    month: input.month,
    tracks_income: cycle.hasIncome,
    income_confirmed_rsd: cycle.confirmedIncome,
    income_expected_rsd: cycle.expectedIncome,
    spent_rsd: cycle.totalSpent,
    remaining_rsd: cycle.remaining,
    projected_unpaid_rsd: cycle.projectedUnpaid,
    projected_remaining_rsd: cycle.projectedRemaining,
    by_category: cycle.perCategory.map((c) => ({
      category: names.get(c.categoryId) ?? c.categoryId,
      category_id: c.categoryId,
      spent_rsd: c.spent,
      limit_rsd: c.limit,
      ...(c.limit && c.limit > 0 ? { used_percent: Math.round(c.pct) } : {}),
    })),
    link: appLinks(input.appUrl).expenses,
  };
}
