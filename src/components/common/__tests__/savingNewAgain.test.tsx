import { useState } from "react";
import type { ComponentType } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A new event, activity, task or school break is saved in several requests: the
 * row, then its people. When one of them fails, or its answer gets lost, the form
 * stays open and the user saves again. That has to finish the same row.
 *
 * The real forms and hooks run here, against rows held in memory.
 */

type Row = Record<string, unknown>;

const db = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  writes: 0,
  /** The write that goes wrong. */
  cut: null as { write: number; outcome: string } | null,
}));

vi.mock("@/lib/supabase", () => ({
  supabase: {
    from: (table: string) => {
      const rows = () => db.tables[table] ?? [];
      // The forms only need an answer to their reads, so all of them find nothing.
      const read: unknown = new Proxy(
        {},
        {
          get: (_target, key) =>
            key === "then"
              ? (resolve: (answer: unknown) => void) => resolve({ data: [], error: null })
              : () => read,
        },
      );
      const write = (next: () => Row[]) => {
        db.writes += 1;
        const outcome = db.cut?.write === db.writes ? db.cut.outcome : null;
        if (outcome !== "fails") db.tables[table] = next();
        const answer = Promise.resolve(
          outcome
            ? { data: null, error: { message: "Nema veze" } }
            : { data: rows().at(-1), error: null },
        );
        return Object.assign(answer, { select: () => ({ single: () => answer }) });
      };
      return {
        select: () => read,
        insert: (added: Row | Row[]) =>
          write(() => [
            ...rows(),
            ...[added].flat().map((row, i) => ({ id: `row-${rows().length + i}`, ...row })),
          ]),
        upsert: (row: Row) =>
          write(() => [
            ...rows().filter((old) => old.id !== row.id),
            { ...rows().find((old) => old.id === row.id), ...row },
          ]),
        delete: () => ({
          eq: (column: string, value: unknown) =>
            write(() => rows().filter((row) => row[column] !== value)),
        }),
      };
    },
  },
}));

const members = vi.hoisted(() => [
  { id: "ana", first_name: "Ana" },
  { id: "vid", first_name: "Vid" },
]);
vi.mock("@/hooks/useFamilyMembers", () => ({
  useFamilyMembers: () => ({ members, byId: new Map(members.map((m) => [m.id, m])) }),
}));
vi.mock("@/hooks/useProfile", () => ({
  useProfile: () => ({ familyId: "fam-1", profile: { id: "ana" } }),
}));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: { id: "ana" } }) }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => () => {} }));

import { ActivityAddDialog } from "@/components/activities/ActivityAddDialog";
import { BirthdayFormDialog } from "@/components/birthdays/BirthdayFormDialog";
import { ExpenseFormDialog } from "@/components/budget/ExpenseFormDialog";
import { EventQuickAddFlow } from "@/components/events/EventQuickAddFlow";
import { SchoolOptionsSheet } from "@/components/school/SchoolOptionsSheet";
import { TaskQuickAddFlow } from "@/components/tasks/TaskQuickAddFlow";
import type { BellSchedule, Birthday, Expense, Profile, SchoolShiftAnchor } from "@/types/database";

type FormProps = { open: boolean; onOpenChange: (open: boolean) => void };

function NewSchoolBreak(props: FormProps) {
  return (
    <SchoolOptionsSheet
      {...props}
      initialView={{ kind: "breakForm", breakId: null }}
      members={members as Profile[]}
      anchorsByPersonId={new Map(members.map((m) => [m.id, {} as SchoolShiftAnchor]))}
      timeBandByPerson={new Map()}
      entries={[]}
      bell={{} as BellSchedule}
    />
  );
}

/** `writes` is how many one save takes. */
const FORMS = [
  {
    label: "event",
    Form: EventQuickAddFlow,
    table: "events",
    people: "event_participants",
    writes: 3,
  },
  {
    label: "activity",
    Form: ActivityAddDialog,
    table: "activities",
    people: "activity_participants",
    writes: 5,
  },
  { label: "task", Form: TaskQuickAddFlow, table: "tasks", people: "task_assignees", writes: 3 },
  {
    label: "school break",
    Form: NewSchoolBreak,
    table: "school_breaks",
    people: "school_break_members",
    writes: 3,
  },
];

