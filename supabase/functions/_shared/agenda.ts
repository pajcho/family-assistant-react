// supabase/functions/_shared/agenda.ts
//
// The per-day agenda resolution two edge functions share: `send-due-pushes`
// (digests and reminders) and `mcp` (the AI app's `get_agenda`). It answers
// "what does this family have on this day" for the weekly activities, and holds
// the small date helpers and visibility rules around it. The app's own
// resolver is `resolveBlocksInRange` in src/utils/activity.ts; Deno cannot
// import across the frontend boundary, so the rules are restated here once and
// both functions read this copy, which keeps the push job and the AI app from
// drifting apart. agenda.parity.test.ts keeps this copy and the app's in step.
//
// Pure: no Supabase client, no Deno globals, so vitest runs it as is (see
// send-due-pushes/plan.test.ts, which exercises it through `planDispatch`).

// --- rows -------------------------------------------------------------------

export interface ActivityRow {
  id: string;
  family_id: string;
  name: string;
  active_from: string | null;
  active_to: string | null;
  is_paused: boolean;
  /** Null = the activity still shows up in a digest, it just has no reminder. */
  remind_minutes_before: number | null;
  created_at: string;
}

export interface ScheduleRuleRow {
  id: string;
  activity_id: string;
  day_of_week: number;
  start_time: string;
  end_time: string;
  week_pattern: "every" | "A" | "B";
  recurrence_interval_weeks: number;
}

export interface ParticipantRow {
  activity_id: string;
  person_id: string;
}

export interface ActivityOverrideRow {
  id: string;
  schedule_id: string;
  person_id: string;
  date: string;
  action: "cancel" | "reschedule";
  override_start_time: string | null;
  override_end_time: string | null;
  override_date: string | null;
  /** The member's note on the change. Only `mcp` reads it. */
  note?: string | null;
}

export interface ShiftAnchorRow {
  person_id: string;
  anchor_week_start: string;
  anchor_shift: "morning" | "afternoon";
  flip_interval_weeks: number;
  is_alternating: boolean;
}

export interface ExternalEventRow {
  id: string;
  family_id: string;
  title: string | null;
  local_date: string;
  /** Null for all-day events - those count in a digest but never fire a reminder. */
  start_time: string | null;
  ical_uid: string;
  /** 'family' = whole family, 'private' = owner only. Anything else: nobody. */
  visibility: string;
  owner_user_id: string | null;
}

// --- visibility -------------------------------------------------------------

/**
 * Who may see a mirrored Google event. `send-due-pushes` reads with the secret
 * key, which bypasses RLS, so the "Read mirrored calendar events" policy has to
 * be re-applied by hand - otherwise a private calendar's event titles leak to
 * the rest of the family through digests and reminder pushes. `mcp` reads
 * under RLS and applies it again anyway, so a policy change cannot widen what
 * an AI app sees.
 */
export function externalVisibleTo(
  x: Pick<ExternalEventRow, "visibility" | "owner_user_id">,
  userId: string,
): boolean {
  if (x.visibility === "family") return true;
  return x.visibility === "private" && x.owner_user_id === userId;
}

/**
 * Who may see a task. Same hazard as `externalVisibleTo` above: the "Users
 * view accessible tasks" policy, re-applied by hand. Without it a personal
 * task - whose entire point is that the rest of the family cannot see it -
 * would put its title on every family member's lock screen and count in their
 * digests.
 *
 * `scope` is trustworthy on its own, without looking at the parent list:
 * `set_task_defaults()` forces a listed task's scope to its list's scope on
 * INSERT and `cascade_list_scope_to_tasks` re-stamps it when the list flips
 * (see 20260811000000_tasks.sql). Unknown values fail CLOSED.
 */
export function taskVisibleTo(
  t: { scope: string; owner_id: string | null },
  userId: string,
): boolean {
  if (t.scope === "family") return true;
  return t.scope === "personal" && t.owner_id !== null && t.owner_id === userId;
}

/** Inclusive last day of an event's span - `date` itself when single-day. */
export function eventLastDay(e: { date: string; end_date: string | null }): string {
  // Defensive `>` guard mirrors utils/event.ts: a bad row degrades to
  // single-day rather than to an empty or backwards span.
  return e.end_date && e.end_date > e.date ? e.end_date : e.date;
}

