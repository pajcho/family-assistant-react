import type { ReactNode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Drawer, DrawerContent, DrawerTitle } from "@/components/ui/drawer";
import { Toaster } from "@/components/ui/toaster";

/** A toast has to be usable while a popup is open, and the popup has to stay. */
const onAction = vi.fn<() => void>();
const onOpenChange = vi.fn<(open: boolean) => void>();

function DialogForm() {
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined}>
        <DialogTitle>Form</DialogTitle>
        <input aria-label="note" />
      </DialogContent>
    </Dialog>
  );
}

function DrawerForm() {
  return (
    <Drawer open onOpenChange={onOpenChange}>
      <DrawerContent aria-describedby={undefined}>
        <DrawerTitle>Form</DrawerTitle>
        <input aria-label="note" />
      </DrawerContent>
    </Drawer>
  );
}

/** Shows a toast over the given popup and returns the toast's button. */
async function showToast(popup: ReactNode) {
  render(
    <>
      {/* The tests run without Tailwind, and this class is what lets a press through. */}
      <style>{".pointer-events-auto { pointer-events: auto }"}</style>
      {popup}
      <Toaster />
    </>,
  );
  toast("News", { action: { label: "Open", onClick: onAction } });
  await act(() => vi.advanceTimersByTimeAsync(1000));
  return screen.getByRole("button", { name: "Open" });
}

beforeEach(() => {
  vi.useFakeTimers();
  // jsdom has no pointer capture, and a toast asks for it on every press.
  Element.prototype.setPointerCapture = vi.fn<(pointerId: number) => void>();
});

afterEach(() => {
  act(() => vi.runAllTimers());
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("Toaster", () => {
  it.each([
    ["a mouse over a dialog", <DialogForm key="dialog" />, "mouse"],
    ["a finger over a drawer", <DrawerForm key="drawer" />, "touch"],
  ])("can be pressed with %s, which stays open", async (_name, popup, pointerType) => {
    const button = await showToast(popup);
    expect(getComputedStyle(document.body).pointerEvents).toBe("none");
    expect(getComputedStyle(button).pointerEvents).toBe("auto");

    fireEvent.pointerDown(button, { pointerType });
    fireEvent.click(button);
    expect(onAction).toHaveBeenCalledOnce();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("keeps its click from a drawer that still waits for one", async () => {
    const button = await showToast(<DrawerForm />);
    // A finger dragged next to the drawer: a press that no click came after.
    fireEvent.pointerDown(document.querySelector('[data-slot="drawer-overlay"]')!, {
      pointerType: "touch",
    });

    fireEvent.pointerDown(button, { pointerType: "touch" });
    fireEvent.click(button);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("does not move the focus, which the popup would take back with the text selected", async () => {
    const button = await showToast(<DialogForm />);
    // A browser moves the focus after "mousedown", unless that is prevented.
    expect(fireEvent.mouseDown(button)).toBe(false);

    // Closing the keyboard of a phone takes the focus out of the field.
    act(() => screen.getByLabelText("note").blur());
    expect(fireEvent.mouseDown(button)).toBe(false);
  });
});
