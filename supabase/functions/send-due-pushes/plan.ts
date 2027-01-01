// supabase/functions/send-due-pushes/plan.ts
//
// The pure half of send-due-pushes: given every row the job needs plus the
// current instant, decide which pushes are due. No Supabase client, no
// web-push, no Deno globals - so it runs under vitest (see plan.test.ts) and
// the whole timezone / idempotency surface is unit-testable.
//
// `index.ts` is the I/O shell around this: it bulk-loads the rows, calls
// `planDispatch`, claims every planned slot with one `notification_log`
// upsert, sends what the claim granted, and bulk-deletes dead subscriptions.
//
// Six dispatch paths, in the order their results are reported:
//
//   1. digests            - per user, at their configured morning/evening time
//   2. event reminders    - per event, to subscribed family members
//   3. payment reminders  - per unpaid payment, at each recipient's morning time
//   4. activity reminders - per weekly-schedule occurrence, per participant
//   5. external reminders - per mirrored Google event occurrence
//   6. task reminders     - per unresolved task occurrence, timed or all-day
//
// Paths 2-6 fan out per family member but only to members with a push
// subscription (see `claimableSubs` for why that filter must happen before
// the claim).
//
// The digest counts the same six things the app's agenda lists for a day
// (events incl. multi-day spans, mirrored Google events, weekly activities,
// tasks incl. recurring ones, due payments, birthdays) - see `planDigest`.
// Anything the agenda shows but the digest ignores turns into a silent morning
// on a day the user can see is busy, which is exactly how activities went
// unreported until 2026-08.
//
// Idempotency is unchanged: every planned push carries a
// (user_id, kind, ref_id) key that `notification_log` protects with a UNIQUE
// constraint. Planning only decides *what* to claim; the claim itself still
// happens in Postgres.

import {
  type ActivityIndex,
  type ActivityOverrideRow,
  type ActivityRow,
  addDays,
  buildActivityIndex,
  eventLastDay,
  type ExternalEventRow,
  externalVisibleTo,
  localDateISO,
  localTime,
  pad2,
  type ParticipantRow,
  resolveActivityOccurrences,
  sameMonthDay,
  type ScheduleRuleRow,
  type ShiftAnchorRow,
  taskVisibleTo,
} from "../_shared/agenda.ts";
import {
  expandTaskOccurrences,
  type TaskOccurrenceRecord,
  taskOccurrenceKey,
  type TaskSeries,
} from "../_shared/expandTask.ts";
import {
  effectivePaymentDueDate,
  paymentOverrideKey,
  type PaymentOverrideRow,
  paymentOverridesByKey,
} from "../_shared/money.ts";

// The shared rows and helpers keep their old import path for index.ts and
// plan.test.ts.
export type {
  ActivityOccurrence,
  ActivityOverrideRow,
  ActivityRow,
  ExternalEventRow,
  ParticipantRow,
  ScheduleRuleRow,
  ShiftAnchorRow,
} from "../_shared/agenda.ts";
export { addDays, eventLastDay, localDateISO, localTime } from "../_shared/agenda.ts";

export type DigestKind = "morning_digest" | "evening_digest";

export type NotificationKind =
  | DigestKind
  | "event_reminder"
  | "payment_reminder"
  | "activity_reminder"
  | "external_reminder"
  | "task_reminder";

// --- input rows -------------------------------------------------------------

export interface PrefsRow {
  user_id: string;
  morning_enabled: boolean;
  morning_time: string;
  evening_enabled: boolean;
  evening_time: string;
  timezone: string;
}

export interface PushSubRow {
  id: string;
  user_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface ProfileRow {
  id: string;
  family_id: string;
  first_name: string | null;
  last_name: string | null;
}

export interface EventRow {
  id: string;
  family_id: string;
  name: string;
  date: string;
  /** Inclusive last day of the span; null for single-day events. */
  end_date: string | null;
  start_time: string | null;
  remind_minutes_before: number | null;
  /** Set when the event was called off - it stays visible in the UI but must not notify. */
  canceled_at: string | null;
}

export interface PaymentRow {
  id: string;
  family_id: string;
  name: string;
  amount: number;
  due_date: string;
  remind_days_before: number | null;
}

/**
 * A moved or cancelled instalment with its bill, because the bill itself can be
 * due far outside the window that the instalment was moved into.
 */
export interface PaymentChangeRow extends PaymentOverrideRow {
  payments: PaymentRow;
}

export interface BirthdayRow {
  id: string;
  family_id: string;
  name: string;
  birth_date: string;
}

export interface ExternalLocalRow {
  family_id: string;
  ical_uid: string;
  remind_minutes_before: number;
}

/**
 * A `tasks` row. `TaskSeries` carries the recurrence columns the shared walk
 * reads, so the two can never disagree about which fields the rule needs.
 */
export interface TaskRow extends TaskSeries {
  family_id: string;
  name: string;
  /** 'family' = the whole family's, 'personal' = owner_id's alone. Anything else: nobody. */
  scope: string;
  owner_id: string | null;
  /** Null = an all-day task, which reminds `remind_days_before` days ahead instead. */
  due_time: string | null;
  remind_minutes_before: number | null;
  remind_days_before: number | null;
}

/** Everything `loadDispatchContext` pulls, plus the instant being evaluated. */
export interface DispatchInput {
  now: Date;
  force: DigestKind | null;
  prefs: PrefsRow[];
  profiles: ProfileRow[];
  subs: PushSubRow[];
  events: EventRow[];
  payments: PaymentRow[];
  paymentChanges: PaymentChangeRow[];
  birthdays: BirthdayRow[];
  externalLocals: ExternalLocalRow[];
  externalEvents: ExternalEventRow[];
  activities: ActivityRow[];
  schedule: ScheduleRuleRow[];
  participants: ParticipantRow[];
  overrides: ActivityOverrideRow[];
  anchors: ShiftAnchorRow[];
  tasks: TaskRow[];
  taskOccurrences: TaskOccurrenceRecord[];
}

// --- output -----------------------------------------------------------------

export interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
}