// --- weekly activities ------------------------------------------------------

/** Everything the weekly-activity resolver needs, prebuilt once per run. */
export interface ActivityIndex {
  activityById: Map<string, ActivityRow>;
  ruleById: Map<string, ScheduleRuleRow>;
  rulesByFamily: Map<string, ScheduleRuleRow[]>;
  personsByActivity: Map<string, string[]>;
  anchorByPerson: Map<string, ShiftAnchorRow>;
  overrideByKey: Map<string, ActivityOverrideRow>;
  /** Reschedules that land on a different date than the rule's own occurrence. */
  movedHere: ActivityOverrideRow[];
  familyIds: Set<string>;
}

/** The rows the activity index is built from. Paused activities are filtered out by the caller. */
export interface ActivityInput {
  activities: ActivityRow[];
  schedule: ScheduleRuleRow[];
  participants: ParticipantRow[];
  overrides: ActivityOverrideRow[];
  anchors: ShiftAnchorRow[];
}

export function buildActivityIndex(input: ActivityInput): ActivityIndex {
  const activityById = new Map(input.activities.map((a) => [a.id, a]));
  const ruleById = new Map(input.schedule.map((r) => [r.id, r]));
  const anchorByPerson = new Map(input.anchors.map((a) => [a.person_id, a]));

  const rulesByFamily = new Map<string, ScheduleRuleRow[]>();
  const familyIds = new Set<string>();
  for (const rule of input.schedule) {
    const activity = activityById.get(rule.activity_id);
    if (!activity) continue;
    pushInto(rulesByFamily, activity.family_id, rule);
    familyIds.add(activity.family_id);
  }

  const personsByActivity = new Map<string, string[]>();
  for (const p of input.participants) pushInto(personsByActivity, p.activity_id, p.person_id);

  const overrideByKey = new Map<string, ActivityOverrideRow>();
  const movedHere: ActivityOverrideRow[] = [];
  for (const o of input.overrides) {
    overrideByKey.set(activityOverrideKey(o.schedule_id, o.date, o.person_id), o);
    if (o.action === "reschedule" && o.override_date && o.override_date !== o.date) {
      movedHere.push(o);
      const activity = activityById.get(ruleById.get(o.schedule_id)?.activity_id ?? "");
      if (activity) familyIds.add(activity.family_id);
    }
  }

  return {
    activityById,
    ruleById,
    rulesByFamily,
    personsByActivity,
    anchorByPerson,
    overrideByKey,
    movedHere,
    familyIds,
  };
}

/**
 * One (rule, participant) termin the rules put on a day, with the override
 * for that day attached but NOT applied: a cancelled or moved-away termin is
 * still here. Callers decide how a change shows.
 */
export interface RuleTermin {
  activity: ActivityRow;
  rule: ScheduleRuleRow;
  personId: string;
  /** The day the rule puts the termin on; overrides are keyed by it. */
  date: string;
  override: ActivityOverrideRow | null;
}

/**
 * Pass 1: every (rule, participant) whose rule fires on `date`, a day in the
 * time zone `tz`.
 */
export function ruleTerminsOn(
  aidx: ActivityIndex,
  familyId: string,
  date: string,
  tz: string,
): RuleTermin[] {
  const out: RuleTermin[] = [];
  for (const rule of aidx.rulesByFamily.get(familyId) ?? []) {
    const activity = aidx.activityById.get(rule.activity_id);
    if (!activity) continue;
    const persons = aidx.personsByActivity.get(activity.id);
    if (!persons || persons.length === 0) continue;

    for (const personId of persons) {
      if (!matchesRuleOnDate(activity, rule, aidx.anchorByPerson.get(personId), date, tz)) {
        continue;
      }
      const override = aidx.overrideByKey.get(activityOverrideKey(rule.id, date, personId)) ?? null;
      out.push({ activity, rule, personId, date, override });
    }
  }
  return out;
}

/** A termin a reschedule moved onto a day from another one. */
export interface MovedTermin {
  activity: ActivityRow;
  rule: ScheduleRuleRow;
  personId: string;
  /** The reschedule, with `override_date` and both new times set. */
  override: ActivityOverrideRow;
}

