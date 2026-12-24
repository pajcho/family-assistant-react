import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The sheet of a bill stays open after a tap that failed. By then the bill may
 * have its next instalment: the answer to a payment got lost, or another phone
 * paid. Tapping again must not touch an instalment that nobody opened.
 *
 * The real sheets and hooks run here, against one monthly bill held in memory.
 */

type Row = Record<string, unknown>;

const db = vi.hoisted(() => ({
  bill: {} as Row,
  /** Newest first. */
  history: [] as Row[],
  /** The next database call is done, but its answer never arrives. */
  losesAnswer: false,
}));
const errorToast = vi.hoisted(() => vi.fn<(message: string) => void>());

vi.mock("sonner", () => ({ toast: { error: errorToast } }));

vi.mock("@/lib/supabase", () => {
  const change = (columns: Row) => {
    db.bill = { ...db.bill, ...columns, updated_at: `${db.bill.updated_at}+` };
  };
  // What the two database functions do with the bill below.
  const functions: Record<string, (args: Row) => Row> = {
    pay_bill: (args) => {
      if (args.p_due_date !== db.bill.due_date) return { status: "changed" };
      const id = `paid-${args.p_due_date}`;
      db.history = [{ id, due_date: args.p_due_date, amount: 4000 }, ...db.history];
      change({ due_date: args.p_next_due_date });
      return { status: "paid" };
    },
    undo_bill_entry: (args) => {
      const [newest, ...older] = db.history;
      if (newest?.id !== args.p_history_id) return { status: "changed" };
      db.history = older;
      change({ due_date: newest.due_date });
      return { status: "undone", bill: db.bill };
    },
  };
  /** Takes any filter, and answers once it is awaited. */
  const query = (table: string) => {
    let isOne = false;
    const chain: unknown = new Proxy(
      {},
      {
        get: (_target, key) => {
          if (key === "then") {
            const rows = { payments: [db.bill], payment_history: db.history }[table] ?? [];
            const answer = { data: isOne ? rows[0] : rows, count: rows.length, error: null };
            return (resolve: (value: unknown) => void) => resolve(answer);
          }
          if (key === "single" || key === "maybeSingle") isOne = true;
          return (columns: Row) => {
            if (key === "update") change(columns);
            return chain;
          };
        },
      },
    );
    return chain;
  };
  return {
    supabase: {
      from: query,
      rpc: async (name: string, args: Row) => {
        const data = functions[name](args);
        if (!db.losesAnswer) return { data, error: null };
        db.losesAnswer = false;
        return { data: null, error: { message: "Failed to fetch" } };
      },
    },
  };
});
vi.mock("@/hooks/useProfile", () => ({
  useProfile: () => ({ familyId: "fam-1", profile: { id: "ana" } }),
}));
vi.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ user: { id: "ana" } }) }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => () => {} }));

import { LinkedMoneyViewer } from "@/components/payments/LinkedMoneyViewer";
import { SearchResultDetail } from "@/components/search/SearchResultDetail";
import type { Payment } from "@/types/database";

const BILL: Row = {
  id: "bill",
  family_id: "fam-1",
  name: "Struja",
  description: null,
  amount: 4000,
  currency: "RSD",
  original_amount: null,
  exchange_rate: null,
  due_date: "2026-01-31",
  due_anchor_day: 31,
  is_recurring: true,
  recurrence_period: "monthly",
  recurrence_interval: 1,
  remaining_occurrences: null,
  is_variable_amount: false,
  is_paid: false,
  is_paused: false,
  remind_days_before: null,
  activity_id: null,
  event_id: null,
  birthday_id: null,
  category_id: null,
  created_at: "2026-01-01T10:00:00Z",
  updated_at: "2026-01-01T10:00:00Z",
};
const MOVED_ON = "Ovo plaćanje je u međuvremenu plaćeno ili izmenjeno";

type SheetProps = { onClose: () => void };
const FROM_EVENT = ({ onClose }: SheetProps) => {
  // The event's sheet keeps the row that was tapped.
  const [target] = useState({ kind: "payment" as const, payment: db.bill as unknown as Payment });
  return <LinkedMoneyViewer target={target} onClose={onClose} />;
};
const FROM_SEARCH = ({ onClose }: SheetProps) => (
  <SearchResultDetail target={{ kind: "payment", id: "bill" }} onClose={onClose} />
);

const client = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000 } } });

/** Until everything that a tap started is done, the reload of the bill too. */
const settle = () =>
  waitFor(() => expect([client.isMutating(), client.isFetching()]).toEqual([0, 0]));
// jsdom has no animations, so a sheet that was closed stays there and covers the one
// under it. Hence `hidden`, and only the buttons of open sheets.
const tap = async (name: string | RegExp) => {
  const buttons = screen.getAllByRole("button", { name, hidden: true });
  fireEvent.click(buttons.filter((button) => !button.closest("[data-state=closed]")).at(-1)!);
  await settle();
};
const pay = () => tap(/^Označi kao plaćeno/);