// A closed sheet stays on screen until its animation ends. jsdom has no animations,
// so this gives every sheet one that never ends: a closed form can still be saved.
const computedStyle = window.getComputedStyle.bind(window);
vi.spyOn(window, "getComputedStyle").mockImplementation((element) =>
  Object.defineProperty(computedStyle(element), "animationName", {
    get: () => element.getAttribute("data-state") ?? "none",
  }),
);

// `hidden`, because an open sheet hides everything under it.
const tap = (name: string | RegExp) =>
  fireEvent.click(screen.getByRole("button", { name, hidden: true }));

/** Shows a form under a button that opens and closes it. */
function renderForm(Form: ComponentType<FormProps>) {
  const client = new QueryClient();
  const reload = vi.spyOn(client, "invalidateQueries");
  function Screen() {
    const [open, setOpen] = useState(true);
    return (
      <>
        <button type="button" onClick={() => setOpen(!open)}>
          {open ? "Zatvori formu" : "Otvori formu"}
        </button>
        <Form open={open} onOpenChange={setOpen} />
      </>
    );
  }
  render(
    <QueryClientProvider client={client}>
      <Screen />
    </QueryClientProvider>,
  );

  const fill = (name: string, people: string[]) => {
    fireEvent.change(screen.getByRole("textbox", { name: /^Naziv/, hidden: true }), {
      target: { value: name },
    });
    // Only the event form keeps its people one level deeper.
    if (!screen.queryByRole("button", { name: "Vid", hidden: true })) tap(/^Više detalja/);
    for (const member of members) {
      const chip = screen.getByRole("button", { name: member.first_name, hidden: true });
      const picked = chip.getAttribute("aria-pressed") === "true";
      if (picked !== people.includes(member.id)) fireEvent.click(chip);
    }
  };
  const save = async () => {
    tap(/^(Dodaj|Dodaj zadatak|Sačuvaj|Sačuvaj izmene)$/);
    await waitFor(() => expect(client.isMutating()).toBe(0));
  };
  return { fill, save, reload };
}

beforeEach(() => {
  db.tables = {};
  db.writes = 0;
  db.cut = null;
});

describe.each(FORMS)("a new $label", ({ Form, table, people, writes }) => {
  const saved = () => ({
    names: (db.tables[table] ?? []).map((row) => row.name),
    people: (db.tables[people] ?? []).map((row) => row.person_id),
  });

  it.each(
    Array.from({ length: writes }, (_, i) => [
      [i + 1, "fails"] as const,
      [i + 1, "loses its answer"] as const,
    ]).flat(),
  )("is there once when write %i %s and the user saves again", async (write, outcome) => {
    const { fill, save, reload } = renderForm(Form);
    db.cut = { write, outcome };
    fill("Prvi", ["ana", "vid"]);
    await save();
    expect(reload).toHaveBeenCalledWith({ queryKey: [table, "fam-1"] });

    db.cut = null;
    // Nobody any more, except on an activity: that one always has somebody.
    const last = table === "activities" ? ["vid"] : [];
    fill("Drugi", last);
    await save();
    expect(saved()).toEqual({ names: ["Drugi"], people: last });
  });

  it("is not saved again from its closing form, and the next one is another row", async () => {
    const { fill, save } = renderForm(Form);
    fill("Prvi", ["ana"]);
    await save();
    await screen.findByText("Otvori formu");
    await save();
    expect(db.writes).toBe(writes);

    tap("Otvori formu");
    fill("Drugi", ["vid"]);
    await save();
    expect(saved()).toEqual({ names: ["Prvi", "Drugi"], people: ["ana", "vid"] });
  });
});

// These two are saved in one request, but their forms close in the same way.
const onSubmit = vi.fn<() => void>();
const expense = { id: "e", amount: 500, currency: "RSD", spent_on: "2026-01-31" } as Expense;
const birthday = { id: "b", name: "Baka Mira", birth_date: "1955-04-12" } as Birthday;
it.each([
  [
    "expense",
    (props: FormProps) => <ExpenseFormDialog {...props} expense={expense} onSubmit={onSubmit} />,
  ],
  [
    "birthday",
    (props: FormProps) => <BirthdayFormDialog {...props} birthday={birthday} onSubmit={onSubmit} />,
  ],
])("a closing %s form saves nothing", async (_label, Form) => {
  onSubmit.mockClear();
  const { save } = renderForm(Form);
  tap("Zatvori formu");
  await save();
  expect(onSubmit).not.toHaveBeenCalled();
});
