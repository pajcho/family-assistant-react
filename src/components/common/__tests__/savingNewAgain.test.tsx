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
  /** What the reads of a table find. The forms only need an answer, so most find nothing. */
  reads: {} as Record<string, Row[] | Promise<Row[]>>,
  writes: 0,
  /** The write that goes wrong. */
  cut: null as { write: number; outcome: string } | null,
}));

vi.mock("@/lib/supabase", () => ({
  supabase: {
    from: (table: string) => {
      const rows = () => db.tables[table] ?? [];
      const read: unknown = new Proxy(
        {},
        {
          get: (_target, key) =>
            key === "then"
              ? async (resolve: (answer: unknown) => void) =>
                  resolve({ data: (await db.reads[table]) ?? [], error: null })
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
        upsert: (sent: Row | Row[]) =>
          write(() =>
            [sent]
              .flat()
              .reduce<Row[]>(
                (all, row) => [
                  ...all.filter((old) => old.id !== row.id),
                  { ...all.find((old) => old.id === row.id), ...row },
                ],
                rows(),
              ),
          ),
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
vi.mock("@/hooks/useFamilyMembers", async (importOriginal) => ({
  ...(await importOriginal<object>()),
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
import { BudgetPage } from "@/components/budget/BudgetPage";
import { CategoriesSheet } from "@/components/budget/CategoriesSheet";
import { ExpenseQuickAddFlow } from "@/components/budget/ExpenseQuickAddFlow";
import { IncomesSheet } from "@/components/budget/IncomesSheet";
import { ReceiptExpenseDialog } from "@/components/budget/ReceiptExpenseDialog";
import { EventQuickAddFlow } from "@/components/events/EventQuickAddFlow";
import { AddMemberDialog } from "@/components/family/AddMemberDialog";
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

const NewMember = (props: FormProps) => <AddMemberDialog {...props} onCreated={() => {}} />;

/**
 * `writes` is how many one save takes, `path` is what to tap to get to the form, and
 * `list` is what the app calls the list of a table when that is not the table's name.
 */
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
  {
    label: "expense category",
    Form: CategoriesSheet,
    table: "expense_categories",
    writes: 1,
    path: ["Dodaj kategoriju"],
  },
  {
    label: "family member",
    Form: NewMember,
    table: "profiles",
    list: "family-members",
    writes: 1,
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

// `hidden`, because an open sheet hides everything under it. The first one, because the
// closing form of a category turns back into the list it was opened from.
const tap = (name: string | RegExp) =>
  fireEvent.click(screen.getAllByRole("button", { name, hidden: true })[0]);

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
    // The last one, because a receipt has its own under the one of its tip. A closing
    // category has none.
    const name = /^(Dodaj|Dodaj zadatak|Sačuvaj)$/;
    const button = screen.queryAllByRole("button", { name, hidden: true }).at(-1);
    if (button) fireEvent.click(button);
    await waitFor(() => expect(client.isMutating()).toBe(0));
  };
  return { fill, save, reload };
}

beforeEach(() => {
  db.tables = {};
  db.reads = {};
  db.writes = 0;
  db.cut = null;
});

describe.each(FORMS)("a new $label", ({ Form, table, list = table, people, writes, path = [] }) => {
  // Not every form has people.
  const who = (...ids: string[]) => (people ? ids : undefined);
  const saved = () => ({
    texts: (db.tables[table] ?? []).map((row) => String(row.name ?? row.first_name ?? row.amount)),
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
    const reloaded = people && table !== "activities" ? [list, people] : [list];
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
    await screen.findAllByRole("button", { name: opener, hidden: true });
    await save();
    expect(db.writes).toBe(writes);

    tap(opener);
    fill("2", who("vid"));
    await save();
    expect(saved()).toEqual({ texts: ["1", "2"], people: who("ana", "vid") });
  });
});

it("keeps the place of a new category when the user saves again", async () => {
  const { fill, save } = renderForm(CategoriesSheet, ["Dodaj kategoriju"]);
  db.reads.expense_categories = [{ id: "older", sort_order: 4 }];
  db.cut = { write: 1, outcome: "loses its answer" };
  fill("1");
  await save();

  // Another member adds one before the second try.
  const later = { id: "later", sort_order: 6 };
  db.reads.expense_categories.push(...db.tables.expense_categories, later);
  db.cut = null;
  fill("2");
  await save();
  expect(db.tables.expense_categories).toMatchObject([{ name: "2", sort_order: 5 }]);
});

function renderBudget() {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <BudgetPage
        view="overview"
        month="2026-01"
        onMonthChange={() => {}}
        searchTerm=""
        onScanReceipt={() => {}}
        onAttachReceipt={() => {}}
        addSlot={null}
      />
    </QueryClientProvider>,
  );
  return client;
}

it("adds the suggested categories once when the answer gets lost and the user taps again", async () => {
  const client = renderBudget();
  const addSuggested = async () => {
    fireEvent.click(await screen.findByRole("button", { name: /^Ubaci predložene kategorije/ }));
    await waitFor(() => expect(client.isMutating()).toBe(0));
  };

  db.cut = { write: 1, outcome: "loses its answer" };
  await addSuggested();
  db.cut = null;
  await addSuggested();
  expect(db.tables.expense_categories?.map((row) => row.name)).toEqual([
    "Hrana",
    "Računi",
    "Prevoz",
    "Deca",
    "Ostalo",
  ]);
});

// Until then the list looks empty also in a family that has categories.
it.each([
  {
    place: "prompt",
    name: "Ubaci predloženi set",
    expenses: [{ id: "e", amount: 900, spent_on: "2026-01-31" }],
  },
  { place: "first steps", name: /^Ubaci predložene kategorije/, expenses: [] },
])("offers the suggested categories in the $place once the list is loaded", async (offer) => {
  let load = (_categories: Row[]) => {};
  db.reads.expenses = offer.expenses;
  db.reads.expense_categories = new Promise((resolve) => (load = resolve));
  renderBudget();
  await waitFor(() => expect(screen.queryByText("Učitavanje…")).toBeNull());
  const button = () => screen.queryByRole<HTMLButtonElement>("button", { name: offer.name });
  expect(button()?.disabled ?? true).toBe(true);

  load([]);
  await waitFor(() => expect(button()).toBeEnabled());
});
