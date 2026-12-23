import { useState } from "react";
import type { Dispatch, FormEvent, ReactNode, SetStateAction } from "react";
import { AdjustmentsHorizontalIcon, PlusIcon, TrashIcon } from "@heroicons/react/24/outline";

import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { EVENT_REMINDER_OPTIONS, ReminderSelect } from "@/components/ui/reminder-select";
import { useIsDesktop } from "@/components/ui/responsive-dialog";
import { DateField } from "@/components/common/DateField";
import { FieldGroupLabel, FieldHint, FormInput } from "@/components/common/FormControls";
import { MemberMultiSelect } from "@/components/common/MemberMultiSelect";
import { PickerRow, PickerRowPair } from "@/components/common/PickerRow";
import { SwitchRow } from "@/components/common/SwitchRow";
import { TimeField } from "@/components/common/TimeField";
import { cn } from "@/lib/cn";
import type { Activity, ActivitySchedule, WeekPattern } from "@/types/database";
import { DAY_LABELS_FULL } from "@/utils/activity";
import { formatDate } from "@/utils/date";

/**
 * Form payload - the parent page splits this into:
 *   • create/update activity (everything except `rules` and `person_ids`)
 *   • replace schedule rules in one batch (`rules`)
 *   • replace participants in one batch (`person_ids`)
 *
 * All calls are awaited in sequence; failures bubble back as toasts via
 * the mutation hooks.
 */
export type ActivityFormPayload = {
  /** A new activity has one too, see `CreateActivityInput`. */
  id: string;
  person_ids: string[];
  name: string;
  description: string | null;
  active_from: string | null;
  active_to: string | null;
  is_paused: boolean;
  remind_minutes_before: number | null;
  notes: string | null;
  rules: ScheduleRuleDraft[];
};

export type ScheduleRuleDraft = {
  day_of_week: number;
  start_time: string;
  end_time: string;
  week_pattern: WeekPattern;
  recurrence_interval_weeks: number;
};

export type ActivityFormState = {
  /** A new activity gets one at the first try to save it. */
  id: string | null;
  person_ids: string[];
  name: string;
  description: string;
  active_from: string | null;
  active_to: string | null;
  is_paused: boolean;
  remind_minutes_before: number | null;
  notes: string;
  rules: ScheduleRuleDraft[];
};

/** Mobile sub-views the form's picker row can open - see ActivityFormDialog. */
export type ActivityFormViewKind = "details";

const DAY_OPTIONS: ReadonlyArray<{ value: number; label: string }> = DAY_LABELS_FULL.map(
  (label, index) => ({ value: index, label }),
);

/**
 * Pattern dropdown collapses two underlying fields (`week_pattern` +
 * `recurrence_interval_weeks`) into a single select. Composite values like
 * `every:2` are split on submit. Keeps the rule card to three rows.
 */
type PatternOption = {
  value: string;
  label: string;
  pattern: WeekPattern;
  interval: number;
  /** When true, only render this option for people with an alternating shift. */
  requiresAlternatingShift?: boolean;
};

const PATTERN_OPTIONS: ReadonlyArray<PatternOption> = [
  { value: "every:1", label: "Svake nedelje", pattern: "every", interval: 1 },
  { value: "every:2", label: "Svake 2 nedelje", pattern: "every", interval: 2 },
  { value: "every:3", label: "Svake 3 nedelje", pattern: "every", interval: 3 },
  { value: "every:4", label: "Svake 4 nedelje", pattern: "every", interval: 4 },
  {
    value: "A",
    label: "A (jutarnja)",
    pattern: "A",
    interval: 1,
    requiresAlternatingShift: true,
  },
  {
    value: "B",
    label: "B (popodnevna)",
    pattern: "B",
    interval: 1,
    requiresAlternatingShift: true,
  },
];

function patternValueFromRule(rule: ScheduleRuleDraft): string {
  if (rule.week_pattern !== "every") return rule.week_pattern;
  return `every:${Math.max(1, Math.floor(rule.recurrence_interval_weeks))}`;
}

function ruleUpdateFromPattern(
  value: string,
): Pick<ScheduleRuleDraft, "week_pattern" | "recurrence_interval_weeks"> {
  const option = PATTERN_OPTIONS.find((o) => o.value === value);
  if (!option) return { week_pattern: "every", recurrence_interval_weeks: 1 };
  return { week_pattern: option.pattern, recurrence_interval_weeks: option.interval };
}

