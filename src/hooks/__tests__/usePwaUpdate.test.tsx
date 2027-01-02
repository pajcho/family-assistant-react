import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * "Osveži" reloads the app, so it must not throw away what is typed in an open
 * popup without asking first.
 */
const h = vi.hoisted(() => ({
  setNeedRefresh: vi.fn<(needRefresh: boolean) => void>(),
  updateServiceWorker: vi.fn<(reload: boolean) => Promise<void>>(),
}));

vi.mock("virtual:pwa-register/react", () => ({
  useRegisterSW: () => ({
    needRefresh: [true, h.setNeedRefresh],
    updateServiceWorker: h.updateServiceWorker,
  }),
}));

vi.mock("@tanstack/react-router", () => ({
  useRouterState: ({ select }: { select: (state: unknown) => unknown }) =>
    select({ location: { pathname: "/calendar" } }),
}));

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Toaster } from "@/components/ui/toaster";
import { usePwaUpdate } from "@/hooks/usePwaUpdate";

/** The app with these popups open. "details" only shows things, the others have a text field. */
function App({ popups }: { popups: string[] }) {
  usePwaUpdate();
  return (
    <>
      {popups.map((name) => (
        <Dialog key={name} open>
          <DialogContent aria-describedby={undefined}>
            <DialogTitle>{name}</DialogTitle>
            {name === "details" ? null : <input aria-label={name} defaultValue="saved earlier" />}
          </DialogContent>
        </Dialog>
      ))}
      <Toaster />
    </>
  );
}

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const button = (name: string) => screen.queryByRole("button", { name });
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const typeIn = (name: string) =>
  fireEvent.input(screen.getByRole("textbox", { name }), { target: { value: "new text" } });

async function openApp(popups: string[]) {
  const { rerender } = render(<App popups={popups} />);
  await pass(1000);
  return (next: string[]) => rerender(<App popups={next} />);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("PROD", true);
});

afterEach(async () => {
  // A pressed toast needs a moment to leave, or the next test would still see it.
  await pass(1000);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("usePwaUpdate", () => {
  it("reloads at once when nothing was typed in the open popup", async () => {
    await openApp(["form"]);
    press("Osveži");
    expect(h.updateServiceWorker).toHaveBeenCalledWith(true);
  });

  it("asks before a reload that would lose typed text", async () => {
    await openApp(["form"]);
    typeIn("form");
    press("Osveži");
    await pass(1000);
    expect(h.updateServiceWorker).not.toHaveBeenCalled();

    press("Ipak osveži");
    expect(h.updateServiceWorker).toHaveBeenCalledWith(true);
  });

  it("asks about text typed in a sub-view that is closed by now", async () => {
    const show = await openApp(["form"]);
    show(["form", "sub-view"]);
    typeIn("sub-view");
    show(["form"]);
    press("Osveži");
    expect(h.updateServiceWorker).not.toHaveBeenCalled();
  });

  it("reloads at once when the form that was typed in is closed", async () => {
    const show = await openApp(["details"]);
    show(["details", "form"]);
    typeIn("form");
    show(["details"]);
    press("Osveži");
    expect(h.updateServiceWorker).toHaveBeenCalledWith(true);
  });

  it("does not take the second tap of a double tap for an answer", async () => {
    await openApp(["form"]);
    typeIn("form");
    press("Osveži");
    await pass(200);
    press("Ipak osveži");
    await pass(1000);
    expect(h.updateServiceWorker).not.toHaveBeenCalled();
    expect(button("Ipak osveži")).toBeInTheDocument();
  });

  it("offers the update again when the question gets no answer", async () => {
    await openApp(["form"]);
    typeIn("form");
    press("Osveži");
    await pass(10_000);
    expect(button("Ipak osveži")).not.toBeInTheDocument();
    expect(button("Osveži")).toBeInTheDocument();
  });
});
