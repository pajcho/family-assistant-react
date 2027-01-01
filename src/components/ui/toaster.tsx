import { Toaster as SonnerToaster } from "sonner";

/**
 * All the toasts of the app. Mounted once, in `__root`.
 *
 * An open popup (dialog, sheet) switches presses off for the rest of the page
 * and closes on any press outside itself. The toasts are drawn above it without
 * being a part of it, so on their own they would let a press through, and it
 * would close the popup with everything typed in it. The box around them makes
 * a toast pressable again, and keeps the press from the popup underneath.
 */
export function Toaster() {
  return (
    <div
      role="presentation"
      className="pointer-events-auto"
      onPointerDown={(event) => event.stopPropagation()}
      // On a touch screen a popup closes on the click that follows the press.
      onClick={(event) => event.stopPropagation()}
      onMouseDown={(event) => {
        // A popup takes back a focus that leaves it, with the whole field selected:
        // a phone opens its keyboard, and the next key replaces what was typed. So
        // a press does not move the focus while one is open.
        if (document.querySelector('[role="dialog"]')) event.preventDefault();
      }}
    >
      <SonnerToaster richColors position="top-center" />
    </div>
  );
}
