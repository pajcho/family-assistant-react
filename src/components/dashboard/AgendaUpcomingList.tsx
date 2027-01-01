import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { differenceInCalendarDays, format, parseISO } from "date-fns";

import { CalendarDaysIcon } from "@heroicons/react/24/outline";

import { EmptyState } from "@/components/common/EmptyState";
import { AgendaDateHeader } from "@/components/dashboard/AgendaDateHeader";
import { AgendaItemRow } from "@/components/dashboard/AgendaItemRow";
import { AgendaListSkeleton } from "@/components/dashboard/AgendaListSkeleton";
import { useAgendaDetails } from "@/components/dashboard/AgendaDetailDialogs";
import { OVERDUE_SECTION_ID, OverdueSection } from "@/components/dashboard/OverdueSection";
import { STRIP_WEEKS_BACK, WeekStrip } from "@/components/dashboard/WeekStrip";
import { agendaItemKey, useAgenda } from "@/hooks/useAgenda";
import { useInfiniteScroll } from "@/hooks/useInfiniteScroll";
import { useOverdueItems } from "@/hooks/useOverdueItems";
import { useToday } from "@/hooks/useToday";
import type { Birthday, Event, Payment } from "@/types/database";
import { getWeekStart, weeksBetween } from "@/utils/activity";
import {
  type AgendaFilter,
  filterAgendaItems,
  groupAgendaByDay,
  isAgendaFilterActive,
} from "@/utils/agendaFilters";
import { addDays, srLocale } from "@/utils/date";
import { cn } from "@/lib/cn";
import { getAppScrollEl, getAppScrollTop, offsetTopWithinApp, scrollAppTo } from "@/lib/appScroll";

/**
 * The calendar's AGENDA view - an overdue section, then
 * everything from today onward grouped by day, with infinite scroll.
 *
 * The visible window starts at `INITIAL_DAYS` and grows `CHUNK_DAYS` at a time
 * as the sentinel scrolls into view, up to a `MAX_HORIZON_DAYS` soft cap. Past
 * days join it when somebody picks one in the week strip: the window grows back
 * to that week, and those days go above the overdue section until somebody goes
 * back to today. Only the events query is range-scoped, so growing the window
 * costs at most one extra fetch; the rest is expanded client-side. EVERY day in
 * the window is rendered - days with no items show a dimmed header - so the
 * agenda reads as a continuous calendar rather than a sparse list. Each day
 * section carries an `id`, which is what `scrollToDay` (the Danas week strip's
 * hand-off, and the month grid's "open this day") aims at.
 *
 * Split out from the other views so only one is ever mounted - two `useAgenda`
 * instances would duplicate the whole fan-out of queries behind the agenda.
 */
export type AgendaUpcomingListProps = {
  filter: AgendaFilter;
  /**
   * yyyy-MM-dd to scroll to once its section exists. Comes from the `day`
   * search param, so a deep link lands on the right date; the window grows to
   * cover it first when it sits outside.
   */
  scrollToDay?: string;
  /**
   * Where the week strip portals to - a slot in the screen's fixed header
   * (desktop) or in a sticky box inside the scroll body (phones). The strip's
   * data (weeks, dots, scroll-spy) lives here with the list, but the strip
   * itself must not scroll away with it.
   */
  stripSlot?: HTMLElement | null;
  /**
   * Height (px) of the sticky strip box pinned over this list on phones.
   * The sticky day headers park below it, and the scroll-spy line and the
   * scroll-to-day target both shift down by it. 0 on desktop, where the strip
   * lives in the fixed header instead.
   */
  stickyOffset?: number;
  /** Opens the add-event dialog - the starter empty state's CTA. */
  onAddEvent: () => void;
  onEditEvent: (event: Event) => void;
  onEditPayment: (payment: Payment) => void;
  onEditBirthday: (birthday: Birthday) => void;
};

const INITIAL_DAYS = 30;
const CHUNK_DAYS = 30;
const MAX_HORIZON_DAYS = 365;
/** Weeks fetched before the first day shown, so a step back finds its rows already here. */
const PAST_BUFFER_WEEKS = 4;

/** A member touching the scroll cancels the jump's correction pass. */
const ABANDON_EVENTS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

