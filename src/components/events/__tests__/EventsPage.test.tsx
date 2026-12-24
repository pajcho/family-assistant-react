import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

/**
 * The edit form on /events keeps what the user typed until it is saved.
 *
 * The real page, form and hooks run here, against rows held in memory. The file is
 * not next to the page, because a file under `src/routes` would become a route.
 */

type Row = Record<string, unknown>;

const db = vi.hoisted(() => ({
  rows: {
    profiles_with_login: [{ id: "ana", first_name: "Ana" }],
    events: [{ id: "checkup", name: "Pregled", date: "2999-01-01" }],
    event_participants: [{ event_id: "checkup", person_id: "ana" }],
  } as Record<string, Row[]>,
  /** Requests that add rows fail. */
  isBroken: false,
}));

vi.mock("@/lib/supabase", () => ({
  supabase: {
    // A request is a chain of calls, and awaiting it calls `then`.
    from: (table: string) => {
      const rows = db.rows[table] ?? [];
      let error: { message: string } | null = null;
      const request: unknown = new Proxy(
        {},
        {
          get: (_target, method) => (argument: unknown) => {
            if (method === "then") {
              (argument as (value: unknown) => void)({ data: db.rows[table] ?? [], error });
            }
            if (method === "update") {
              db.rows[table] = rows.map((row) => ({ ...row, ...(argument as Row) }));
            }
            if (method === "delete") db.rows[table] = [];
            if (method === "insert" && db.isBroken) error = { message: "Nema veze" };
            else if (method === "insert") db.rows[table] = argument as Row[];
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
  createFileRoute: () => (options: object) => ({ options }),
  useNavigate: () => () => {},
}));

import { Route } from "@/routes/_app.events";

const Page = Route.options.component!;

const nameField = () => screen.getByLabelText("Naziv");

it("keeps what was typed when adding the people fails, and sends it on the next try", async () => {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <Page />
    </QueryClientProvider>,
  );
  await screen.findByTitle("Ana");
  fireEvent.click(screen.getByText("Pregled"));
  fireEvent.click(screen.getByText("Izmeni događaj"));
  fireEvent.change(nameField(), { target: { value: "Zubar" } });

  db.isBroken = true;
  fireEvent.click(screen.getByText("Sačuvaj izmene"));
  await screen.findByText("Nema veze");
  // The live channel reloads the lists after every change. The name is already
  // saved, and the event has nobody on it.
  void client.invalidateQueries();
  await screen.findByText("Zubar");
  await waitFor(() => expect(screen.queryByTitle("Ana")).not.toBeInTheDocument());
  expect(nameField()).toHaveValue("Zubar");

  db.isBroken = false;
  fireEvent.click(screen.getByText("Sačuvaj izmene"));
  await waitFor(() => expect(screen.queryByText("Sačuvaj izmene")).not.toBeInTheDocument());
  expect(db.rows.events).toMatchObject([{ name: "Zubar" }]);
  expect(db.rows.event_participants).toMatchObject([{ person_id: "ana" }]);
});
