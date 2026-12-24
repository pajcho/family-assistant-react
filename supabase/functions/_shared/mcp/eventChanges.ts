// supabase/functions/_shared/mcp/eventChanges.ts
//
// change_event: what the app's "Izmeni događaj" changes besides the date and
// the times, which are move_event's (plan 019, 7.6). Members can only be added:
// taking one off is a delete, and those are closed to AI apps. The shell
// (functions/mcp/index.ts) loads the rows and sends the writes planned here.
//
// Pure: no Supabase client and no Deno globals, so vitest runs it as is.

import { hhmm, type Today } from "./dates.ts";
import { type Named, resolveByName } from "./names.ts";
import { appLinks } from "./reads.ts";
import { MemberRefusal, ToolError } from "./results.ts";
import {
  assertReminderAhead,
  eventReminder,
  NO_REMINDER,
  reminderAudience,
  reminderMoment,
} from "./schedule.ts";
import { eventWhen, quoted, sentence, wasNow } from "./serbian.ts";
import { changedText, cleanText, oneLine, type StoredEvent } from "./writes.ts";

export const EVENT_REMOVABLE = ["description", "note", "reminder"] as const;

export interface ChangeEventArgs {
  new_title?: string;
  new_description?: string;
  new_note?: string;
  remind_minutes_before?: number;
  add_participants?: string[];
  remove?: (typeof EVENT_REMOVABLE)[number][];
}

/** The `events` columns change_event can touch. */
export interface EventPatch {
  name: string;
  description: string | null;
  notes: string | null;
  remind_minutes_before: number | null;
}

/** An event with everything change_event can touch. */
export interface EventDetails extends StoredEvent, EventPatch {}

export interface EventContext {
  event: EventDetails;
  /** Who it is for. Nobody chosen means the whole family, as in the app. */
  participants: Named[];
}

export interface PlannedEventChange {
  /** Only what differs, so two members changing different things do not collide. */
  patch: Partial<EventPatch>;
  /** The members to add, without those who are on the event already. */
  added: Named[];
  /** It was for the whole family, and now is only for some of it. */
  narrowed: boolean;
  /** What changed, as `done` lists it. The members who are added come last, in `changeEventResult`. */
  said: string[];
  /** The sentences after that list. */
  ending: string;
}

/** Checks change_event and plans its update and the members to add. */
export function planChangeEvent(
  ctx: EventContext,
  args: ChangeEventArgs,
  members: Named[],
  now: Today,
): PlannedEventChange {
  const { event } = ctx;
  const remove = new Set(args.remove ?? []);
  const minutes = args.remind_minutes_before;
  const clash =
    (remove.has("description") && args.new_description !== undefined) ||
    (remove.has("note") && args.new_note !== undefined) ||
    (remove.has("reminder") && minutes !== undefined);
  if (clash)
    throw new ToolError("remove names something this call also sets. Pass one of the two.");

  const name = args.new_title === undefined ? event.name : cleanText(args.new_title);
  if (!name) throw new ToolError("new_title is empty.");
  const before: EventPatch = {
    name: event.name,
    description: cleanText(event.description),
    notes: cleanText(event.notes),
    remind_minutes_before: event.remind_minutes_before,
  };
  const after: EventPatch = {
    name,
    description: remove.has("description")
      ? null
      : changedText("description", args.new_description, before.description, oneLine),
    notes: remove.has("note") ? null : changedText("note", args.new_note, before.notes, oneLine),
    remind_minutes_before: remove.has("reminder")
      ? null
      : minutes === undefined
        ? event.remind_minutes_before
        : newReminder(event, minutes),
  };
  const patch: Partial<EventPatch> = Object.fromEntries(
    Object.entries(after).filter(([column, value]) => before[column as keyof EventPatch] !== value),
  );

  const added: Named[] = [];
  for (const value of args.add_participants ?? []) {
    const person = resolveByName(members, value, "member");
    if ([...ctx.participants, ...added].every((p) => p.id !== person.id)) added.push(person);
  }

  const said: string[] = [];
  if (patch.name !== undefined) said.push(`novi naziv je „${name}"`);
  if (patch.description !== undefined) {
    said.push(wasNow("opis", quoted(before.description), quoted(after.description), "bio"));
  }
  if (patch.notes !== undefined) {
    said.push(wasNow("napomena", quoted(before.notes), quoted(after.notes), "bila"));
  }
  let audience = "";
  if (minutes !== undefined) {
    const moment = reminderMoment(
      { ...NO_REMINDER, remind_minutes_before: after.remind_minutes_before },
      { date: event.date, time: hhmm(event.start_time) },
      now,
      event.end_date !== null,
    );
    assertReminderAhead(moment, name);
    said.push(`podsetnik ${moment?.when}`);
    audience = reminderAudience([{ personal: false }]);
  } else if (patch.remind_minutes_before === null) {
    said.push("podsetnik je skinut");
  }

  if (Object.keys(patch).length === 0 && added.length === 0) {
    throw new MemberRefusal(`Događaj „${event.name}" je već takav.`);
  }
  // Someone asked for who is there already: said, so nobody reads it as added.
  if (args.add_participants?.length && added.length === 0) {
    said.push(`učesnici su i dalje: ${srNames(ctx.participants)}`);
  }
  const still = event.canceled_at ? " Događaj je i dalje otkazan." : "";
  const narrowed =
    ctx.participants.length === 0 && added.length > 0 && added.length < members.length;
  return { patch, added, narrowed, said, ending: `${audience}${still}` };
}

function srNames(people: Named[]): string {
  return people.map((p) => p.name).join(", ");
}

/** A reminder counts from the start, and the push job skips a cancelled event. */
function newReminder(event: StoredEvent, minutes: number): number | null {
  if (event.canceled_at) {
    throw new MemberRefusal(
      `Događaj „${event.name}" je otkazan, pa podsetnik ne bi stigao. Prvo ga vrati, pa onda dodaj podsetnik.`,
    );
  }
  const start = hhmm(event.start_time);
  if (!start) {
    throw new ToolError(
      `"${event.name}" has no start time, and a reminder counts from it. Ask the member when it starts, set that with move_event, then add the reminder.`,
    );
  }
  return eventReminder(minutes, start);
}

export function changeEventResult(input: {
  ctx: EventContext;
  change: PlannedEventChange;
  /** False when the rest landed but the new members did not. */
  participantsSaved: boolean;
  today: string;
  appUrl: string;
}) {
  const { event, participants } = input.ctx;
  const { added, narrowed, ending } = input.change;
  const said = [...input.change.said];
  if (added.length > 0 && input.participantsSaved) {
    const before = narrowed ? " (pre je bio za celu porodicu)" : "";
    said.push(`učesnici su sada: ${srNames([...participants, ...added])}${before}`);
  }
  // Taking a member off deletes a row, which only the app does.
  let after = "";
  if (added.length > 0) {
    after = input.participantsSaved
      ? " Učesnici se skidaju samo u aplikaciji."
      : ` Učesnici (${srNames(added)}) nisu sačuvani: dodaj ih u aplikaciji.`;
  }
  const links = appLinks(input.appUrl);
  return {
    done: `${sentence(`Izmenjen događaj „${event.name}" (${eventWhen(event, input.today)}): ${said.join("; ")}`)}${after}${ending}`,
    // The Kalendar leaves a cancelled event out, the events list shows it.
    fix_in_app: event.canceled_at ? links.events : links.day(event.date),
    event_id: event.id,
  };
}