function emptyRule(): ScheduleRuleDraft {
  return {
    day_of_week: 0,
    start_time: "16:00",
    end_time: "17:00",
    week_pattern: "every",
    recurrence_interval_weeks: 1,
  };
}

/** Seed for the dialog-owned form state. */
export function initialActivityFormState(
  activity: Activity | null | undefined,
  existingRules: ReadonlyArray<ActivitySchedule> | undefined,
  existingPersonIds: ReadonlyArray<string> | undefined,
  fallbackPersonId: string,
): ActivityFormState {
  const rules =
    existingRules && existingRules.length > 0
      ? existingRules.map((r) => ({
          day_of_week: r.day_of_week,
          // Postgres TIME comes back as "HH:MM:SS" - the time input wants "HH:MM".
          start_time: r.start_time.slice(0, 5),
          end_time: r.end_time.slice(0, 5),
          week_pattern: r.week_pattern,
          recurrence_interval_weeks: r.recurrence_interval_weeks ?? 1,
        }))
      : [emptyRule()];

  const person_ids =
    existingPersonIds && existingPersonIds.length > 0
      ? [...existingPersonIds]
      : fallbackPersonId
        ? [fallbackPersonId]
        : [];

  return {
    id: activity?.id ?? null,
    person_ids,
    name: activity?.name ?? "",
    description: activity?.description ?? "",
    active_from: activity?.active_from ?? null,
    active_to: activity?.active_to ?? null,
    is_paused: activity?.is_paused ?? false,
    remind_minutes_before: activity?.remind_minutes_before ?? null,
    notes: activity?.notes ?? "",
    rules,
  };
}

export type ActivityFormProps = {
  /** Dialog-owned state - survives a sub-view opening over the form. */
  form: ActivityFormState;
  setForm: Dispatch<SetStateAction<ActivityFormState>>;
  activity?: Activity | null;
  /** Person ids that have an alternating school-shift anchor. A/B opens up when at least one selected participant qualifies. */
  peopleWithShift: ReadonlySet<string>;
  saving?: boolean;
  /**
   * Read-only payments block (linked payments + monthly breakdown), slotted
   * in above the footer buttons when editing. The dialog owns the data - the
   * form stays a dumb layout shell for it.
   */
  paymentsSection?: ReactNode;
  onSubmit: (payload: ActivityFormPayload) => void;
  onCancel: () => void;
  /** Mobile "Brzi unos" row pushes the Detalji sub-view (dialog's SheetStack). */
  onOpenView: (view: ActivityFormViewKind) => void;
};

/**
 * Mobile (<sm) - the quick-entry layout: name, participants and the session
 * rule cards stay inline (the schedule IS the activity), Pauziraj becomes a
 * switch card on edit; description, season, reminder and notes move behind a
 * more-details row into a sub-view. The dismiss/add bar is pinned by
 * the dialog below the scroll area.
 *
 * Desktop (sm+) - the classic fully-expanded layout, unchanged.
 */
