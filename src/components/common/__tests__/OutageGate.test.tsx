import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Outage } from "@/lib/outage";

/**
 * The gate in front of the whole app: closed only when the app cannot reach
 * its data at the moment it opens, and opened again by a reload once it can.
 */
const h = vi.hoisted(() => ({
  pathname: "/calendar",
  findOutage: vi.fn<() => Promise<Outage | null>>(),
  reload: vi.fn<() => void>(),
}));

vi.mock("@/lib/outage", () => ({ findOutage: h.findOutage }));

vi.mock("@tanstack/react-router", () => ({
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) =>
    select({ location: { pathname: h.pathname } }),
}));

import { OutageGate } from "@/components/common/OutageGate";

const BACKEND_DOWN = "Aplikacija trenutno nije dostupna";
const NO_INTERNET = "Nema internet veze";

/** Opens the app and lets the first check finish. Returns a way to move to another page. */
async function open() {
  const app = () => (
    <OutageGate>
      <p>the app</p>
    </OutageGate>
  );
  const { rerender } = render(app());
  await act(async () => {});
  return async (pathname: string) => {
    h.pathname = pathname;
    rerender(app());
    await act(async () => {});
  };
}

const heading = () => screen.getByRole("heading").textContent;
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("location", { ...window.location, reload: h.reload });
  h.pathname = "/calendar";
  h.findOutage.mockResolvedValue("internet");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("OutageGate", () => {
  it("shows the app while the first check is still running", async () => {
    h.findOutage.mockReturnValue(new Promise(() => {}));
    await open();
    expect(screen.getByText("the app")).toBeInTheDocument();
  });

  it("leaves the app alone when the backend answers", async () => {
    h.findOutage.mockResolvedValue(null);
    await open();
    await pass(60_000);
    expect(screen.getByText("the app")).toBeInTheDocument();
    expect(h.findOutage).toHaveBeenCalledTimes(1);
  });

  it.each<[Outage, string, string]>([
    ["backend", "/calendar", BACKEND_DOWN],
    ["internet", "/calendar", NO_INTERNET],
    ["backend", "/kid/schedule", "Aplikacija se odmara"],
    ["internet", "/kid/schedule", "Nema interneta"],
    // The preview is a parent looking at their child's app.
    ["internet", "/kid/preview", NO_INTERNET],
  ])("without the %s, %s says: %s", async (outage, pathname, title) => {
    h.findOutage.mockResolvedValue(outage);
    h.pathname = pathname;
    await open();
    expect(heading()).toBe(title);
    expect(screen.queryByText("the app")).not.toBeInTheDocument();
  });

  it("leaves a child's QR link alone, and asks on the page after it", async () => {
    h.pathname = "/kid/link";
    const goTo = await open();
    expect(screen.getByText("the app")).toBeInTheDocument();

    await goTo("/kid");
    expect(heading()).toBe("Nema interneta");
  });

  it("ignores an answer that comes once the QR link is open", async () => {
    let answer: (outage: Outage | null) => void = () => {};
    h.findOutage.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    h.pathname = "/kid/login";
    const goTo = await open();
    await goTo("/kid/link");
    await act(async () => answer("internet"));
    expect(screen.getByText("the app")).toBeInTheDocument();
  });

  it("keeps asking by itself and reloads once the backend answers", async () => {
    await open();
    await pass(31_000);
    expect(h.findOutage).toHaveBeenCalledTimes(2);
    expect(h.reload).not.toHaveBeenCalled();

    h.findOutage.mockResolvedValue(null);
    await pass(30_000);
    expect(h.reload).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the phone gets back online", () => fireEvent(window, new Event("online"))],
    ["the app returns to the foreground", () => fireEvent(document, new Event("visibilitychange"))],
  ])("asks at once when %s", async (_, happen) => {
    await open();
    h.findOutage.mockResolvedValue(null);
    happen();
    await pass(0);
    expect(h.reload).toHaveBeenCalledTimes(1);
  });

  it("says when the internet is back but the backend is still down", async () => {
    await open();
    expect(heading()).toBe(NO_INTERNET);
    h.findOutage.mockResolvedValue("backend");
    fireEvent(window, new Event("online"));
    await pass(0);
    expect(heading()).toBe(BACKEND_DOWN);
    expect(h.reload).not.toHaveBeenCalled();
  });

  it("asks on the button and says so while it does", async () => {
    await open();
    let answer: (outage: Outage | null) => void = () => {};
    h.findOutage.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    fireEvent.click(screen.getByRole("button", { name: "Pokušaj ponovo" }));
    expect(screen.getByRole("button", { name: "Proveravam…" })).toBeDisabled();

    await act(async () => answer("internet"));
    expect(screen.getByRole("button", { name: "Pokušaj ponovo" })).toBeEnabled();
    expect(h.reload).not.toHaveBeenCalled();
  });
});
