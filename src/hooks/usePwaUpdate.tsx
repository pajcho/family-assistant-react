import { useEffect, useRef } from "react";
import { useRouterState } from "@tanstack/react-router";
import { useRegisterSW } from "virtual:pwa-register/react";
import { toast } from "sonner";

import { KidUpdateToast } from "@/components/kid/KidUpdateToast";
import { isKidShellPath } from "@/types/kid";

/**
 * Listens for service-worker updates from vite-plugin-pwa.
 *
 * When a new SW activates (because a fresh deploy went live), this surfaces
 * a persistent sonner toast with a refresh action. We deliberately don't
 * silently reload - users may have unsaved input in a dialog. The toast
 * stays until they dismiss or refresh, and it can be pressed over an open
 * dialog: when something is typed in there, it asks before it reloads.
 *
 * Mount this hook ONCE inside the authenticated app shell.
 *
 * Update detection: vite-plugin-pwa only checks for a new sw.js at
 * registration time. For a long-lived PWA (iOS home-screen install
 * stays "open" for days at a time), that means a freshly deployed
 * version is invisible until the user closes and reopens the app. We
 * widen the trigger surface by:
 *   1. polling via `registration.update()` every UPDATE_INTERVAL_MS
 *   2. forcing a check whenever the document becomes visible again -
 *      iOS suspends background tabs / PWAs, so coming back into focus
 *      is the natural moment to look for a new deploy.
 *
 * A child gets the same news in their own shell's clothes and their own
 * words - see `KidUpdateToast`.
 */
const UPDATE_INTERVAL_MS = 30 * 60 * 1000;

/** How long the question about unsaved text waits, before the update is offered again. */
const QUESTION_MS = 8_000;
/** A press this soon after the question is the rest of a double tap, not an answer. */
const DOUBLE_TAP_MS = 600;

const openPopups = () => Array.from(document.querySelectorAll('[role="dialog"]'));

/** Popups that were typed in, themselves or in a popup on top of them. */
const typedPopups = new WeakSet<Element>();

/**
 * Whether a reload would throw away text typed in an open popup. A popup without
 * a text field is not a form: what was typed on top of it is saved or given up.
 */
function hasTypedInPopup(): boolean {
  return openPopups().some(
    (popup) =>
      typedPopups.has(popup) && popup.querySelector('input:not([type="checkbox"]), textarea'),
  );
}

export function usePwaUpdate(): void {
  const registrationRef = useRef<ServiceWorkerRegistration | null>(null);
  // The hook is mounted once, in `__root`, above both shells - so which toast
  // to show is a question about where the user is RIGHT NOW, not about where
  // they were when the update landed.
  const isKid = useRouterState({ select: (state) => isKidShellPath(state.location.pathname) });

  const {
    needRefresh: [needRefresh, setNeedRefresh],
    updateServiceWorker,
  } = useRegisterSW({
    onRegisterError(error) {
      console.error("[pwa] SW registration failed", error);
    },
    onRegisteredSW(_swUrl, registration) {
      // Hold onto the registration so the polling + focus effect below
      // can call `.update()` on it.
      registrationRef.current = registration ?? null;
    },
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    // In dev the SW is rebuilt on every change, so `reg.update()` here would
    // perpetually re-detect a "new" version and re-fire the toast below. The
    // real update flow only matters for a production build - exercise it with
    // `vite preview`, not `vite dev`.
    if (!import.meta.env.PROD) return;
    const check = () => {
      const reg = registrationRef.current;
      if (!reg) return;
      void reg.update().catch(() => {
        // Network blip / SW gone - nothing actionable, ignore.
      });
    };

    const interval = window.setInterval(check, UPDATE_INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") check();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", check);

    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", check);
    };
  }, []);

  // Typing can start long before an update arrives, so this listens all along. It
  // marks every open popup: a note typed in a sub-view belongs to the form under it.
  useEffect(() => {
    const onInput = () => openPopups().forEach((popup) => typedPopups.add(popup));
    window.addEventListener("input", onInput);
    return () => window.removeEventListener("input", onInput);
  }, []);

  useEffect(() => {
    // Scope the prompt to production: see the polling effect above - in dev
    // `needRefresh` flips on every rebuild, so the toast would never stop
    // reappearing.
    if (!import.meta.env.PROD) return;
    if (!needRefresh) return;
    const refresh = () => {
      void updateServiceWorker(true);
    };
    const onDismiss = () => setNeedRefresh(false);
    let id: string | number;

    const offer = () => {
      id = toast("Nova verzija dostupna", {
        description: "Osveži aplikaciju da preuzmeš najnovije izmene.",
        duration: Infinity,
        action: { label: "Osveži", onClick: () => (hasTypedInPopup() ? ask() : refresh()) },
        onDismiss,
      });
    };
    const ask = () => {
      const askedAt = Date.now();
      id = toast.warning("Imaš nesačuvan unos", {
        description: "Osvežavanje će ga obrisati.",
        duration: QUESTION_MS,
        action: {
          label: "Ipak osveži",
          // This button comes up where "Osveži" was, right under the finger.
          onClick: (event) => {
            if (Date.now() - askedAt < DOUBLE_TAP_MS) event.preventDefault();
            else refresh();
          },
        },
        // No answer means "not now": the offer comes back, for after the text is saved.
        onAutoClose: offer,
        onDismiss,
      });
    };

    // Same event, two audiences. `toast.custom` rather than the description +
    // action shape above because the kid card brings its own surface, radius
    // and buttons - none of which sonner's default toast can be talked into.
    // It never asks: nothing in the kid shell's sheets can be typed into.
    if (isKid) {
      id = toast.custom(
        (toastId) => (
          <KidUpdateToast onRefresh={refresh} onDismiss={() => toast.dismiss(toastId)} />
        ),
        { duration: Infinity, onDismiss },
      );
    } else {
      offer();
    }
    return () => {
      toast.dismiss(id);
    };
  }, [isKid, needRefresh, setNeedRefresh, updateServiceWorker]);
}