export function AgendaUpcomingList({
  filter,
  scrollToDay: requestedDay,
  stripSlot,
  stickyOffset = 0,
  onAddEvent,
  onEditEvent,
  onEditPayment,
  onEditBirthday,
}: AgendaUpcomingListProps) {
  const [horizonDays, setHorizonDays] = useState(INITIAL_DAYS);
  // Monday of the earliest week somebody went back to. Null until then, and
  // again once they are back on today: the list opens on today.
  const [pastStart, setPastStart] = useState<string | null>(null);
  // The day the week strip marks - follows the list via the scroll-spy below,
  // and is set eagerly on tap so the strip answers before the scroll lands.
  const [activeDay, setActiveDay] = useState<string | null>(null);
  // Jump target outside the loaded window - scrolled to once the window has
  // grown enough for its day section to exist.
  const [pendingJumpDay, setPendingJumpDay] = useState<string | null>(null);
  // While a tap-to-scroll tween runs, the spy is pinned to the tapped day so it
  // doesn't walk `activeDay` through every day passed on the way there.
  const programmaticScrollRef = useRef(false);
  const scrollCleanupRef = useRef<(() => void) | null>(null);

  // The strip's height reaches this list a render or two AFTER it mounts: the
  // screen can only measure the sticky box once the strip has portalled into
  // it. A deep-link jump is deferred through a rAF, so the callback that
  // finally runs is often from a render that still had 0 - and closing over
  // that lands the day a full strip-height too low, behind the strip (from
  // Danas' week strip with a warm cache this was every time). Read it live
  // instead. Written in a layout effect, not a passive one: the rAF can fire
  // before a passive effect from the same commit has run, while layout effects
  // run synchronously inside the commit.
  const stickyOffsetRef = useRef(stickyOffset);
  useLayoutEffect(() => {
    stickyOffsetRef.current = stickyOffset;
  }, [stickyOffset]);

  // Window = [firstDay, end of the week containing today + horizonDays]. The
  // end is snapped out to that week's Sunday so the window covers whole Mon-Sun
  // weeks. The fetch starts earlier than the window, at `from`.
  const { str: today, date: todayDate } = useToday();
  const firstDay = pastStart ?? today;
  const { from, to, yesterday, tomorrow } = useMemo(() => {
    const firstWeekMonday = parseISO(getWeekStart(firstDay) + "T12:00:00");
    const horizonEnd = format(addDays(todayDate, horizonDays), "yyyy-MM-dd");
    const lastWeekMonday = parseISO(getWeekStart(horizonEnd) + "T12:00:00");
    return {
      from: format(addDays(firstWeekMonday, -7 * PAST_BUFFER_WEEKS), "yyyy-MM-dd"),
      to: format(addDays(lastWeekMonday, 6), "yyyy-MM-dd"),
      yesterday: format(addDays(todayDate, -1), "yyyy-MM-dd"),
      tomorrow: format(addDays(todayDate, 1), "yyyy-MM-dd"),
    };
  }, [firstDay, horizonDays, todayDate]);

  const { items: allItems, isLoading } = useAgenda({ from, to });
  // Payments AND one-off tasks - `OverdueSection` renders one merged block.
  const overdue = useOverdueItems();
  const { onSelect, dialogs } = useAgendaDetails({ onEditEvent, onEditPayment, onEditBirthday });

  // Every day in the window, ascending - one section is rendered per day so the
  // agenda shows empty days too (dimmed), not just days that have items.
  const allDays = useMemo(() => {
    const start = parseISO(firstDay + "T12:00:00");
    const count = differenceInCalendarDays(parseISO(to + "T12:00:00"), start) + 1;
    return Array.from({ length: count }, (_, i) => format(addDays(start, i), "yyyy-MM-dd"));
  }, [firstDay, to]);

  // Apply the shared filter, then regroup, so the day sections reflect it.
  const { byDay } = useMemo(
    () => groupAgendaByDay(filterAgendaItems(allItems, filter)),
    [allItems, filter],
  );
  // Only the days on the list count - the fetch starts earlier than it does.
  const hasItems = allDays.some((day) => byDay.has(day));
  const filterActive = isAgendaFilterActive(filter);
  const overdueItems = useMemo(
    () => filterAgendaItems(overdue.items, filter),
    [overdue.items, filter],
  );

  // A filter that matches nothing shows the reason (not a long run of empty
  // days); first load shows a skeleton; otherwise render every day in the window.
  const showEmptyMsg = filterActive && !hasItems && overdueItems.length === 0;
  const showLoading = !showEmptyMsg && isLoading && !hasItems;
  const showDays = !showEmptyMsg && !showLoading;

  // The strip's load dots reflect the same filter as the day sections.
  const countByDay = useMemo(() => {
    const map = new Map<string, number>();
    for (const [day, items] of byDay) map.set(day, items.length);
    return map;
  }, [byDay]);

  // Strip pages: from half a year back through the loaded horizon's week.
  const weeks = useMemo(() => {
    const thisWeek = getWeekStart(today);
    const count = STRIP_WEEKS_BACK + weeksBetween(thisWeek, getWeekStart(to)) + 1;
    const base = parseISO(thisWeek + "T12:00:00");
    return Array.from({ length: count }, (_, i) =>
      format(addDays(base, (i - STRIP_WEEKS_BACK) * 7), "yyyy-MM-dd"),
    );
  }, [today, to]);

  // While the window grows for a jump, the strip already shows where it goes.
  const stripDay = pendingJumpDay ?? activeDay ?? today;
  const monthLabel = useMemo(() => {
    const label = format(parseISO(stripDay + "T12:00:00"), "LLLL yyyy", { locale: srLocale });
    return `${label.charAt(0).toUpperCase()}${label.slice(1)}`;
  }, [stripDay]);

  // Last day the mini-calendar may jump to - the same 12-month cap the
  // infinite scroll stops at.
  const maxDay = useMemo(
    () => format(addDays(todayDate, MAX_HORIZON_DAYS), "yyyy-MM-dd"),
    [todayDate],
  );

  // Scroll-spy: the active day is the last day section whose top has passed
  // the container's top edge. Walks every rendered day (empty ones included)
  // so the strip marks the day actually at the top of the list. Throttled with
  // rAF; sections are ascending, so the walk breaks at the first one below.
  useEffect(() => {
    // With no days on screen there is nothing to spy on, and `activeDay` stays
    // as set by taps. The container is this list's layout ancestor, so it is
    // missing only for a list rendered outside the app frame.
    const container = getAppScrollEl();
    if (!container || !showDays) return;
    let raf = 0;
    const compute = () => {
      raf = 0;
      // While tweening to a tapped day, keep that day pinned as active.
      if (programmaticScrollRef.current) return;
      // The reading line sits just under the sticky strip (when there is one).
      const line = container.scrollTop + stickyOffset + 12;
      let current = allDays[0];
      for (const day of allDays) {
        // What is late sits right above today and counts as today.
        const overdueEl = day === today ? document.getElementById(OVERDUE_SECTION_ID) : null;
        const el = overdueEl ?? document.getElementById(`agenda-day-${day}`);
        if (!el) continue;
        if (offsetTopWithinApp(el) <= line) current = day;
        else break;
      }
      setActiveDay(current);
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(compute);
    };
    compute();
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [allDays, today, stickyOffset, showDays]);

  const atCap = horizonDays >= MAX_HORIZON_DAYS;
  const growHorizon = () => setHorizonDays((d) => Math.min(d + CHUNK_DAYS, MAX_HORIZON_DAYS));
  // Gate growth on `!isLoading` so each chunk waits for its fetch - this also
  // stops a load-time runaway where the sentinel, parked at the top while data
  // is pending, would pump the horizon to the cap before the first rows render.
  const sentinelRef = useInfiniteScroll(growHorizon, {
    enabled: !atCap && !isLoading,
    resetKey: horizonDays,
  });

  // Tear down the scroll listeners if the list unmounts mid-scroll.
  useEffect(() => {
    return () => scrollCleanupRef.current?.();
  }, []);

  const scrollToDaySection = (day: string, behavior: ScrollBehavior = "smooth") => {
    // Select eagerly - the strip answers before the scroll lands.
    setActiveDay(day);

    const el = document.getElementById(`agenda-day-${day}`);
    if (!el) return;

    const startY = getAppScrollTop();
    // Land the section just under the sticky strip (when there is one), not
    // behind it.
    const targetY = Math.max(0, offsetTopWithinApp(el) - stickyOffsetRef.current - 4);

    scrollCleanupRef.current?.();
    scrollCleanupRef.current = null;
    if (Math.abs(targetY - startY) < 1) return;

    const container = getAppScrollEl();

    // Three things can leave the jump off target after the scroll itself is
    // over: rows still landing in the days ABOVE the target (`useAgenda` fans
    // out to several queries, and each late row pushes the target further
    // down), the router's scroll restoration writing the previous screen's
    // offset onto this container once the new route has rendered, and a strip
    // that has changed height since we aimed. One correction pass once the
    // scroll has settled covers all three - it re-measures BOTH the section
    // and the strip rather than trusting what we aimed at.
    const settle = () => {
      const settled = document.getElementById(`agenda-day-${day}`);
      if (!settled) return;
      const nextY = Math.max(0, offsetTopWithinApp(settled) - stickyOffsetRef.current - 4);
      if (Math.abs(getAppScrollTop() - nextY) > 8) scrollAppTo({ top: nextY, behavior: "smooth" });
    };

    // A member who starts scrolling themselves owns the scroll from then on -
    // the correction pass would fight them. This is the reliable signal for
    // "this was a person", where a position check is not: a stomped scroll and
    // a flicked one look identical by offset alone.
    let abandoned = false;
    const abandon = () => {
      abandoned = true;
      teardown();
    };

    // `scrollend` is the precise signal; the timeout is the fallback for
    // browsers without it (and for a scroll that never starts moving).
    const onScrollEnd = () => {
      teardown();
      if (!abandoned) settle();
    };
    const timer = window.setTimeout(onScrollEnd, 1500);
    const teardown = () => {
      window.clearTimeout(timer);
      programmaticScrollRef.current = false;
      container?.removeEventListener("scrollend", onScrollEnd);
      for (const type of ABANDON_EVENTS) container?.removeEventListener(type, abandon);
      scrollCleanupRef.current = null;
    };
    container?.addEventListener("scrollend", onScrollEnd, { once: true });
    for (const type of ABANDON_EVENTS) {
      container?.addEventListener(type, abandon, { once: true, passive: true });
    }
    scrollCleanupRef.current = teardown;

    // Native, compositor-driven smooth scroll - NOT a main-thread rAF tween. On
    // iOS a per-frame JS scrollTo lets the list paint over fixed chrome for a
    // frame; the browser's own smooth scroll keeps the layers ordered.
    programmaticScrollRef.current = true;
    scrollAppTo({ top: targetY, behavior });
  };

  // Grows the window until it covers the day - back to that week's Monday, or
  // ahead to the day itself (at most one extra events fetch, like the infinite
  // scroll) - and leaves the scroll for when its section exists.
  const growToDay = (day: string) => {
    if (day < today) {
      const week = getWeekStart(day);
      setPastStart((start) => (start && start < week ? start : week));
    } else {
      const needed = differenceInCalendarDays(parseISO(day + "T12:00:00"), todayDate);
      setHorizonDays((d) => Math.max(d, Math.min(needed, MAX_HORIZON_DAYS)));
    }
    setPendingJumpDay(day);
  };

  // A day picked in the strip or its mini-calendar, or today from the "Danas"
  // pill. Going back to today takes the past days off the list again: on phones
  // the view tabs and the filters scroll away above it, and those days would
  // keep them weeks up. There is nothing left to glide past then, so the list
  // lands at once - in the same paint, hence the `flushSync`.
  const jumpToDay = (day: string) => {
    if (day === today && pastStart) {
      flushSync(() => {
        setPastStart(null);
        setPendingJumpDay(null);
      });
      scrollToDaySection(day, "instant");
    } else if (day >= firstDay && day <= to) {
      scrollToDaySection(day);
    } else {
      growToDay(day);
    }
  };

  // Deep-link / hand-off jump, for any day the strip can show.
  //
  // Handled ONCE per requested day: without the guard every infinite-scroll
  // chunk would yank the user back to the deep-linked day. Adjusted during
  // render rather than in an effect.
  const [handledDay, setHandledDay] = useState<string | null>(null);
  const isReachable = requestedDay && requestedDay >= weeks[0] && requestedDay <= maxDay;
  if (isReachable && handledDay !== requestedDay) {
    setHandledDay(requestedDay);
    growToDay(requestedDay);
  }

  // Once the window covers the pending day we can scroll to it - one frame
  // later, so layout has settled.
  //
  // `showLoading` is part of the gate, not just noise: arriving from the Danas
  // mini-month or the month grid mounts this list with its data still in
  // flight, and the skeleton stands in for the day sections. Scrolling then
  // found no `#agenda-day-…` element and silently gave up, which is why a
  // deep link used to land at the top of the agenda. Keeping the request
  // pending until the sections exist is what makes the jump land.
  useEffect(() => {
    if (!pendingJumpDay || pendingJumpDay > to || showLoading) return;
    const day = pendingJumpDay;
    // Clearing the request INSIDE the frame, not before it: clearing first
    // changes this effect's own deps, React runs the cleanup on the re-render
    // that follows, and the frame is cancelled before it ever fires. Only an
    // unmount (or a window that moved) cancels it now.
    const raf = requestAnimationFrame(() => {
      setPendingJumpDay(null);
      scrollToDaySection(day);
    });
    return () => cancelAnimationFrame(raf);
    // scrollToDaySection is re-created per render but only reads refs + DOM.
  }, [pendingJumpDay, to, showLoading]);

  // Nothing in the whole horizon and no filter - the day skeleton alone reads
  // as broken, so a starter card explains the screen above the (kept) day rows.
  const showStarter =
    !filterActive && !isLoading && !hasItems && overdueItems.length === 0 && !overdue.isLoading;

  const renderDay = (day: string) => {
    const dayItems = byDay.get(day) ?? [];
    const isEmpty = dayItems.length === 0;
    const isLinked = day === requestedDay;
    return (
      <section
        key={day}
        id={`agenda-day-${day}`}
        className="scroll-mt-2"
        aria-current={isLinked ? "date" : undefined}
      >
        {/* Sticky per section: the day you are reading stays named at
            the top of the list and is pushed out by the next day's
            header, so a long scroll never loses its date. */}
        <AgendaDateHeader
          day={day}
          today={today}
          tomorrow={tomorrow}
          yesterday={yesterday}
          muted={isEmpty}
          selected={isLinked}
          sticky
          className={cn(isEmpty && "pb-1")}
        />
        {isEmpty ? null : (
          // The day gap belongs to the ROWS, not to the section: padding
          // on the section would unpin its header early - see
          // `SectionHeading`'s recipe.
          <ul className="space-y-2.5 pb-4">
            {dayItems.map((item) => (
              <AgendaItemRow key={agendaItemKey(item)} item={item} onClick={() => onSelect(item)} />
            ))}
          </ul>
        )}
      </section>
    );
  };

  return (
    // The var carries the sticky strip's height to every day header below -
    // their `sticky top` reads it, so they park under the strip, not behind it.
    <div
      className="space-y-5"
      style={{ "--agenda-sticky-top": `${stickyOffset}px` } as React.CSSProperties}
    >
      {/* The strip lives in the screen's FIXED header (via the slot portal),
          so it never scrolls away - but its state is the list's: the spy walks
          it, tapping it scrolls the list, swiping it selects across weeks. */}
      {stripSlot
        ? createPortal(
            <WeekStrip
              weeks={weeks}
              today={today}
              activeDay={stripDay}
              countByDay={countByDay}
              monthLabel={monthLabel}
              maxDay={maxDay}
              onSelectDay={jumpToDay}
              onReachEnd={growHorizon}
              nowPill={{
                label: "Danas",
                show: stripDay !== today,
                onClick: () => jumpToDay(today),
              }}
              showArrows
            />,
            stripSlot,
          )
        : null}

      {/* `mb-0`: the last past day has to TOUCH what follows it, like every
          other pair of sections here. */}
      {showDays ? (
        <div className="mb-0">{allDays.filter((day) => day < today).map(renderDay)}</div>
      ) : null}

      <OverdueSection items={overdueItems} onSelect={onSelect} />

      {showStarter ? (
        <EmptyState
          icon={CalendarDaysIcon}
          tone="blue"
          title="Uskoro je još prazno"
          description="Dodaj događaj, aktivnost ili plaćanje i ovde ćeš uvek videti šta koga čeka."
          action={{ label: "Dodaj događaj", onClick: onAddEvent }}
        />
      ) : null}

      {showEmptyMsg ? (
        <EmptyState variant="filter" description="Nema stavki za izabrane filtere." />
      ) : showLoading ? (
        <AgendaListSkeleton rows={6} />
      ) : (
        // No gap BETWEEN sections - the day gap is padding INSIDE each one, so
        // the sections touch. A margin here left a strip that belonged to no
        // section: the outgoing day's header had already been pushed out and
        // the next one had not arrived, and rows scrolled through it in plain
        // sight. Touching sections hand the top over from one header to the
        // next with nothing uncovered in between.
        <div>{allDays.filter((day) => day >= today).map(renderDay)}</div>
      )}

      {/* Sentinel - grows the horizon as it scrolls into view. */}
      {!atCap ? <div ref={sentinelRef} aria-hidden="true" className="h-1" /> : null}

      {showDays ? (
        <p className="px-5 py-2 text-center text-[11.5px] font-normal text-muted-foreground">
          {atCap
            ? "To je sve za narednih 12 meseci."
            : "Skroluj za još · učitava se do 12 meseci unapred."}
        </p>
      ) : null}

      {dialogs}
    </div>
  );
}