/**
 * One (user, kind, ref_id) slot to claim in `notification_log`.
 *
 * The claim is always attempted, even when nothing ends up being sent - that
 * mirrors the pre-refactor code, where the digest path inserted its log row
 * before it knew whether the day had any content.
 */
export interface PlannedClaim {
  userId: string;
  kind: NotificationKind;
  refId: string;
  /** Identifying fields of the response entry for this claim. */
  result: Record<string, unknown>;
  /** What to send once the claim is granted; null means "claim only". */
  push: PushPayload | null;
  /** Reported status when `push` is null (e.g. "nothing_to_send"). */
  emptyStatus: string | null;
  /** Extra response fields, only when the push actually goes out. */
  sentResult?: Record<string, unknown>;
  /** Recipient's subscriptions; empty with a non-null push = no_subscriptions. */
  subs: PushSubRow[];
}

const FAMILY_TZ_DEFAULT = "Europe/Belgrade";
const DEFAULT_MORNING_TIME = "08:00";

/**
 * How far around UTC "today" the bulk reads have to reach. Local dates run
 * from UTC-12 to UTC+14, so a user's *tomorrow* (the evening digest target)
 * can be two days past the UTC date, and their *yesterday* one day behind.
 */
export const EVENT_WINDOW_DAYS_BEFORE = 1;
export const EVENT_WINDOW_DAYS_AFTER = 2;
/** Longest `remind_days_before` preset plus a day of timezone slack. */
export const PAYMENT_WINDOW_DAYS_AFTER = 14;
/**
 * How far ahead task occurrences are projected. An all-day task reminds
 * `remind_days_before` days early, exactly like a payment, so it needs the same
 * reach - and the evening digest's target (local tomorrow) has to be inside it.
 */
export const TASK_WINDOW_DAYS_AFTER = 14;

