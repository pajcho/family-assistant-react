import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/**
 * The late bills stand on top of the page, above the card of the month. In the
 * current month that includes bills from earlier ones, which the card and the
 * list under it know nothing about.
 *
 * The real hooks run here, against rows held in memory.
 */

type Row = Record<string, unknown>;

const db = vi.hoisted(() => ({
  payments: [] as Row[],
  payment_participants: [] as Row[],
  profiles_with_login: [] as Row[],
}));

// jsdom has no ResizeObserver; the chip row watches its own overflow with one.
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    disconnect() {}
  },
);

vi.mock("@/lib/supabase", () => {
  /** Takes any filter, and answers once it is awaited. */
  const query = (table: string) => {
    const chain: unknown = new Proxy(
      {},
      {
        get: (_target, key) => {
          if (key !== "then") return () => chain;
          const answer = { data: (db as Record<string, Row[]>)[table] ?? [], error: null };
          return (resolve: (value: unknown) => void) => resolve(answer);
        },
      },
    );
    return chain;
  };
  return { supabase: { from: query } };
});
vi.mock("@/hooks/useProfile", () => ({
  useProfile: () => ({ familyId: "fam-1", profile: { id: "ana" } }),
}));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: { id: "ana" } }) }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => () => {} }));

import { PaymentsPage } from "@/components/payments/PaymentsPage";

/** An unpaid one-time bill. */
const bill = (name: string, due_date: string, over: Row = {}) => ({
  id: name,
  family_id: "fam-1",
  name,
  description: null,
  amount: 4000,
  currency: "RSD",
  original_amount: null,
  due_date,
  is_recurring: false,
  recurrence_period: "one-time",
  recurrence_interval: 1,
  remaining_occurrences: null,
  is_paid: false,
  is_paused: false,
  category_id: null,
  ...over,
});

const renderJanuary = (searchTerm = "") =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <PaymentsPage month="2027-01" searchTerm={searchTerm} addSlot={null} />
    </QueryClientProvider>,
  );

const LATE = { name: /^Prekoračeno/ };

/** Opens January, and gives the block of late bills. */
async function openJanuary() {
  renderJanuary();
  return (await screen.findByRole("heading", LATE)).closest("section")!;
}

beforeEach(() => {
  Object.assign(db, { payments: [], payment_participants: [], profiles_with_login: [] });
  vi.useFakeTimers({ now: new Date("2027-01-10T12:00:00"), toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

it("has a bill from December above a January that is all paid", async () => {
  db.payments = [
    bill("Struja", "2026-12-20"),
    bill("Internet", "2027-01-05", { is_paid: true, paid_date: "2027-01-05T09:00:00Z" }),
  ];
  const late = await openJanuary();

  expect(within(late).getByRole("button")).toHaveTextContent(/^Struja.*20\.12\.2026/);
  const card = await screen.findByText("Plaćeno ovog meseca");
  expect(late.compareDocumentPosition(card)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(screen.getByText("1 od 1")).toBeVisible();
  expect(screen.getByText("Za ovaj mesec je sve plaćeno")).toBeVisible();
  expect(screen.queryByText(/^Nema /)).not.toBeInTheDocument();
});

it("has a late bill of this month once, and the rest in the list", async () => {
  db.payments = [bill("Struja", "2027-01-05"), bill("Internet", "2027-01-20")];
  const late = await openJanuary();

  const internet = await screen.findByRole("button", { name: /^Internet/ });
  expect(late).not.toContainElement(internet);
  expect(late).toContainElement(screen.getByRole("button", { name: /^Struja/ }));
});

it("follows the member filter", async () => {
  db.payments = [bill("Klavir", "2026-12-10"), bill("Struja", "2026-12-20")];
  db.payment_participants = [{ payment_id: "Klavir", person_id: "ana" }];
  db.profiles_with_login = [
    { id: "ana", first_name: "Ana" },
    { id: "vuk", first_name: "Vuk" },
  ];
  const late = await openJanuary();
  expect(within(late).getAllByRole("button")).toHaveLength(2);

  fireEvent.click(await screen.findByRole("button", { name: "Ana" }));
  expect(within(late).getByRole("button")).toHaveTextContent(/^Klavir/);
  fireEvent.click(screen.getByRole("button", { name: "Ana" }));
  fireEvent.click(screen.getByRole("button", { name: "Vuk" }));
  expect(screen.queryByRole("heading", LATE)).not.toBeInTheDocument();
});

it("is not there during a search, where a late bill is one of the hits", async () => {
  db.payments = [bill("Struja", "2026-12-20"), bill("Internet", "2026-12-21")];
  renderJanuary("stru");

  expect(await screen.findByRole("button", { name: /^Struja.*Prekoračeno$/ })).toBeVisible();
  expect(screen.queryByRole("heading", LATE)).not.toBeInTheDocument();
});
