import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import type { PaymentParticipant } from "@/types/database";
import { supabase } from "@/lib/supabase";
import { useProfile } from "@/hooks/useProfile";

/**
 * Junction-table rows linking payments to the family members they're for.
 * Mirrors `useEventParticipants`: a payment may have ZERO participants, and
 * the write isn't its own mutation hook - `useCreatePayment` /
 * `useUpdatePayment` call `changePaymentParticipants` so one submit persists
 * the payment and its assignees together.
 */
async function fetchPaymentParticipants(familyId: string): Promise<PaymentParticipant[]> {
  const { data, error } = await supabase
    .from("payment_participants")
    .select("*")
    .eq("family_id", familyId);
  if (error) throw new Error(error.message);
  return (data as PaymentParticipant[]) ?? [];
}

export interface UsePaymentParticipantsResult {
  participants: PaymentParticipant[];
  /** payment_id → person_ids, in insertion order. Stable across renders. */
  byPayment: Map<string, string[]>;
  isLoading: boolean;
}

export function usePaymentParticipants(): UsePaymentParticipantsResult {
  const { familyId } = useProfile();
  const query = useQuery({
    queryKey: ["payment_participants", familyId],
    queryFn: () => fetchPaymentParticipants(familyId as string),
    enabled: !!familyId,
  });

  const participants = useMemo(() => query.data ?? [], [query.data]);

  const byPayment = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const row of participants) {
      const list = map.get(row.payment_id);
      if (list) list.push(row.person_id);
      else map.set(row.payment_id, [row.person_id]);
    }
    return map;
  }, [participants]);

  return { participants, byPayment, isLoading: query.isLoading };
}

/** Whom the user added to a payment, and whom they took off it. */
export type AssigneeChanges = { added: string[]; removed: string[] };

/**
 * Save the changed assignees of one payment. Not a hook - called from the
 * payment mutations.
 *
 * Nobody else is touched: the payment may have assignees this phone has not
 * loaded. The new ones go in before the others are removed: when it stops in
 * between, the payment has someone extra, instead of nobody.
 */
export async function changePaymentParticipants(
  familyId: string,
  paymentId: string,
  { added, removed }: AssigneeChanges,
): Promise<void> {
  if (added.length > 0) {
    const rows = added.map((personId) => ({
      payment_id: paymentId,
      family_id: familyId,
      person_id: personId,
    }));
    // They are already in when an earlier try stopped after this.
    const { error } = await supabase
      .from("payment_participants")
      .upsert(rows, { onConflict: "payment_id,person_id", ignoreDuplicates: true });
    if (error) throw new Error(error.message);
  }

  if (removed.length > 0) {
    const { error } = await supabase
      .from("payment_participants")
      .delete()
      .eq("payment_id", paymentId)
      .in("person_id", removed);
    if (error) throw new Error(error.message);
  }
}