export function utcDateOf(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export function planDispatch(input: DispatchInput): PlannedClaim[] {
  const idx = buildIndex(input);
  return [
    ...planDigests(input, idx),
    ...planEventReminders(input, idx),
    ...planPaymentReminders(input, idx),
    ...planActivityReminders(input, idx),
    ...planExternalReminders(input, idx),
    ...planTaskReminders(input, idx),
  ];
}

// ---------------------------------------------------------------------------
// Indexes
// ---------------------------------------------------------------------------

interface Index {
  prefsByUser: Map<string, PrefsRow>;
  tzByUser: Map<string, string>;
  profileById: Map<string, ProfileRow>;
  profilesByFamily: Map<string, ProfileRow[]>;
  subsByUser: Map<string, PushSubRow[]>;
  /** Keyed on every day an event covers, not just its start - see buildIndex. */
  eventsByFamilyDate: Map<string, EventRow[]>;
  /** Unpaid bills with the date they are really due on - see duePayments(). */
  duePayments: DuePayment[];
  paymentsByFamilyDate: Map<string, PaymentRow[]>;
  birthdaysByFamily: Map<string, BirthdayRow[]>;
  externalByFamilyDate: Map<string, ExternalEventRow[]>;
  activities: ActivityIndex;
  /** Unresolved task occurrences by `${family_id}|${effectiveDate}`, for the digest. */
  taskInstancesByFamilyDate: Map<string, TaskInstance[]>;
  /** The same instances flat, for the reminder path - it walks the whole window. */
  taskInstances: TaskInstance[];
}

/**
 * One task occurrence a family actually has on a day, after overrides.
 *
 * Shared by the digest (which counts them) and the reminder path (which fires
 * on the ones carrying an offset), so those two can never drift - the same
 * arrangement `resolveActivityOccurrences` has.
 */
export interface TaskInstance {
  task: TaskRow;
  /** Where it shows: its series date unless an override relocated it. */
  effectiveDate: string;
}

function pushInto<T>(map: Map<string, T[]>, key: string, value: T): void {
  const arr = map.get(key);
  if (arr) arr.push(value);
  else map.set(key, [value]);
}

/** A bill on the date it is really due on, after a move. */
interface DuePayment extends PaymentRow {
  /** The month whose list the payments page has it in: a move does not change it. */
  listedIn: string;
}

/**
 * The unpaid bills as the agenda shows them: a moved instalment on its new
 * date, a cancelled one not at all.
 */
function duePayments({ payments, paymentChanges }: DispatchInput): DuePayment[] {
  const changesByKey = paymentOverridesByKey(paymentChanges);
  const byId = new Map<string, PaymentRow>();
  for (const p of [...paymentChanges.map((c) => c.payments), ...payments]) byId.set(p.id, p);

  const due: DuePayment[] = [];
  for (const p of byId.values()) {
    if (changesByKey.get(paymentOverrideKey(p.id, p.due_date))?.action === "cancel") continue;
    due.push({
      ...p,
      due_date: effectivePaymentDueDate(p.id, p.due_date, changesByKey),
      listedIn: p.due_date.slice(0, 7),
    });
  }
  return due;
}

function buildIndex(input: DispatchInput): Index {
  const prefsByUser = new Map(input.prefs.map((p) => [p.user_id, p]));
  const tzByUser = new Map(input.prefs.map((p) => [p.user_id, p.timezone]));
  const profileById = new Map(input.profiles.map((p) => [p.id, p]));

  const profilesByFamily = new Map<string, ProfileRow[]>();
  for (const p of input.profiles) pushInto(profilesByFamily, p.family_id, p);

  const subsByUser = new Map<string, PushSubRow[]>();
  for (const s of input.subs) pushInto(subsByUser, s.user_id, s);

  // A multi-day event belongs to every day of its span, the same way
  // `eventDaySlices` expands it for the agenda - indexing only `date` used to
  // hide an ongoing event from every digest after its first day. The span is
  // clamped to the tick's own window so a pathological end_date can't make
  // this loop long.
  const spanFrom = addDays(utcDateOf(input.now), -EVENT_WINDOW_DAYS_BEFORE);
  const spanTo = addDays(utcDateOf(input.now), EVENT_WINDOW_DAYS_AFTER);
  const eventsByFamilyDate = new Map<string, EventRow[]>();
  for (const e of input.events) {
    // Canceled events stay in the table (the UI shows them struck through)
    // but must not appear in a digest count or fire a reminder.
    if (e.canceled_at) continue;
    const last = eventLastDay(e);
    for (
      let day = e.date < spanFrom ? spanFrom : e.date;
      day <= last && day <= spanTo;
      day = addDays(day, 1)
    ) {
      pushInto(eventsByFamilyDate, `${e.family_id}|${day}`, e);
    }
  }

  const unpaid = duePayments(input);
  const paymentsByFamilyDate = new Map<string, PaymentRow[]>();
  for (const p of unpaid) pushInto(paymentsByFamilyDate, `${p.family_id}|${p.due_date}`, p);

  const birthdaysByFamily = new Map<string, BirthdayRow[]>();
  for (const b of input.birthdays) pushInto(birthdaysByFamily, b.family_id, b);

  const externalByFamilyDate = new Map<string, ExternalEventRow[]>();
  for (const x of input.externalEvents) {
    pushInto(externalByFamilyDate, `${x.family_id}|${x.local_date}`, x);
  }

  // Tasks cannot be bucketed by a column the way events and payments are: a
  // recurring task's `due_date` is only the series ANCHOR, so the dates it
  // actually lands on have to be projected. The whole tick's window is expanded
  // once here, and both the digest and the reminder path read the result.
  const occurrencesByKey = new Map<string, TaskOccurrenceRecord[]>();
  for (const o of input.taskOccurrences) {
    pushInto(occurrencesByKey, taskOccurrenceKey(o.task_id, o.occurrence_date), o);
  }
  const taskFrom = addDays(utcDateOf(input.now), -EVENT_WINDOW_DAYS_BEFORE);
  const taskTo = addDays(utcDateOf(input.now), TASK_WINDOW_DAYS_AFTER);
  const taskInstancesByFamilyDate = new Map<string, TaskInstance[]>();
  const taskInstances: TaskInstance[] = [];
  for (const t of input.tasks) {
    for (const inst of expandTaskOccurrences(t, taskFrom, taskTo, occurrencesByKey)) {
      // A resolved occurrence is neither counted nor nagged about: ticked off is
      // done, and 'skipped' means "not needed this time" - the agenda drops it
      // too. Everything else counts, including one nobody has got to yet.
      if (inst.isDone || inst.isSkipped) continue;
      const instance: TaskInstance = { task: t, effectiveDate: inst.effectiveDate };
      taskInstances.push(instance);
      pushInto(taskInstancesByFamilyDate, `${t.family_id}|${inst.effectiveDate}`, instance);
    }
  }

  return {
    prefsByUser,
    tzByUser,
    profileById,
    profilesByFamily,
    subsByUser,
    eventsByFamilyDate,
    duePayments: unpaid,
    paymentsByFamilyDate,
    birthdaysByFamily,
    externalByFamilyDate,
    activities: buildActivityIndex(input),
    taskInstancesByFamilyDate,
    taskInstances,
  };
}

/**
 * Subscriptions for a family member who may take a `notification_log` claim,
 * or null when the member must be skipped BEFORE the claim.
 *
 * Skipping sub-less members up front is load-bearing, not an optimisation:
 * kid profiles exist in `profiles` without an `auth.users` row, and
 * `notification_log.user_id` references `auth.users`, so a claim for them is
 * rejected - and because `index.ts` claims the whole tick in one batched
 * upsert, that single bad row used to void every push of the minute.
 * Subscription holders are always safe: `push_subscriptions.user_id` carries
 * the same FK, so a sub proves the auth user exists. Digests don't need this
 * guard - their recipients come from `notification_preferences`, which is
 * FK'd to `auth.users` too.
 */
function claimableSubs(idx: Index, memberId: string): PushSubRow[] | null {
  const subs = idx.subsByUser.get(memberId);
  return subs !== undefined && subs.length > 0 ? subs : null;
}

// ---------------------------------------------------------------------------
// 1. Digests
// ---------------------------------------------------------------------------

function planDigests(input: DispatchInput, idx: Index): PlannedClaim[] {
  const out: PlannedClaim[] = [];
  // Only users who opted into at least one digest are candidates - `force`
  // skips the clock check, not the opt-in.
  for (const pref of input.prefs) {
    if (!pref.morning_enabled && !pref.evening_enabled) continue;

    if (pref.morning_enabled || input.force === "morning_digest") {
      if (
        input.force === "morning_digest" ||
        isCurrentMinute(pref.timezone, pref.morning_time, input.now)
      ) {
        out.push(planDigest(input, idx, pref, "morning_digest"));
      }
    }
    if (pref.evening_enabled || input.force === "evening_digest") {
      if (
        input.force === "evening_digest" ||
        isCurrentMinute(pref.timezone, pref.evening_time, input.now)
      ) {
        out.push(planDigest(input, idx, pref, "evening_digest"));
      }
    }
  }
  return out;
}

function planDigest(
  input: DispatchInput,
  idx: Index,
  pref: PrefsRow,
  kind: DigestKind,
): PlannedClaim {
  const todayLocal = localDateISO(pref.timezone, input.now);
  const targetDate = kind === "morning_digest" ? todayLocal : addDays(todayLocal, 1);
  const summaryNoun = kind === "morning_digest" ? "Danas" : "Sutra";
  const title = kind === "morning_digest" ? "Dobro jutro" : "Pregled za sutra";

  const base = {
    userId: pref.user_id,
    kind,
    refId: targetDate,
    result: { user_id: pref.user_id, kind },
    subs: idx.subsByUser.get(pref.user_id) ?? [],
  };

  const familyId = idx.profileById.get(pref.user_id)?.family_id;
  if (!familyId) {
    return { ...base, push: null, emptyStatus: "no_family" };
  }

  // The six sources here are exactly what the app's agenda shows for a day
  // (see useAgenda) - a digest that counted fewer stayed silent on days the
  // user could plainly see were busy.
  const nativeEvents = idx.eventsByFamilyDate.get(`${familyId}|${targetDate}`) ?? [];
  const mirrored = (idx.externalByFamilyDate.get(`${familyId}|${targetDate}`) ?? []).filter((x) =>
    externalVisibleTo(x, pref.user_id),
  );
  // Mirrored Google events read as ordinary events to the user, so they share
  // the event count rather than getting a category of their own.
  const eventCount = nativeEvents.length + mirrored.length;
  const payments = idx.paymentsByFamilyDate.get(`${familyId}|${targetDate}`) ?? [];
  const birthdays = (idx.birthdaysByFamily.get(familyId) ?? []).filter((b) =>
    sameMonthDay(b.birth_date, targetDate),
  );
  // One entry per (rule, participant) - the same granularity the agenda lists,
  // so two kids at the same practice read as two items in both places.
  const activityCount = resolveActivityOccurrences(
    idx.activities,
    familyId,
    targetDate,
    pref.timezone,
  ).length;
  // One entry per (task, occurrence) - a recurring chore counts once for the
  // day, however many people it is assigned to, which is how the Danas screen
  // draws it. A personal task counts for its owner alone.
  const taskCount = (idx.taskInstancesByFamilyDate.get(`${familyId}|${targetDate}`) ?? []).filter(
    (i) => taskVisibleTo(i.task, pref.user_id),
  ).length;

  if (
    eventCount === 0 &&
    payments.length === 0 &&
    birthdays.length === 0 &&
    activityCount === 0 &&
    taskCount === 0
  ) {
    return { ...base, push: null, emptyStatus: "nothing_to_send" };
  }

  const counts: string[] = [];
  if (eventCount) counts.push(`${eventCount} ${plural(eventCount, "događaj", "događaja")}`);
  if (activityCount)
    counts.push(`${activityCount} ${plural(activityCount, "aktivnost", "aktivnosti")}`);
  // "zadatak" needs the paucal form the other four nouns happen not to need:
  // 2 zadatka but 5 zadataka, where "događaj" is "događaja" for both.
  if (taskCount)
    counts.push(`${taskCount} ${pluralPaucal(taskCount, "zadatak", "zadatka", "zadataka")}`);
  if (payments.length)
    counts.push(`${payments.length} ${plural(payments.length, "plaćanje", "plaćanja")}`);
  if (birthdays.length)
    counts.push(`${birthdays.length} ${plural(birthdays.length, "rođendan", "rođendana")}`);

  const body = `${summaryNoun}: ${counts.join(", ")}.`;

  return {
    ...base,
    push: { title, body, url: "/", tag: `${kind}-${targetDate}` },
    emptyStatus: null,
    sentResult: { ref_id: targetDate, body },
  };
}

// ---------------------------------------------------------------------------
// 2. Event reminders
// ---------------------------------------------------------------------------
//
// Idempotency key `<event_id>:<YYYY-MM-DD>:<HH:MM>-<minutes>m`: the day, the
// start and the offset are in it, so an event that is moved, or gets another
// reminder, after its first push went out reminds again.

function planEventReminders(input: DispatchInput, idx: Index): PlannedClaim[] {
  const utcToday = utcDateOf(input.now);
  const reminderWindow = new Set([addDays(utcToday, -1), utcToday, addDays(utcToday, 1)]);

  const out: PlannedClaim[] = [];
  for (const ev of input.events) {
    if (ev.canceled_at) continue;
    if (ev.remind_minutes_before == null || ev.start_time == null) continue;
    // Reminders fire off the start day only: on a multi-day span `start_time`
    // belongs to the first day, and later days are all-day continuations.
    if (!reminderWindow.has(ev.date)) continue;

    const members = idx.profilesByFamily.get(ev.family_id) ?? [];
    if (members.length === 0) continue;

    const fire = eventLocalFireTime(ev.date, ev.start_time, ev.remind_minutes_before);
    for (const member of members) {
      const subs = claimableSubs(idx, member.id);
      if (!subs) continue; // no push -> not a recipient (see claimableSubs)
      const tz = idx.tzByUser.get(member.id) ?? FAMILY_TZ_DEFAULT;
      if (localDateISO(tz, input.now) !== fire.date || localTime(tz, input.now) !== fire.time) {
        continue;
      }
      const startHHMM = ev.start_time.slice(0, 5);
      const refId = `${ev.id}:${ev.date}:${startHHMM}-${ev.remind_minutes_before}m`;
      out.push({
        userId: member.id,
        kind: "event_reminder",
        refId,
        result: { user_id: member.id, kind: "event_reminder", event_id: ev.id },
        push: {
          title: ev.name,
          body: `Počinje za ${ev.remind_minutes_before} min (u ${startHHMM}).`,
          url: "/events",
          tag: `event-reminder-${refId}`,
        },
        emptyStatus: null,
        subs,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 3. Payment reminders
// ---------------------------------------------------------------------------
//
// Idempotency key `<payment_id>:<YYYY-MM-DD>:<days>d`, with the date the
// instalment is really due on: one that is moved, or gets another reminder,
// after its first push went out reminds again.

function planPaymentReminders(input: DispatchInput, idx: Index): PlannedClaim[] {
  const out: PlannedClaim[] = [];
  for (const pay of idx.duePayments) {
    if (pay.remind_days_before == null) continue;

    const members = idx.profilesByFamily.get(pay.family_id) ?? [];
    if (members.length === 0) continue;

    const fireDate = addDays(pay.due_date, -pay.remind_days_before);
    const refId = `${pay.id}:${pay.due_date}:${pay.remind_days_before}d`;

    for (const member of members) {
      const subs = claimableSubs(idx, member.id);
      if (!subs) continue; // no push -> not a recipient (see claimableSubs)
      // morning_time + timezone live on notification_preferences; a user who
      // never opened settings falls back to the table defaults.
      const pref = idx.prefsByUser.get(member.id);
      const tz = pref?.timezone ?? FAMILY_TZ_DEFAULT;
      const fireHHMM = (pref?.morning_time ?? DEFAULT_MORNING_TIME).slice(0, 5);

      if (localDateISO(tz, input.now) !== fireDate || localTime(tz, input.now) !== fireHHMM) {
        continue;
      }

      out.push({
        userId: member.id,
        kind: "payment_reminder",
        refId,
        result: { user_id: member.id, kind: "payment_reminder", payment_id: pay.id },
        push: {
          title: pay.name,
          body: paymentReminderBody(pay),
          // The payments page opens on this month, and a bill it lists in another
          // one would not be there. The calendar has it on its day.
          url:
            pay.listedIn === fireDate.slice(0, 7) ? "/payments" : `/calendar?day=${pay.due_date}`,
          tag: `payment-reminder-${refId}`,
        },
        emptyStatus: null,
        subs,
      });
    }
  }
  return out;
}

function paymentReminderBody(pay: PaymentRow): string {
  const amount = formatAmount(pay.amount);
  if (pay.remind_days_before === 0) return `Dospeva danas: ${amount} RSD.`;
  if (pay.remind_days_before === 1) return `Dospeva sutra: ${amount} RSD.`;
  return `Dospeva za ${pay.remind_days_before} dana: ${amount} RSD.`;
}

function formatAmount(amount: number): string {
  // Serbian thousands separator is ".", and these amounts are always
  // whole-RSD in this app - keep formatting minimal and locale-correct.
  return new Intl.NumberFormat("sr-RS", { maximumFractionDigits: 0 }).format(amount);
}

// ---------------------------------------------------------------------------
// 4. Activity reminders
// ---------------------------------------------------------------------------
//
// Activities are weekly recurring schedules with multi-person participants
// and per-occurrence overrides. To decide if a reminder fires *now*, we
// resolve the day with the shared copy of the frontend resolver
// (`resolveActivityOccurrences` in _shared/agenda.ts; Deno can't import
// frontend utils) and then match against each recipient's local clock.
//
// Idempotency key `<schedule_id>:<YYYY-MM-DD>:<person_id>:<HH:MM>-<minutes>m`,
// so the same rule firing in different weeks logs independently and each
// participant claims their own slot. The start and the offset are in it for the
// same reason as an event's: a termin that is moved, or gets another reminder,
// after its first push went out reminds again.

function planActivityReminders(input: DispatchInput, idx: Index): PlannedClaim[] {
  const aidx = idx.activities;
  if (aidx.familyIds.size === 0) return [];

  // Pick a "family timezone" for the day-of-week, override and every-N-weeks
  // lookups. Any auth user's tz works because we assume family members share a
  // locale; falls back to Belgrade so kid-only activities still resolve.
  const familyTz = (familyId: string): string => {
    for (const p of idx.profilesByFamily.get(familyId) ?? []) {
      const tz = idx.tzByUser.get(p.id);
      if (tz) return tz;
    }
    return FAMILY_TZ_DEFAULT;
  };

  const out: PlannedClaim[] = [];
  for (const familyId of aidx.familyIds) {
    const tz = familyTz(familyId);
    const familyToday = localDateISO(tz, input.now);
    for (const occ of resolveActivityOccurrences(aidx, familyId, familyToday, tz)) {
      // Activities without an offset still count towards a digest, they just
      // have no reminder of their own.
      const remindMinutes = occ.activity.remind_minutes_before;
      if (remindMinutes == null) continue;
      out.push(
        ...planActivityOccurrence(
          input,
          idx,
          occ.activity,
          remindMinutes,
          occ.personId,
          occ.scheduleId,
          occ.date,
          occ.startTime,
        ),
      );
    }
  }
  return out;
}

/**
 * Fan one occurrence out to every push-subscribed family member.
 *
 * The participant is who the activity is FOR (often a kid without a login);
 * the recipients are whoever in the family actually has push subscriptions
 * (typically the parents). Members without a subscription are skipped before
 * the claim, so they never take a `notification_log` slot.
 *
 * Body wording flips based on whether the recipient is also the participant -
 * "Trening fudbala" for self, "Lucija • Trening fudbala" for a parent
 * receiving a kid's reminder.
 */
function planActivityOccurrence(
  input: DispatchInput,
  idx: Index,
  activity: ActivityRow,
  /** Already narrowed to non-null by the caller - see planActivityReminders. */
  remindMinutes: number,
  participantPersonId: string,
  scheduleId: string,
  occurrenceDate: string,
  effectiveStart: string,
): PlannedClaim[] {
  const refId = `${scheduleId}:${occurrenceDate}:${participantPersonId}:${effectiveStart}-${remindMinutes}m`;
  const participant = idx.profileById.get(participantPersonId);
  const participantName = participant
    ? [participant.first_name, participant.last_name].filter(Boolean).join(" ").trim()
    : "";

  const fire = eventLocalFireTime(occurrenceDate, effectiveStart, remindMinutes);
  const out: PlannedClaim[] = [];

  for (const recipient of idx.profilesByFamily.get(activity.family_id) ?? []) {
    const subs = claimableSubs(idx, recipient.id);
    if (!subs) continue; // no push -> not a recipient (see claimableSubs)

    const recipientTz = idx.tzByUser.get(recipient.id) ?? FAMILY_TZ_DEFAULT;
    if (
      localDateISO(recipientTz, input.now) !== fire.date ||
      localTime(recipientTz, input.now) !== fire.time
    ) {
      continue;
    }

    const isForSelf = recipient.id === participantPersonId;
    const title =
      isForSelf || !participantName ? activity.name : `${participantName} • ${activity.name}`;

    out.push({
      userId: recipient.id,
      kind: "activity_reminder",
      refId,
      result: { user_id: recipient.id, kind: "activity_reminder", ref_id: refId },
      push: {
        title,
        body: `Počinje za ${remindMinutes} min (u ${effectiveStart}).`,
        url: "/activities",
        tag: `activity-reminder-${refId}-${recipient.id}`,
      },
      emptyStatus: null,
      subs,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 5. External (mirrored Google) reminders
// ---------------------------------------------------------------------------
//
// The reminder offset lives on external_event_local (per family + ical_uid);
// the fire time comes from the matching mirrored event instance(s) in
// external_calendar_events. Recurring events share an ical_uid, so the
// reminder applies to each occurrence. Only TIMED events get reminders
// (all-day has no start). ref_id `<ical_uid>:<local_date>:<HH:MM>-<minutes>m` is
// stable across re-syncs (the event row's own id is not), so an occurrence fires
// exactly once, unless it is moved or gets another reminder after that.

function planExternalReminders(input: DispatchInput, idx: Index): PlannedClaim[] {
  if (input.externalLocals.length === 0) return [];

  const remindByKey = new Map<string, number>();
  for (const r of input.externalLocals) {
    remindByKey.set(`${r.family_id}|${r.ical_uid}`, r.remind_minutes_before);
  }

  const out: PlannedClaim[] = [];
  for (const ev of input.externalEvents) {
    // All-day mirrored events have no start: they count in a digest but there
    // is no clock to fire a reminder against.
    if (ev.start_time == null) continue;
    const remind = remindByKey.get(`${ev.family_id}|${ev.ical_uid}`);
    if (remind == null) continue;

    const members = idx.profilesByFamily.get(ev.family_id) ?? [];
    if (members.length === 0) continue;

    const fire = eventLocalFireTime(ev.local_date, ev.start_time, remind);
    const startHHMM = ev.start_time.slice(0, 5);
    const refId = `${ev.ical_uid}:${ev.local_date}:${startHHMM}-${remind}m`;

    for (const member of members) {
      // The reminder offset lives on a family-scoped row, so without this the
      // owner setting a reminder on a private calendar would push its title to
      // everyone in the family.
      if (!externalVisibleTo(ev, member.id)) continue;
      const subs = claimableSubs(idx, member.id);
      if (!subs) continue; // no push -> not a recipient (see claimableSubs)
      const tz = idx.tzByUser.get(member.id) ?? FAMILY_TZ_DEFAULT;
      if (localDateISO(tz, input.now) !== fire.date || localTime(tz, input.now) !== fire.time) {
        continue;
      }
      out.push({
        userId: member.id,
        kind: "external_reminder",
        refId,
        result: { user_id: member.id, kind: "external_reminder", ref_id: refId },
        push: {
          title: ev.title ?? "Google događaj",
          body: `Počinje za ${remind} min (u ${startHHMM}).`,
          url: "/calendar?view=agenda",
          tag: `external-reminder-${refId}`,
        },
        emptyStatus: null,
        subs,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 6. Task reminders
// ---------------------------------------------------------------------------
//
// Two offsets, the same split events and payments already have:
//
//   due_time set  -> `remind_minutes_before` before that minute, like an event
//   all-day       -> `remind_days_before` days ahead at the recipient's own
//                    morning time, like a payment
//
// Recipients are every push-subscribed member of the family, again like events
// and payments - `task_assignees` says who the chore is FOR, not who gets told
// about it (a child usually has no login at all). The one narrowing is
// `taskVisibleTo`: a personal task never leaves its owner.
//
// The idempotency key is `<task_id>:<date>:<offset>`. The date is the day the
// occurrence shows on, so one that is moved after its push went out reminds
// again there, and two of one task on the same day remind once: both pushes
// would say the same. It holds the time and the offset ("18:00-30m", or "2d"
// for an all-day task), so a reminder the family sets anew after the first one
// went out still goes out.

function planTaskReminders(input: DispatchInput, idx: Index): PlannedClaim[] {
  const out: PlannedClaim[] = [];
  for (const inst of idx.taskInstances) {
    const task = inst.task;
    const timed = task.due_time != null;
    const remindMinutes = task.remind_minutes_before;
    const remindDays = task.remind_days_before;
    if (timed ? remindMinutes == null : remindDays == null) continue;

    const members = idx.profilesByFamily.get(task.family_id) ?? [];
    if (members.length === 0) continue;

    const offset = timed ? `${task.due_time?.slice(0, 5)}-${remindMinutes}m` : `${remindDays}d`;
    const refId = `${task.id}:${inst.effectiveDate}:${offset}`;
    // A timed task has a wall clock to count back from; an all-day one lands on
    // whatever morning time the recipient set, so its fire time is per member.
    const timedFire =
      timed && task.due_time != null && remindMinutes != null
        ? eventLocalFireTime(inst.effectiveDate, task.due_time, remindMinutes)
        : null;
    const allDayFireDate =
      !timed && remindDays != null ? addDays(inst.effectiveDate, -remindDays) : null;

    for (const member of members) {
      // Service-role read - RLS is not doing this for us. See taskVisibleTo.
      if (!taskVisibleTo(task, member.id)) continue;
      const subs = claimableSubs(idx, member.id);
      if (!subs) continue; // no push -> not a recipient (see claimableSubs)

      const pref = idx.prefsByUser.get(member.id);
      const tz = pref?.timezone ?? FAMILY_TZ_DEFAULT;
      const fireDate = timedFire ? timedFire.date : allDayFireDate;
      const fireTime = timedFire
        ? timedFire.time
        : (pref?.morning_time ?? DEFAULT_MORNING_TIME).slice(0, 5);
      if (localDateISO(tz, input.now) !== fireDate || localTime(tz, input.now) !== fireTime) {
        continue;
      }

      out.push({
        userId: member.id,
        kind: "task_reminder",
        refId,
        result: { user_id: member.id, kind: "task_reminder", ref_id: refId },
        push: {
          title: task.name,
          body: timed
            ? taskTimedBody(task.due_time, remindMinutes)
            : taskAllDayBody(remindDays ?? 0),
          url: "/tasks",
          tag: `task-reminder-${refId}`,
        },
        emptyStatus: null,
        subs,
      });
    }
  }
  return out;
}

function taskTimedBody(dueTime: string | null, remindMinutes: number | null): string {
  const hhmm = (dueTime ?? "00:00").slice(0, 5);
  if (remindMinutes == null || remindMinutes <= 0) return `Dospeva u ${hhmm}.`;
  return `Dospeva za ${remindMinutes} min (u ${hhmm}).`;
}

function taskAllDayBody(remindDays: number): string {
  if (remindDays <= 0) return "Dospeva danas.";
  if (remindDays === 1) return "Dospeva sutra.";
  return `Dospeva za ${remindDays} dana.`;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/**
 * Given an item's date + start_time + offset, return the wall-clock date+time
 * of the reminder. Handles day-rollover when an item near midnight has an
 * offset that crosses the previous day boundary (e.g. 00:15 start with
 * `remind_minutes_before=30` -> previous day 23:45).
 */
export function eventLocalFireTime(
  eventDate: string,
  startTimeHHMMSS: string,
  remindMinutesBefore: number,
): { date: string; time: string } {
  const [h, m] = startTimeHHMMSS.split(":").map(Number);
  const totalMinutes = h * 60 + m - remindMinutesBefore;
  if (totalMinutes >= 0) {
    return {
      date: eventDate,
      time: `${pad2(Math.floor(totalMinutes / 60))}:${pad2(totalMinutes % 60)}`,
    };
  }
  const prev = addDays(eventDate, -1);
  const prevMinutes = 24 * 60 + totalMinutes;
  return { date: prev, time: `${pad2(Math.floor(prevMinutes / 60))}:${pad2(prevMinutes % 60)}` };
}

function isCurrentMinute(tz: string, pgTime: string, now: Date): boolean {
  // Postgres TIME can come back as "HH:MM:SS"; the digest setting is a
  // wall-clock time, so we only care about the HH:MM portion.
  return localTime(tz, now) === pgTime.slice(0, 5);
}

function plural(n: number, singular: string, many: string): string {
  return n === 1 ? singular : many;
}

/**
 * Serbian counting for a noun whose paucal (2-4) and plural (5+) forms differ:
 * 1 zadatak, 2 zadatka, 5 zadataka, and again 21 zadatak / 22 zadatka, while
 * the teens all take the plural (11 zadataka).
 */
function pluralPaucal(n: number, one: string, few: string, many: string): string {
  const mod100 = n % 100;
  const mod10 = n % 10;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}