/** Pass 2: termins moved onto `date` from another day. */
export function terminsMovedOnto(
  aidx: ActivityIndex,
  familyId: string,
  date: string,
): MovedTermin[] {
  const out: MovedTermin[] = [];
  for (const ov of aidx.movedHere) {
    if (ov.override_date !== date) continue;
    if (!ov.override_start_time || !ov.override_end_time) continue;

    const rule = aidx.ruleById.get(ov.schedule_id);
    if (!rule) continue;
    const activity = aidx.activityById.get(rule.activity_id);
    if (!activity || activity.family_id !== familyId) continue;
    if (activity.active_from && date < activity.active_from) continue;
    if (activity.active_to && date > activity.active_to) continue;
    // Participant might have been removed from the activity after the
    // override was set - same silent-skip semantic as the frontend resolver.
    const persons = aidx.personsByActivity.get(activity.id);
    if (!persons?.includes(ov.person_id)) continue;

    out.push({ activity, rule, personId: ov.person_id, override: ov });
  }
  return out;
}

/**
 * Is a reschedule a same-day time change? Only when it does not name another
 * date and both new times are written: a half-written override falls back to
 * the rule's times in the app, so it has to here too.
 */
export function sameDayReschedule(
  override: ActivityOverrideRow | null,
  date: string,
): { start: string; end: string } | null {
  if (!override || override.action !== "reschedule") return null;
  if (override.override_date && override.override_date !== date) return null;
  if (!override.override_start_time || !override.override_end_time) return null;
  return {
    start: override.override_start_time.slice(0, 5),
    end: override.override_end_time.slice(0, 5),
  };
}

/** Does a reschedule move the termin off `date` to another day? */
export function movedAway(override: ActivityOverrideRow | null, date: string): boolean {
  return (
    override?.action === "reschedule" && !!override.override_date && override.override_date !== date
  );
}

/**
 * One weekly-activity occurrence that actually happens on a day, after
 * overrides - one entry per (rule, participant), which is exactly one row on
 * the app's agenda for that day.
 */
export interface ActivityOccurrence {
  activity: ActivityRow;
  scheduleId: string;
  personId: string;
  date: string;
  /** HH:MM after any same-day reschedule. */
  startTime: string;
}

/**
 * Every weekly-activity occurrence a family actually has on `date`, a day in
 * the time zone `tz`: cancelled and moved-away termins are dropped, same-day
 * reschedules take their new start, and termins moved here from another day
 * are added.
 *
 * Shared by the digest (which counts them) and the reminder path (which fires
 * on the ones carrying `remind_minutes_before`), so the two can never drift.
 */
export function resolveActivityOccurrences(
  aidx: ActivityIndex,
  familyId: string,
  date: string,
  tz: string,
): ActivityOccurrence[] {
  const out: ActivityOccurrence[] = [];

  for (const t of ruleTerminsOn(aidx, familyId, date, tz)) {
    if (t.override?.action === "cancel") continue;
    if (movedAway(t.override, date)) continue; // shows up on its new day via pass 2
    const startTime = sameDayReschedule(t.override, date)?.start ?? t.rule.start_time.slice(0, 5);
    out.push({
      activity: t.activity,
      scheduleId: t.rule.id,
      personId: t.personId,
      date,
      startTime,
    });
  }

  for (const m of terminsMovedOnto(aidx, familyId, date)) {
    out.push({
      activity: m.activity,
      scheduleId: m.rule.id,
      personId: m.personId,
      date,
      // terminsMovedOnto only returns reschedules with both times set.
      startTime: (m.override.override_start_time ?? "").slice(0, 5),
    });
  }

  return out;
}

export function activityOverrideKey(scheduleId: string, date: string, personId: string): string {
  return `${scheduleId}|${date}|${personId}`;
}

/**
 * Returns true if `rule` fires on `localDate` (a day in the time zone `tz`)
 * for the person owning `shiftAnchor`, ignoring any override row (override
 * application happens after this check so a cancel can still see the
 * underlying "would have fired" state).
 */