/** Opens the bill's sheet, and gives a way to open it again once it has closed. */
async function openBill(Sheet: (props: SheetProps) => React.ReactNode) {
  function Screen() {
    const [open, setOpen] = useState(true);
    if (open) return <Sheet onClose={() => setOpen(false)} />;
    return (
      <button type="button" onClick={() => setOpen(true)}>
        Otvori
      </button>
    );
  }
  render(
    <QueryClientProvider client={client}>
      <Screen />
    </QueryClientProvider>,
  );
  await settle();
}

/** Another phone pays the bill, and the live channel says that it changed. */
async function payElsewhere() {
  const { due_date } = db.bill;
  db.history = [{ id: "elsewhere", due_date, amount: 4000 }, ...db.history];
  db.bill = { ...db.bill, due_date: "2026-02-28", updated_at: "2026-01-20T10:00:00Z" };
  await act(() => client.invalidateQueries());
  await settle();
}

const paidDates = () => db.history.map((entry) => entry.due_date);

beforeEach(() => {
  db.bill = BILL;
  db.history = [{ id: "december", due_date: "2025-12-31", amount: 4000 }];
  db.losesAnswer = false;
  client.clear();
  errorToast.mockReset();
});

describe.each([
  ["an event", FROM_EVENT],
  ["search", FROM_SEARCH],
])("a bill opened from %s", (_label, Sheet) => {
  it("is paid once when the answer gets lost and the user taps again", async () => {
    await openBill(Sheet);
    db.losesAnswer = true;
    await pay();
    expect(errorToast).toHaveBeenLastCalledWith("Failed to fetch", expect.anything());

    await pay();
    expect(errorToast).toHaveBeenLastCalledWith(MOVED_ON, expect.anything());
    expect(paidDates()).toEqual(["2026-01-31", "2025-12-31"]);
  });

  it("is not paid for the next date once another phone paid it", async () => {
    await openBill(Sheet);
    await payElsewhere();
    await pay();
    expect(errorToast).toHaveBeenLastCalledWith(MOVED_ON, expect.anything());
    expect(paidDates()).toEqual(["2026-01-31", "2025-12-31"]);
  });

  it("loses one payment when the answer to undoing gets lost and the user taps again", async () => {
    db.history = [{ id: "november", due_date: "2025-11-30", amount: 4000 }];
    db.history = [{ id: "december", due_date: "2025-12-31", amount: 4000 }, ...db.history];
    await openBill(Sheet);
    await tap(/^Istorija plaćanja/);
    await tap("Poništi");
    db.losesAnswer = true;
    await tap("Poništi");
    await tap("Poništi");
    expect(errorToast).toHaveBeenLastCalledWith(MOVED_ON);
    expect(paidDates()).toEqual(["2025-11-30"]);
  });

  it("is paid for the date it was given in the form", async () => {
    await openBill(Sheet);
    await tap(/^Izmeni plaćanje/);
    await tap(/^Datum dospeća/);
    await tap("15. januar 2026.");
    await tap("Sačuvaj izmene");
    expect(screen.getByText(/15\.01\.2026/)).toBeInTheDocument();

    await pay();
    expect(paidDates()).toEqual(["2026-01-15", "2025-12-31"]);
    expect(screen.getByRole("button", { name: "Otvori" })).toBeInTheDocument();
  });

  it("is not paid for the next date after another phone paid it under the open form", async () => {
    await openBill(Sheet);
    await tap(/^Izmeni plaćanje/);
    await payElsewhere();
    fireEvent.change(screen.getByRole("textbox", { name: "Naziv" }), {
      target: { value: "Struja i voda" },
    });
    await tap("Sačuvaj izmene");
    expect(db.bill).toMatchObject({ name: "Struja i voda", due_date: "2026-02-28" });

    await pay();
    expect(errorToast).toHaveBeenLastCalledWith(MOVED_ON, expect.anything());
    expect(paidDates()).toEqual(["2026-01-31", "2025-12-31"]);
  });
});

it("opens a bill from search as it is now, and not as it was the last time", async () => {
  await openBill(FROM_SEARCH);
  fireEvent.keyDown(document.body, { key: "Escape" });
  await payElsewhere();
  await tap("Otvori");
  expect(screen.getByText(/28\.02\.2026/)).toBeInTheDocument();
});

// The search opens with a shortcut too, also while a bill is open.
it("shows the bill that search opens over another one", async () => {
  const search = (id: string) => (
    <QueryClientProvider client={client}>
      <SearchResultDetail target={{ kind: "payment", id }} onClose={() => {}} />
    </QueryClientProvider>
  );
  const { rerender } = render(search("bill"));
  await settle();
  db.bill = { ...BILL, id: "water", name: "Voda" };
  rerender(search("water"));
  await settle();
  expect(screen.getByText("Voda")).toBeInTheDocument();
});