export function ActivityForm({
  form,
  setForm,
  activity,
  peopleWithShift,
  saving = false,
  paymentsSection,
  onSubmit,
  onCancel,
  onOpenView,
}: ActivityFormProps) {
  const isDesktop = useIsDesktop();
  const isEdit = !!activity?.id;
  // A/B opens up when at least one selected participant has an alternating
  // shift. For everyone else the resolver silently skips the A/B rule for
  // their block, which is the right semantic for mixed-shift activities.
  const personHasShift = form.person_ids.some((id) => peopleWithShift.has(id));
  const [showSeason, setShowSeason] = useState<boolean>(
    !!(activity?.active_from || activity?.active_to),
  );

  const handleRuleChange = (index: number, patch: Partial<ScheduleRuleDraft>) => {
    setForm((s) => {
      const next = s.rules.slice();
      next[index] = { ...next[index], ...patch };
      return { ...s, rules: next };
    });
  };

  const handleAddRule = () => {
    setForm((s) => ({ ...s, rules: [...s.rules, emptyRule()] }));
  };

  const handleRemoveRule = (index: number) => {
    setForm((s) => ({ ...s, rules: s.rules.filter((_, i) => i !== index) }));
  };

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmedName = form.name.trim();
    if (!trimmedName || form.person_ids.length === 0) return;

    // Drop rules with invalid times (end <= start) silently - the row UI
    // already nudges with the inputs going red; submitting just skips them.
    const validRules = form.rules
      .filter((r) => r.start_time && r.end_time && r.end_time > r.start_time)
      // When no selected participant has a shift, A/B rules don't make
      // sense - coerce to 'every' so the row still survives.
      .map((r) =>
        !personHasShift && r.week_pattern !== "every"
          ? { ...r, week_pattern: "every" as const, recurrence_interval_weeks: 1 }
          : r,
      );

    // Kept, so that saving again after an error sends the same id.
    const id = form.id ?? crypto.randomUUID();
    setForm((s) => ({ ...s, id }));
    onSubmit({
      id,
      person_ids: form.person_ids,
      name: trimmedName,
      description: form.description.trim() || null,
      active_from: form.active_from,
      active_to: form.active_to,
      is_paused: form.is_paused,
      remind_minutes_before: form.remind_minutes_before,
      notes: form.notes.trim() || null,
      rules: validRules,
    });
  };

  const nameField = (
    <div>
      <FieldGroupLabel>
        <label htmlFor="name">Naziv aktivnosti *</label>
      </FieldGroupLabel>
      <FormInput
        id="name"
        value={form.name}
        onChange={(e) => setForm((s) => ({ ...s, name: e.target.value }))}
        required
        placeholder="npr. Trening fudbala"
      />
    </div>
  );

  const participantsField = (
    <div className="space-y-1">
      <MemberMultiSelect
        label="Učesnici *"
        value={form.person_ids}
        onChange={(person_ids) => setForm((s) => ({ ...s, person_ids }))}
      />
      {form.person_ids.length === 0 ? (
        <p className="px-0.5 text-[11px] font-normal text-warn">Izaberi bar jednog učesnika.</p>
      ) : null}
    </div>
  );

  const rulesSection = (
    <div className="space-y-3 rounded-lg border border-border bg-card p-3">
      <div className="flex items-center justify-between">
        <FieldGroupLabel className="mt-0 mb-0">Termini *</FieldGroupLabel>
        <Button type="button" variant="outline" size="sm" onClick={handleAddRule}>
          <PlusIcon className="mr-1 h-4 w-4" />
          Dodaj termin
        </Button>
      </div>
      {!personHasShift ? (
        <FieldHint>
          Postavi školsku smenu za ovu osobu da bi mogao da koristiš A/B nedelje.
        </FieldHint>
      ) : null}
      <div className="space-y-2">
        {form.rules.length === 0 ? (
          <p className="text-sm text-muted-foreground">Dodaj bar jedan termin.</p>
        ) : null}
        {form.rules.map((rule, index) => {
          const invalid = !!rule.start_time && !!rule.end_time && rule.end_time <= rule.start_time;
          return (
            <div
              key={index}
              className={cn(
                // Card-style stacked layout - works in the narrow drawer on
                // mobile and stays readable on desktop. Day select on top
                // gets the full row width so the longest names (Ponedeljak,
                // never truncate.
                "space-y-2 rounded-lg border p-2",
                invalid ? "border-neg bg-neg-soft/40" : "border-border",
              )}
            >
              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <NativeSelect
                    value={rule.day_of_week}
                    onChange={(next) => handleRuleChange(index, { day_of_week: next })}
                    options={DAY_OPTIONS}
                    parse={(raw) => Number(raw)}
                  />
                </div>
                <button
                  type="button"
                  aria-label="Ukloni termin"
                  onClick={() => handleRemoveRule(index)}
                  className="grid size-11 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-neg-soft hover:text-neg focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <TrashIcon className="h-4 w-4" />
                </button>
              </div>
              <PickerRowPair>
                <TimeField
                  label="Od"
                  value={rule.start_time}
                  onChange={(value) => handleRuleChange(index, { start_time: value ?? "" })}
                />
                <TimeField
                  label="Do"
                  value={rule.end_time}
                  onChange={(value) => handleRuleChange(index, { end_time: value ?? "" })}
                />
              </PickerRowPair>
              {/* Pattern dropdown - composite values like `every:2` carry
                  both the week_pattern and the recurrence interval so the
                  rule card stays a single row of fields. A/B options are
                  filtered out for people without an alternating shift. */}
              <NativeSelect
                value={patternValueFromRule(rule)}
                onChange={(next) => handleRuleChange(index, ruleUpdateFromPattern(next))}
                options={PATTERN_OPTIONS.filter(
                  (o) => !o.requiresAlternatingShift || personHasShift,
                ).map((o) => ({ value: o.value, label: o.label }))}
                parse={(raw) => raw}
              />
            </div>
          );
        })}
      </div>
    </div>
  );

  if (!isDesktop) {
    // --- Mobile: "Brzi unos" ---
    const detailParts: string[] = [];
    if (form.description.trim()) detailParts.push("Opis ✓");
    if (form.active_from || form.active_to) {
      const from = form.active_from ? formatDate(form.active_from) : "…";
      const to = form.active_to ? formatDate(form.active_to) : "…";
      detailParts.push(`Sezona ${from} - ${to}`);
    }
    if (form.remind_minutes_before != null) {
      const reminder = EVENT_REMINDER_OPTIONS.find((o) => o.value === form.remind_minutes_before);
      if (reminder) detailParts.push(reminder.label);
    }
    if (form.notes.trim()) detailParts.push("Beleške ✓");
    const detailCount =
      (form.description.trim() ? 1 : 0) +
      (form.active_from || form.active_to ? 1 : 0) +
      (form.remind_minutes_before != null ? 1 : 0) +
      (form.notes.trim() ? 1 : 0);

    return (
      <form id="activity-form" className="space-y-3" onSubmit={handleSubmit}>
        {nameField}
        {participantsField}
        {rulesSection}
        {isEdit ? (
          <SwitchRow
            title="Pauziraj aktivnost"
            description="Dok je pauzirana, termini se ne prikazuju u agendi."
            checked={form.is_paused}
            onChange={(is_paused) => setForm((s) => ({ ...s, is_paused }))}
          />
        ) : null}
        <PickerRow
          title="Više detalja"
          summary={
            detailParts.length > 0 ? detailParts.join(" · ") : "Opis · sezona · podsetnik · beleške"
          }
          icon={<AdjustmentsHorizontalIcon className="size-[17px]" />}
          count={detailCount}
          onClick={() => onOpenView("details")}
        />
        {paymentsSection}
      </form>
    );
  }

  // --- Desktop: fully-expanded layout, same field order ---
  return (
    <form className="space-y-3" onSubmit={handleSubmit}>
      {nameField}
      {participantsField}
      <div>
        <FieldGroupLabel>
          <label htmlFor="description">Opis</label>
        </FieldGroupLabel>
        <FormInput
          id="description"
          value={form.description}
          onChange={(e) => setForm((s) => ({ ...s, description: e.target.value }))}
          placeholder="dodatni detalji (opciono)"
        />
      </div>

      {rulesSection}

      <div>
        <button
          type="button"
          className="min-h-11 text-sm font-normal text-muted-foreground underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          onClick={() => setShowSeason((v) => !v)}
        >
          {showSeason ? "Sakrij sezonu" : "Postavi sezonu (od / do)"}
        </button>
        {showSeason ? (
          <div className="mt-2 space-y-2">
            <DateField
              id="active_from"
              label="Od"
              value={form.active_from}
              onChange={(value) => setForm((s) => ({ ...s, active_from: value }))}
              placeholder="npr. 1. septembar"
              clearable
            />
            <DateField
              id="active_to"
              label="Do"
              value={form.active_to}
              onChange={(value) => setForm((s) => ({ ...s, active_to: value }))}
              placeholder="npr. 15. jun"
              minDate={form.active_from}
              clearable
            />
          </div>
        ) : null}
      </div>

      {isEdit ? (
        <SwitchRow
          title="Pauziraj aktivnost"
          description="Dok je pauzirana, termini se ne prikazuju u agendi."
          checked={form.is_paused}
          onChange={(is_paused) => setForm((s) => ({ ...s, is_paused }))}
        />
      ) : null}

      <div>
        <FieldGroupLabel>
          <label htmlFor="activity-reminder">Podsetnik</label>
        </FieldGroupLabel>
        <ReminderSelect
          id="activity-reminder"
          value={form.remind_minutes_before}
          onChange={(value) => setForm((s) => ({ ...s, remind_minutes_before: value }))}
          options={EVENT_REMINDER_OPTIONS}
        />
        <FieldHint>
          Svaki učesnik dobija push obaveštenje. Otkazani i pomereni termini se preskaču.
        </FieldHint>
      </div>

      <div>
        <FieldGroupLabel>
          <label htmlFor="notes">Beleške</label>
        </FieldGroupLabel>
        <FormInput
          id="notes"
          value={form.notes}
          onChange={(e) => setForm((s) => ({ ...s, notes: e.target.value }))}
          placeholder="lokacija, trener, itd."
        />
      </div>

      {paymentsSection}

      <div className="flex justify-end gap-2 pt-2">
        <Button type="button" variant="outline" onClick={onCancel} disabled={saving}>
          Odustani
        </Button>
        <Button type="submit" disabled={saving}>
          {isEdit ? "Sačuvaj izmene" : "Dodaj"}
        </Button>
      </div>
    </form>
  );
}
