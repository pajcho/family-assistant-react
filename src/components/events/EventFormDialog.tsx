import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ReminderSelect } from "@/components/ui/reminder-select";
import {
  ResponsiveDialogContent,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
  useIsDesktop,
} from "@/components/ui/responsive-dialog";
import { SheetStackHeader, SheetStackViews, useSheetStack } from "@/components/common/SheetStack";
import { MemberMultiSelect } from "@/components/common/MemberMultiSelect";
import {
  EventForm,
  initialEventFormState,
  type EventFormDefaults,
  type EventFormPayload,
  type EventFormViewKind,
} from "@/components/events/EventForm";
import type { Event } from "@/types/database";
import { useToday } from "@/hooks/useToday";

export type EventFormDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  event: Event | null;
  /** Assignees of the event being edited; empty/omitted when adding. */
  initialPersonIds?: string[];
  /** ADD-mode prefill (e.g. "Organizuj proslavu") - see EventFormDefaults. */
  defaults?: EventFormDefaults;
  /** Dialog title override; falls back to the add/edit event title. */
  title?: string;
  /** Inline error banner shown above the form (e.g. mutation failure). */
  error?: string | null;
  saving?: boolean;
  onSubmit: (payload: EventFormPayload) => void;
};

type View = { kind: "form" | EventFormViewKind };

/**
 * The "Brzi unos" shell around <EventForm> - same architecture as
 * PaymentFormDialog: dialog-owned SheetStack (the mobile more-details row pushes
 * the Detalji sub-view into the same sheet), dialog-owned form state (so the
 * a sub-view opening over the form keeps what was typed), reseed on open / entity /
 * defaults change, pinned mobile footer. Desktop renders fully expanded.
 */
export function EventFormDialog({
  open,
  onOpenChange,
  event,
  initialPersonIds,
  defaults,
  title: titleOverride,
  error,
  saving,
  onSubmit,
}: EventFormDialogProps) {
  const today = useToday();
  const stack = useSheetStack<View>(open, onOpenChange, { kind: "form" });
  const seed = initialEventFormState(event, initialPersonIds ?? [], defaults, today.str);
  const [form, setForm] = useState(seed);
  const { reset: resetStack } = stack;

  // Reseed on every open, and while open when the event, its assignees or the defaults
  // change, because the assignees can load after the form opened. Compared serialized,
  // because callers pass fresh arrays, and without `today`, so that midnight doesn't wipe
  // a form mid-typing. Once a save started, the open form is not reseeded any more: when
  // a save stops halfway the lists reload, and the form holds what still has to be saved.
  // Adjusted during render, as in ActivityFormDialog.
  const seedKey = open ? JSON.stringify([event, initialPersonIds, defaults]) : null;
  const [seededFor, setSeededFor] = useState(seedKey);
  if (seedKey !== seededFor) {
    setSeededFor(seedKey);
    const isOpening = seededFor === null;
    if (open && (isOpening || !(saving || error))) {
      setForm(seed);
      resetStack();
    }
  }

  const title = titleOverride ?? (event ? "Izmeni događaj" : "Dodaj događaj");
  const isDesktop = useIsDesktop();

  const mobileFooterFor = (view: View) =>
    !isDesktop && view.kind === "form" ? (
      <div className="flex gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={() => onOpenChange(false)}
          disabled={saving}
        >
          Odustani
        </Button>
        <Button type="submit" form="event-form" disabled={saving} className="flex-1">
          {event ? "Sačuvaj izmene" : "Dodaj"}
        </Button>
      </div>
    ) : undefined;

  return (
    <SheetStackViews
      stack={stack}
      render={(view) => (
        <ResponsiveDialogContent stickyFooter={mobileFooterFor(view)}>
          {view.kind === "form" ? (
            <>
              <ResponsiveDialogHeader>
                <ResponsiveDialogTitle>{title}</ResponsiveDialogTitle>
              </ResponsiveDialogHeader>
              {error ? (
                <div className="mb-4 rounded-lg bg-neg-soft p-3 text-sm font-normal text-neg">
                  {error}
                </div>
              ) : null}
              <EventForm
                form={form}
                setForm={setForm}
                event={event}
                saving={saving}
                // A saved form is still there while its sheet slides away, and Enter must
                // not save it again.
                onSubmit={(payload) => open && onSubmit(payload)}
                onCancel={() => onOpenChange(false)}
                onOpenView={(kind) => stack.push({ kind })}
              />
            </>
          ) : (
            <>
              <SheetStackHeader title="Detalji" onBack={stack.pop} />
              <div className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="description">Opis</Label>
                  <Input
                    id="description"
                    value={form.description}
                    onChange={(e) => setForm((s) => ({ ...s, description: e.target.value }))}
                    placeholder="detalji događaja"
                  />
                </div>
                <MemberMultiSelect
                  label="Za koga (opciono)"
                  value={form.personIds}
                  onChange={(personIds) => setForm((s) => ({ ...s, personIds }))}
                />
                {/* Reminders anchor to a start_time, so this only shows once one
                  is set on the main form (matches the desktop gating). */}
                {!form.allDay && form.start_time ? (
                  <div className="space-y-2">
                    <Label htmlFor="reminder">Podsetnik</Label>
                    <ReminderSelect
                      id="reminder"
                      value={form.remind_minutes_before}
                      onChange={(value) => setForm((s) => ({ ...s, remind_minutes_before: value }))}
                    />
                  </div>
                ) : null}
                <div className="space-y-2">
                  <Label htmlFor="notes">Napomene (poklon, itd.)</Label>
                  <Input
                    id="notes"
                    value={form.notes}
                    onChange={(e) => setForm((s) => ({ ...s, notes: e.target.value }))}
                    placeholder="npr. Kupljena knjiga, ostalo za pakovanje"
                  />
                </div>
              </div>
            </>
          )}
        </ResponsiveDialogContent>
      )}
    />
  );
}
