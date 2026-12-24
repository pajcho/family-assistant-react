import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import type { ExpenseCategory } from "@/types/database";
import { supabase } from "@/lib/supabase";
import { useProfile } from "@/hooks/useProfile";

/**
 * Expense-category hooks (Faza 3/4) - the family's spend buckets, backed by
 * TanStack Query. Same shape as the other entity hooks.
 *
 * Surface:
 *   - `useExpenseCategories()`        - list query (sorted) + `byId`
 *   - `useCreateExpenseCategories()`  - add one or more (after the last sort_order)
 *   - `useUpdateExpenseCategory()`    - rename / color / icon / limit / sort
 *   - `useDeleteExpenseCategory()`    - delete (expenses.category_id SET NULL in DB)
 *
 * `familyId` always comes from `useProfile()` so the RLS guard matches.
 */

export type CreateExpenseCategoryInput = {
  /** From the form. Saving again after an error sends the same one, see `useCreateExpenseCategories`. */
  id: string;
  name: string;
  color: string;
  icon: string;
  monthly_limit?: number | null;
};

export type UpdateExpenseCategoryInput = Partial<
  Pick<ExpenseCategory, "name" | "color" | "icon" | "sort_order" | "monthly_limit">
>;

async function fetchExpenseCategories(familyId: string): Promise<ExpenseCategory[]> {
  const { data, error } = await supabase
    .from("expense_categories")
    .select("*")
    .eq("family_id", familyId)
    .order("sort_order", { ascending: true })
    .order("created_at", { ascending: true });
  if (error) throw new Error(error.message);
  return (data as ExpenseCategory[]) ?? [];
}

export interface UseExpenseCategoriesResult {
  categories: ExpenseCategory[];
  byId: Map<string, ExpenseCategory>;
  isLoading: boolean;
  /** An empty `categories` can also mean that it has not loaded yet, or that loading failed. */
  isSuccess: boolean;
}

export function useExpenseCategories(): UseExpenseCategoriesResult {
  const { familyId } = useProfile();
  const query = useQuery({
    queryKey: ["expense_categories", familyId],
    queryFn: () => fetchExpenseCategories(familyId as string),
    enabled: !!familyId,
  });

  const categories = useMemo(() => query.data ?? [], [query.data]);
  const byId = useMemo(() => {
    const m = new Map<string, ExpenseCategory>();
    for (const c of categories) m.set(c.id, c);
    return m;
  }, [categories]);

  return { categories, byId, isLoading: query.isLoading, isSuccess: query.isSuccess };
}

/**
 * Adds categories, all of them or none. When the answer gets lost, saving again sends the
 * same ids, so the rows that got in are written over instead of doubled.
 */
export function useCreateExpenseCategories() {
  const { familyId } = useProfile();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (categories: CreateExpenseCategoryInput[]): Promise<void> => {
      if (!familyId) throw new Error("Nema porodice");
      const { data: existing, error: readError } = await supabase
        .from("expense_categories")
        .select("id, sort_order")
        .eq("family_id", familyId);
      if (readError) throw new Error(readError.message);
      // New ones go last, and one that an earlier try added stays where it is.
      const places = new Map<string, number>(existing.map((row) => [row.id, row.sort_order]));
      const nextPlace = Math.max(-1, ...places.values()) + 1;

      const { error } = await supabase.from("expense_categories").upsert(
        categories.map((category, i) => ({
          family_id: familyId,
          ...category,
          sort_order: places.get(category.id) ?? nextPlace + i,
        })),
      );
      if (error) throw new Error(error.message);
    },
    // Also after an error, because the categories may have been added.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["expense_categories", familyId] });
    },
    onError: (error: Error) => {
      toast.error(error.message || "Greška pri dodavanju kategorije");
    },
  });
}

export function useUpdateExpenseCategory() {
  const { familyId } = useProfile();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (args: {
      id: string;
      payload: UpdateExpenseCategoryInput;
    }): Promise<ExpenseCategory> => {
      const { data, error } = await supabase
        .from("expense_categories")
        .update(args.payload)
        .eq("id", args.id)
        .select()
        .single();
      if (error) throw new Error(error.message);
      return data as ExpenseCategory;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["expense_categories", familyId] });
    },
    onError: (error: Error) => {
      toast.error(error.message || "Greška pri izmeni kategorije");
    },
  });
}

export function useDeleteExpenseCategory() {
  const { familyId } = useProfile();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id: string): Promise<void> => {
      const { error } = await supabase.from("expense_categories").delete().eq("id", id);
      if (error) throw new Error(error.message);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["expense_categories", familyId] });
      // Detached expenses (category_id → NULL) need to re-render uncategorized.
      void queryClient.invalidateQueries({ queryKey: ["expenses", familyId] });
    },
    onError: (error: Error) => {
      toast.error(error.message || "Greška pri brisanju kategorije");
    },
  });
}