export function matchesRuleOnDate(
  activity: ActivityRow,
  rule: ScheduleRuleRow,
  shiftAnchor: ShiftAnchorRow | undefined,
  localDate: string,
  tz: string,
): boolean {
  // Day-of-week
  if (rule.day_of_week !== mondayFirstDowFor(localDate)) return false;

  // Active window
  if (activity.active_from && localDate < activity.active_from) return false;
  if (activity.active_to && localDate > activity.active_to) return false;

  // Every-N-weeks modulo against the activity's anchor week.
  const interval = Math.max(1, Math.floor(rule.recurrence_interval_weeks || 1));
  if (interval > 1) {
    const anchorMonday = mondayOfWeek(activityAnchorDate(activity, tz));
    const diff = weeksBetweenMondays(anchorMonday, mondayOfWeek(localDate));
    if (diff < 0 || diff % interval !== 0) return false;
  }

  // A/B pattern via this person's shift anchor.
  if (rule.week_pattern !== "every") {
    if (!shiftAnchor) return false;
    const shift = deriveShiftForWeek(shiftAnchor, mondayOfWeek(localDate));
    if (rule.week_pattern === "A" && shift !== "morning") return false;
    if (rule.week_pattern === "B" && shift !== "afternoon") return false;
  }

  return true;
}

/**
 * The day the every-N-weeks count starts from: `active_from` when the activity
 * has a season, else the day it was created on in `tz`. The app reads
 * `created_at` in the device's time zone (`getWeekStart` in
 * src/utils/activity.ts). The UTC date would put an activity created just
 * after midnight on a Monday into the week before, and its termins on the
 * other weeks (agenda.parity.test.ts).
 */
function activityAnchorDate(activity: ActivityRow, tz: string): string {
  return activity.active_from ?? localDateISO(tz, new Date(activity.created_at));
}

export function deriveShiftForWeek(
  anchor: ShiftAnchorRow,
  targetMondayISO: string,
): "morning" | "afternoon" {
  if (!anchor.is_alternating) return anchor.anchor_shift;
  const interval = Math.max(1, Math.floor(anchor.flip_interval_weeks || 1));
  const diff = weeksBetweenMondays(anchor.anchor_week_start, targetMondayISO);
  const flips = Math.floor(diff / interval);
  const flipsMod = ((flips % 2) + 2) % 2;
  if (flipsMod === 0) return anchor.anchor_shift;
  return anchor.anchor_shift === "morning" ? "afternoon" : "morning";
}

// --- dates ------------------------------------------------------------------

export function pad2(n: number): string {
  return n.toString().padStart(2, "0");
}

/** 0 = Monday .. 6 = Sunday, the app's weekday numbering. */
export function mondayFirstDowFor(yyyymmdd: string): number {
  // JS Date.getUTCDay returns 0=Sun..6=Sat; the frontend uses 0=Mon..6=Sun.
  const d = new Date(yyyymmdd + "T12:00:00Z");
  return (d.getUTCDay() + 6) % 7;
}

export function mondayOfWeek(yyyymmdd: string): string {
  const d = new Date(yyyymmdd + "T12:00:00Z");
  const dow = (d.getUTCDay() + 6) % 7; // 0=Mon
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}

export function weeksBetweenMondays(fromMondayISO: string, toMondayISO: string): number {
  const from = Date.parse(fromMondayISO + "T12:00:00Z");
  const to = Date.parse(toMondayISO + "T12:00:00Z");
  return Math.round((to - from) / (7 * 24 * 60 * 60 * 1000));
}

export function localTime(tz: string, now: Date): string {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(now);
  } catch {
    return "";
  }
}

export function localDateISO(tz: string, now: Date): string {
  // en-CA gives us YYYY-MM-DD, which lines up with Postgres DATE
  // representation regardless of the user's locale preferences.
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

export function addDays(yyyymmdd: string, days: number): string {
  const d = new Date(`${yyyymmdd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function sameMonthDay(birthISO: string, dateISO: string): boolean {
  // birthISO can be "YYYY-MM-DD"; we only compare MM-DD so birthdays recur
  // every year.
  return birthISO.slice(5) === dateISO.slice(5);
}

function pushInto<T>(map: Map<string, T[]>, key: string, value: T): void {
  const arr = map.get(key);
  if (arr) arr.push(value);
  else map.set(key, [value]);
}
