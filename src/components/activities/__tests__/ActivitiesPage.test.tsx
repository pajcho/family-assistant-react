import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";

/**
 * The edit form on /activities keeps what the user typed until it is saved.
 *
 * The real page, form and hooks run here, against rows held in memory. The file is
 * not next to the page, because a file under `src/routes` would become a route.
 */

type Row = Record<string, unknown>;

const db = vi.hoisted(() => ({
  rows: {} as Record<string, Row[]>,
  sentNames: [] as unknown[],
  /** Requests that delete rows of this table fail. */
  broken: null as string | null,
}));

vi.mock("@/lib/supabase", () => ({
  supabase: {
    // A request is a chain of calls, and awaiting it calls `then`.
    from: (table: string) => {
      const answer = { data: db.rows[table] ?? [], error: null as { message: string } | null };
      const request: unknown = new Proxy(
        {},
        {
          get: (_target, method) => (argument: unknown) => {
            if (method === "then") (argument as (value: unknown) => void)(answer);
            if (method === "update") db.sentNames.push((argument as Row).name);
            if (method === "insert") db.rows[table] = argument as Row[];
            if (method === "delete" && table === db.broken) answer.error = { message: "Nema veze" };
            return request;
          },
        },
      );
      return request;
    },
  },
}));

vi.mock("@/hooks/useProfile", () => ({
  useProfile: () => ({ familyId: "fam-1", profile: { id: "ana" } }),
}));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: { id: "ana" } }) }));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: object) => ({
    options,
    useSearch: () => ({}),
    useNavigate: () => () => {},
  }),
  useNavigate: () => () => {},
}));

import { Route } from "@/routes/_app.activities";

const Page = Route.options.component!;

const rule = {
  activity_id: "football",
  day_of_week: 2,
  start_time: "18:00:00",
  end_time: "19:00:00",
  week_pattern: "every",
};

const nameField = () => screen.getByLabelText("Naziv aktivnosti *");

/** Opens the form of "Fudbal" and types another name into it. */
async function typeNewName() {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <Page />
    </QueryClientProvider>,
  );
  await screen.findByText("Ana · 1 termin");
  fireEvent.click(screen.getByRole("button", { name: "Izmeni Fudbal" }));
  fireEvent.change(nameField(), { target: { value: "Plivanje" } });
  return client;
}

beforeEach(() => {
  db.rows = {
    profiles_with_login: [{ id: "ana", first_name: "Ana" }],
    activities: [
      { id: "football", name: "Fudbal" },
      { id: "chess", name: "Šah" },
    ],
    activity_schedule: [rule],
    activity_participants: [{ activity_id: "football", person_id: "ana" }],
  };
  db.sentNames = [];
  db.broken = null;
});

it("keeps what was typed when a save stops halfway, and sends it on the next try", async () => {
  await typeNewName();
  fireEvent.click(screen.getByText("Dodaj termin"));
  db.broken = "activity_participants";
  fireEvent.click(screen.getByText("Sačuvaj izmene"));
  await screen.findByText("Nema veze");
  // The schedule is saved before the people, so it has loaded again.
  await screen.findByText("Ana · 2 termina");
  expect(nameField()).toHaveValue("Plivanje");

  db.broken = null;
  fireEvent.click(screen.getByText("Sačuvaj izmene"));
  await waitFor(() => expect(screen.queryByText("Sačuvaj izmene")).not.toBeInTheDocument());
  expect(db.sentNames).toEqual(["Plivanje", "Plivanje"]);
});

it("keeps what was typed when another phone changes the schedule of another activity", async () => {
  const client = await typeNewName();
  db.rows.activity_schedule = [rule, { ...rule, activity_id: "chess" }];
  void client.invalidateQueries();
  await screen.findByText("Bez učesnika · 1 termin");
  expect(nameField()).toHaveValue("Plivanje");
});
