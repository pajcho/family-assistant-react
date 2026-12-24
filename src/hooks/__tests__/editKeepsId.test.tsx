import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";

/**
 * The form of an event, activity, expense, birthday or list sends an id with what was
 * typed. An edit must not write it: a wrong one would give the row another id.
 */

const edit = vi.hoisted(() => vi.fn<(table: string, id: string, columns: object) => void>());

vi.mock("@/lib/supabase", () => ({
  supabase: {
    from: (table: string) => ({
      update: (columns: object) => ({
        eq: (_column: string, id: string) => {
          edit(table, id, columns);
          return { select: () => ({ single: async () => ({ data: {}, error: null }) }) };
        },
      }),
    }),
  },
}));
vi.mock("@/hooks/useProfile", () => ({ useProfile: () => ({ familyId: "fam-1" }) }));

import { useUpdateActivity } from "@/hooks/useActivities";
import { useUpdateBirthday } from "@/hooks/useBirthdays";
import { useUpdateEvent } from "@/hooks/useEvents";
import { useUpdateExpense } from "@/hooks/useExpenses";
import { useUpdateList } from "@/hooks/useTasks";

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);

it.each([
  { table: "events", useUpdate: useUpdateEvent, columns: { name: "Proslava" } },
  { table: "activities", useUpdate: useUpdateActivity, columns: { name: "Plivanje" } },
  { table: "expenses", useUpdate: useUpdateExpense, columns: { amount: 900 } },
  { table: "birthdays", useUpdate: useUpdateBirthday, columns: { name: "Baka" } },
  { table: "lists", useUpdate: useUpdateList, columns: { name: "Kupovina" } },
])("an edit in $table leaves the id alone", async ({ table, useUpdate, columns }) => {
  const { result } = renderHook(() => useUpdate(), { wrapper });
  await result.current.mutateAsync({ id: "row", payload: { id: "another", ...columns } });
  expect(edit).toHaveBeenLastCalledWith(table, "row", columns);
});
