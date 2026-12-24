import { useState } from "react";
import type { ComponentType } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * When a new entry fails to save, or the answer gets lost, the form stays open and the
 * user saves again. That has to finish the same row. An event, activity, task or school
 * break takes several requests, the row and then its people, and any of them can fail.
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
// The expense form loads the scanner in advance, and no test here opens it.
vi.mock("@/components/budget/receipt/ReceiptScanDialog", () => ({ default: () => null }));

import { ActivityAddDialog } from "@/components/activities/ActivityAddDialog";
import { BirthdayQuickAddFlow } from "@/components/birthdays/BirthdayQuickAddFlow";
import { ExpenseQuickAddFlow } from "@/components/budget/ExpenseQuickAddFlow";
import { IncomesSheet } from "@/components/budget/IncomesSheet";
import { ReceiptExpenseDialog } from "@/components/budget/ReceiptExpenseDialog";
import { EventQuickAddFlow } from "@/components/events/EventQuickAddFlow";
import { SchoolOptionsSheet } from "@/components/school/SchoolOptionsSheet";
import { ListQuickAddFlow } from "@/components/tasks/ListQuickAddFlow";
import { TaskQuickAddFlow } from "@/components/tasks/TaskQuickAddFlow";
import type { BellSchedule, Expense, Profile, SchoolShiftAnchor } from "@/types/database";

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

const Incomes = (props: FormProps) => <IncomesSheet {...props} month="2026-01" />;

const receipt = { id: "r", amount: 900, spent_on: "2026-01-31", source: "receipt" } as Expense;
const Receipt = (props: FormProps) => <ReceiptExpenseDialog {...props} expense={receipt} />;

/** `writes` is how many one save takes, `path` is what to tap to get to the form. */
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
  { label: "expense", Form: ExpenseQuickAddFlow, table: "expenses", writes: 1 },
  {
    label: "tip next to a receipt",
    Form: Receipt,
    table: "expenses",
    writes: 1,
    path: [/^Bakšiš/],
  },
  { label: "birthday", Form: BirthdayQuickAddFlow, table: "birthdays", writes: 1 },
  { label: "list", Form: ListQuickAddFlow, table: "lists", writes: 1 },
  {
    label: "regular income",
    Form: Incomes,
    table: "incomes",
    writes: 1,
    path: [/^Redovni prihodi/, "Novi redovni prihod"],
  },
  {
    label: "one-time income",
    Form: Incomes,
    table: "income_entries",
    writes: 1,
    path: ["Dodaj jednokratni prihod"],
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
function renderForm(Form: ComponentType<FormProps>, path: (string | RegExp)[]) {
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

  path.forEach(tap);

  // `text` goes into the name and the amount, so it has to be a number.
  const fill = (text: string, people?: string[]) => {
    const fields = { name: /^(Naziv|Ime|Iznos)/, hidden: true };
    for (const field of screen.getAllByRole("textbox", fields)) {
      fireEvent.change(field, { target: { value: text } });
    }
    // Only an empty birth date says just this.
    if (screen.queryByText("Datum rođenja")) {
      tap(/^Datum rođenja/);
      const date = screen.getByRole("textbox", { name: "Upiši datum rođenja", hidden: true });
      fireEvent.change(date, { target: { value: "12.04.1955" } });
      fireEvent.keyDown(date, { key: "Enter" });
    }
    if (!people) return;
    // Only the event form keeps its people one level deeper.
    if (!screen.queryByRole("button", { name: "Vid", hidden: true })) tap(/^Više detalja/);
    for (const member of members) {
      const chip = screen.getByRole("button", { name: member.first_name, hidden: true });
      const picked = chip.getAttribute("aria-pressed") === "true";
      if (picked !== people.includes(member.id)) fireEvent.click(chip);
    }
  };
  const save = async () => {
    // The last one, because a receipt has its own under the one of its tip.
    const name = /^(Dodaj|Dodaj zadatak|Sačuvaj)$/;
    fireEvent.click(screen.getAllByRole("button", { name, hidden: true }).at(-1)!);
    await waitFor(() => expect(client.isMutating()).toBe(0));
  };
  return { fill, save, reload };
}

beforeEach(() => {
  db.tables = {};
  db.writes = 0;
  db.cut = null;
});

describe.each(FORMS)("a new $label", ({ Form, table, people, writes, path = [] }) => {
  // Not every form has people.
  const who = (...ids: string[]) => (people ? ids : undefined);
  const saved = () => ({
    texts: (db.tables[table] ?? []).map((row) => String(row.name ?? row.amount)),
    people: people && (db.tables[people] ?? []).map((row) => row.person_id),
  });

  it.each(
    Array.from({ length: writes }, (_, i) => [
      [i + 1, "fails"] as const,
      [i + 1, "loses its answer"] as const,
    ]).flat(),
  )("is there once when write %i %s and the user saves again", async (write, outcome) => {
    const { fill, save, reload } = renderForm(Form, path);
    db.cut = { write, outcome };
    fill("1", who("ana", "vid"));
    await save();
    // The people too. Only an activity reloads them later, once they are saved.
    const reloaded = people && table !== "activities" ? [table, people] : [table];
    for (const key of reloaded) expect(reload).toHaveBeenCalledWith({ queryKey: [key, "fam-1"] });

    db.cut = null;
    // Nobody any more, except on an activity: that one always has somebody.
    const last = table === "activities" ? who("vid") : who();
    fill("2", last);
    await save();
    expect(saved()).toEqual({ texts: ["2"], people: last });
  });

  it("is not saved again from its closing form, and the next one is another row", async () => {
    const { fill, save } = renderForm(Form, path);
    const opener = path.at(-1) ?? "Otvori formu";
    fill("1", who("ana"));
    await save();
    await screen.findByRole("button", { name: opener, hidden: true });
    await save();
    expect(db.writes).toBe(writes);

    tap(opener);
    fill("2", who("vid"));
    await save();
    expect(saved()).toEqual({ texts: ["1", "2"], people: who("ana", "vid") });
  });
});
