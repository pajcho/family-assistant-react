import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

/**
 * The agenda opens on today, and the week strip leads to earlier days and back.
 *
 * The list and the strip are the real ones. What they read is replaced, because
 * those modules reach the Supabase client at import time and CI has no env for it.
 */

const agenda = vi.hoisted(() => ({
  // A Thursday, so its week already has past days.
  today: { str: "2026-09-17", date: new Date("2026-09-17T12:00:00") },
  items: [
    { kind: "event", date: "2026-09-16" },
    { kind: "event", date: "2026-09-17" },
  ],
}));

vi.mock("@/hooks/useToday", () => ({ useToday: () => agenda.today }));
vi.mock("@/hooks/useAgenda", () => ({
  useAgenda: () => ({ items: agenda.items, isLoading: false }),
  agendaItemKey: (item: { kind: string; date: string }) => `${item.kind}-${item.date}`,
}));
vi.mock("@/hooks/useOverdueItems", () => ({
  useOverdueItems: () => ({ items: [{ kind: "task", date: "2026-08-31" }], isLoading: false }),
}));
vi.mock("@/components/dashboard/AgendaDetailDialogs", () => ({
  useAgendaDetails: () => ({ onSelect: () => {}, dialogs: null }),
}));
vi.mock("@/components/dashboard/AgendaItemRow", () => ({
  AgendaItemRow: ({ item }: { item: { date: string } }) => <li>Stavka {item.date}</li>,
}));

import { AgendaUpcomingList } from "@/components/dashboard/AgendaUpcomingList";
import { APP_SCROLL_ID } from "@/lib/appScroll";

const SECTION_PX = 100;

/** The part of the calendar screen the list needs: a scroll container with a strip in it. */
function Screen({ scrollToDay }: { scrollToDay?: string }) {
  const [stripSlot, setStripSlot] = useState<HTMLElement | null>(null);
  return (
    <main id={APP_SCROLL_ID}>
      <div ref={setStripSlot} />
      <AgendaUpcomingList
        filter={{ kinds: new Set(), personIds: new Set() }}
        scrollToDay={scrollToDay}
        stripSlot={stripSlot}
        onAddEvent={() => {}}
        onEditEvent={() => {}}
        onEditPayment={() => {}}
        onEditBirthday={() => {}}
      />
    </main>
  );
}

const headings = () => screen.getAllByRole("heading").map((heading) => heading.textContent);

// jsdom has no layout: stack the sections, each one `SECTION_PX` tall.
beforeEach(() => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
    if (typeof options === "object") this.scrollTop = options.top ?? 0;
  };
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const index = [...document.querySelectorAll("section")].indexOf(this as HTMLElement);
    const scrolled = index < 0 ? 0 : screen.getByRole("main").scrollTop;
    return new DOMRect(0, Math.max(index, 0) * SECTION_PX - scrolled, 0, SECTION_PX);
  });
});

it("opens on today, and puts a past day on the list when it is picked in the strip", async () => {
  render(<Screen />);
  expect(headings().slice(0, 2)).toEqual(["Prekoračeno1", "17. septembar · Danas · Četvrtak"]);
  expect(screen.queryByText("Stavka 2026-09-16")).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: /^sreda, 16\. septembar/ }));
  expect(screen.getByText("Stavka 2026-09-16")).toBeInTheDocument();
  expect(headings().slice(0, 5)).toEqual([
    "14. septembar · Ponedeljak",
    "15. septembar · Utorak",
    "16. septembar · Juče · Sreda",
    "Prekoračeno1",
    "17. septembar · Danas · Četvrtak",
  ]);
  await waitFor(() => expect(screen.getByRole("main").scrollTop).toBe(2 * SECTION_PX - 4));
});

it("takes the past days off the list again when somebody goes back to today", () => {
  render(<Screen />);
  fireEvent.click(screen.getByRole("button", { name: /^sreda, 2\. septembar/ }));
  expect(headings()[0]).toBe("31. avgust · Ponedeljak");

  fireEvent.click(screen.getByRole("button", { name: "Danas" }));
  expect(headings().slice(0, 2)).toEqual(["Prekoračeno1", "17. septembar · Danas · Četvrtak"]);
  expect(screen.getByRole("main").scrollTop).toBe(SECTION_PX - 4);
});

it("opens a past day from a link", async () => {
  render(<Screen scrollToDay="2026-09-01" />);
  expect(headings()[1]).toBe("1. septembar · Utorak");
  await waitFor(() => expect(screen.getByRole("main").scrollTop).toBe(SECTION_PX - 4));
});

it("marks today while what is late is on top", async () => {
  render(<Screen scrollToDay="2026-09-16" />);
  const main = screen.getByRole("main");
  await waitFor(() => expect(main.scrollTop).toBe(2 * SECTION_PX - 4));
  expect(screen.getByRole("button", { name: "Danas" })).toBeInTheDocument();

  // The jump is over, and somebody scrolls on to "Prekoračeno".
  fireEvent.wheel(main);
  main.scrollTop = 3 * SECTION_PX;
  fireEvent.scroll(main);
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Danas" })).not.toBeInTheDocument(),
  );
});
