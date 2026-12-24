import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import type { Event } from "@/types/database";
import { supabase } from "@/lib/supabase";
import { useProfile } from "@/hooks/useProfile";
import { replaceEventParticipants } from "@/hooks/useEventParticipants";

/**
 * Events data hooks - direct port of `composables/useEvents.ts` from the
 * sibling Nuxt app, backed by TanStack Query. Live updates arrive on the shared
 * family broadcast channel (see `useFamilyChannel`).
 *
 * Surface:
 *   - `useEventsList({ from?, to?, enabled? })` - list query
 *   - `useHasAnyEvents()`              - count-only "is there any event?"
 *   - `useEventById(id)`               - single event, by id
 *   - `useEventsByIds(ids)`            - batch by id
 *   - `useCreateEvent()`               - insert mutation
 *   - `useUpdateEvent()`               - update mutation
 *   - `useDeleteEvent()`               - delete mutation
 *
 * `familyId` comes from `useProfile()`; never accept it from callers so the
 * Supabase RLS guard always matches the authenticated user.
 */

export interface EventListFilters {
  from?: string;
  to?: string;
  /**
   * Caller-side gate, ANDed with the internal `!!familyId`. Default `true`.
   *
   * Not part of the query key - flipping it must not fork the cache entry, it
   * must only decide whether this observer fetches. Callers that gate should
   * still pass their real `from`/`to`, so the key stays stable across the flip.
   */
  enabled?: boolean;
}

export type CreateEventInput = {
  /** From the form. Saving again after an error sends the same one, see `useCreateEvent`. */
  id: string;
  name: string;
  description?: string | null;
  date: string;
  /** Inclusive last day for multi-day events; null/omitted = single-day. */
  end_date?: string | null;
  start_time?: string | null;
  end_time?: string | null;
  notes?: string | null;
  remind_minutes_before?: number | null;
  /** Links a celebration event back to its birthday ("Organizuj proslavu"). */
  birthday_id?: string | null;
  /** Family members this event is for. Omit/empty = unassigned. */
  personIds?: string[];
};

export type UpdateEventInput = Partial<
  Pick<
    Event,
    | "id"
    | "name"
    | "description"
    | "date"
    | "end_date"
    | "start_time"
    | "end_time"
    | "notes"
    | "remind_minutes_before"
    | "canceled_at"
    | "cancel_reason"
    | "reschedule_reason"
  >
> & {
  /**
   * Replace the event's assignees. `undefined` leaves them untouched (so the
   * quick cancel / reschedule actions don't clear assignment); any array -
   * including empty - replaces the full set.
   */
  personIds?: string[];
};

// All-day events (null start_time) first per day, then by start_time.
// Mirrors the sort logic from composables/useEvents.ts in the Nuxt source.
function sortEvents(list: Event[]): Event[] {
  return list.toSorted((eventA, eventB) => {
    const dateCompare = eventA.date.localeCompare(eventB.date);
    if (dateCompare !== 0) return dateCompare;
    const aNull = eventA.start_time == null;
    const bNull = eventB.start_time == null;
    if (aNull && !bNull) return -1;
    if (!aNull && bNull) return 1;
    if (aNull && bNull) return 0;
    return (eventA.start_time ?? "").localeCompare(eventB.start_time ?? "");
  });
}

async function fetchEvents(familyId: string, filters: EventListFilters): Promise<Event[]> {
  let q = supabase
    .from("events")
    .select("*")
    .eq("family_id", familyId)
    .order("date", { ascending: true })
    .order("start_time", { ascending: true });
  // Span-overlap window: an event belongs to [from, to] when its whole span
  // [date, end_date ?? date] intersects it - date <= to AND last day >= from.
  // Since end_date > date whenever set, "last day >= from" is exactly
  // "date >= from OR end_date >= from", which PostgREST can express directly
  // (COALESCE isn't available in filters).
  if (filters.from) q = q.or(`date.gte.${filters.from},end_date.gte.${filters.from}`);
  if (filters.to) q = q.lte("date", filters.to);
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return sortEvents((data as Event[]) ?? []);
}

export function useEventsList(filters: EventListFilters = {}) {
  const { familyId } = useProfile();
  const { from, to, enabled = true } = filters;
  const query = useQuery({
    queryKey: ["events", familyId, { from, to }],
    queryFn: () => fetchEvents(familyId as string, { from, to }),
    enabled: enabled && !!familyId,
    // Keep the prior window's rows while a wider [from, to] refetches. On the
    // "Uskoro" infinite scroll, growing the horizon changes this key; without a
    // placeholder the list goes momentarily empty, and with a type filter active
    // (e.g. only events) that empties the whole filtered list, collapsing the
    // page height and snapping the scroll back to the top.
    placeholderData: keepPreviousData,
  });

  return query;
}

/**
 * "Does this family have ANY event?" - a HEAD request that returns a count and
 * no rows, modeled on `useHasExternalEvents`.
 *
 * The onboarding checklist only ever asked whether the list is non-empty, but
 * it asked with `useEventsList()`: an unbounded `select("*")` over the whole
 * events table, held warm for the life of the Danas screen and growing forever.
 * Same query-key family as the list, so every event mutation and the broadcast
 * invalidation refresh it.
 *
 * Returns the query (not a bare boolean like its external-events sibling)
 * because callers need `isLoading` to hold back a half-drawn checklist.
 */
export function useHasAnyEvents() {
  const { familyId } = useProfile();

  return useQuery({
    queryKey: ["events", familyId, "any"],
    queryFn: async (): Promise<boolean> => {
      const { count, error } = await supabase
        .from("events")
        .select("id", { count: "exact", head: true })
        .eq("family_id", familyId as string)
        .limit(1);
      if (error) return false;
      return (count ?? 0) > 0;
    },
    enabled: !!familyId,
    staleTime: 5 * 60_000,
  });
}

/**
 * One event by id, for surfaces that reference an event which may sit OUTSIDE
 * every warm list window - a payment's "Povezano sa" link, a global-search
 * hit. Returns `null` (not an error) when it's gone. A load that fails throws,
 * so an event that was loaded before stays: with a `null` its edit form would
 * close and lose what was typed.
 *
 * The "by-id" discriminator in the key is load-bearing: {@link useEventsByIds}
 * caches an ARRAY, and a batch of exactly one id would otherwise land on the
 * identical key and hand this hook a list where it expects a row.
 */
export function useEventById(id: string | null | undefined) {
  const { familyId } = useProfile();

  return useQuery({
    queryKey: ["events", familyId, "by-id", id],
    queryFn: async (): Promise<Event | null> => {
      const { data, error } = await supabase
        .from("events")
        .select("*")
        .eq("id", id as string)
        .maybeSingle();
      if (error) throw new Error(error.message);
      return data as Event | null;
    },
    enabled: !!familyId && !!id,
  });
}

/**
 * Batch counterpart of {@link useEventById} - resolves many linked event ids
 * in one round trip. `ids` is passed pre-serialized ("id1,id2") so the key
 * stays stable across renders that rebuild the same id set.
 */
export function useEventsByIds(idsKey: string) {
  const { familyId } = useProfile();

  return useQuery({
    queryKey: ["events", familyId, "by-ids", idsKey],
    queryFn: async (): Promise<Event[]> => {
      const { data, error } = await supabase.from("events").select("*").in("id", idsKey.split(","));
      if (error) throw new Error(error.message);
      return (data as Event[]) ?? [];
    },
    enabled: !!familyId && idsKey.length > 0,
  });
}

/**
 * Upcoming celebration per birthday - active (non-canceled) events carrying a
 * `birthday_id` with a date from today on, keyed by that birthday. Powers the
 * "Proslava zakazana" chip on the birthdays page. The query key lives under
 * ["events", familyId] so every event mutation's invalidation refreshes it.
 */
export function useBirthdayCelebrations() {
  const { familyId } = useProfile();

  return useQuery({
    queryKey: ["events", familyId, "birthday-celebrations"],
    queryFn: async (): Promise<Map<string, Event>> => {
      // Local wall-clock date, NOT toISOString() (UTC would flip the day
      // around midnight for UTC+ timezones).
      const now = new Date();
      const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
        now.getDate(),
      ).padStart(2, "0")}`;
      const { data, error } = await supabase
        .from("events")
        .select("*")
        .eq("family_id", familyId as string)
        .not("birthday_id", "is", null)
        .is("canceled_at", null)
        .gte("date", today)
        .order("date", { ascending: true });
      if (error) return new Map();
      const map = new Map<string, Event>();
      // Ascending order → the FIRST (soonest) celebration per birthday wins.
      for (const event of (data as Event[]) ?? []) {
        if (event.birthday_id && !map.has(event.birthday_id)) {
          map.set(event.birthday_id, event);
        }
      }
      return map;
    },
    enabled: !!familyId,
  });
}

/**
 * Adds an event: the row, then its people. When that stops halfway, saving again
 * sends the same `id`, so the row that got in is written over instead of doubled.
 */
export function useCreateEvent() {
  const { familyId } = useProfile();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (input: CreateEventInput): Promise<Event> => {
      if (!familyId) throw new Error("Nema porodice");
      const { personIds, ...columns } = input;
      const { data, error } = await supabase
        .from("events")
        .upsert({ family_id: familyId, ...columns })
        .select()
        .single();
      if (error) throw new Error(error.message);
      const event = data as Event;
      // An empty set too, because the first try may have saved some people.
      if (personIds) await replaceEventParticipants(familyId, event.id, personIds);
      return event;
    },
    // Also after an error, because the event may have been added.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["events", familyId] });
      void queryClient.invalidateQueries({ queryKey: ["event_participants", familyId] });
    },
    onError: (error: Error) => {
      toast.error(error.message || "Greška pri dodavanju događaja");
    },
  });
}

export function useUpdateEvent() {
  const { familyId } = useProfile();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (args: { id: string; payload: UpdateEventInput }): Promise<Event> => {
      // The form's payload has the id too. Writing it could give the row another one.
      const { id: _id, personIds, ...columns } = args.payload;
      const { data, error } = await supabase
        .from("events")
        .update(columns)
        .eq("id", args.id)
        .select()
        .single();
      if (error) throw new Error(error.message);
      // Only touch assignees when the caller passed an explicit set; the
      // quick cancel / reschedule actions send columns only.
      if (personIds !== undefined) {
        if (!familyId) throw new Error("Nema porodice");
        await replaceEventParticipants(familyId, args.id, personIds);
      }
      return data as Event;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["events", familyId] });
      void queryClient.invalidateQueries({ queryKey: ["event_participants", familyId] });
    },
    onError: (error: Error) => {
      toast.error(error.message || "Greška pri izmeni događaja");
    },
  });
}

export function useDeleteEvent() {
  const { familyId } = useProfile();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string): Promise<void> => {
      const { error } = await supabase.from("events").delete().eq("id", id);
      if (error) throw new Error(error.message);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["events", familyId] });
    },
    onError: (error: Error) => {
      toast.error(error.message || "Greška pri brisanju događaja");
    },
  });
}
