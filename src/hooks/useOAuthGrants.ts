import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { OAuthGrant } from "@supabase/supabase-js";
import { toast } from "sonner";

import { useAuth } from "@/hooks/useAuth";
import { supabase } from "@/lib/supabase";

/**
 * The signed-in member's own AI app connections (Settings > Povezane
 * aplikacije, plan 019 6.4): one row per OAuth client the member allowed,
 * newest first, and removing one.
 *
 * Only the member's own: Supabase has no API for another user's grants, so an
 * admin cannot see or remove other members' connections. Removing a grant
 * ends that app's sessions at once; the app has to connect again from its
 * own side to work again.
 */

const KEY = "oauth_grants";

/** Newest first. A malformed date sorts last rather than breaking the list. */
export function sortGrantsNewestFirst(grants: OAuthGrant[]): OAuthGrant[] {
  const time = (grant: OAuthGrant) => Date.parse(grant.granted_at) || 0;
  return [...grants].sort((a, b) => time(b) - time(a));
}

/**
 * The list. A 404 `feature_disabled` means the OAuth server is off (before
 * go-live, or after a kill switch): nothing is connected then, not an error.
 */
export async function fetchOAuthGrants(): Promise<OAuthGrant[]> {
  const { data, error } = await supabase.auth.oauth.listGrants();
  if (error) {
    if (error.status === 404 || error.code === "feature_disabled") return [];
    throw new Error(error.message);
  }
  return sortGrantsNewestFirst(data ?? []);
}

async function revoke(clientId: string): Promise<void> {
  const { error } = await supabase.auth.oauth.revokeGrant({ clientId });
  if (error) throw new Error(error.message);
}

export function useOAuthGrants() {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: [KEY, userId],
    queryFn: fetchOAuthGrants,
    enabled: !!userId,
    staleTime: 30_000,
  });

  const settle = () => void queryClient.invalidateQueries({ queryKey: [KEY, userId] });

  const removeOne = useMutation({
    mutationFn: revoke,
    onSuccess: () => toast.success("Pristup uklonjen"),
    onError: () => toast.error("Uklanjanje pristupa nije uspelo"),
    onSettled: settle,
  });

  const removeAll = useMutation({
    mutationFn: async (clientIds: string[]) => {
      // One at a time: a failure stops here, and the refetch shows what is left.
      for (const clientId of clientIds) await revoke(clientId);
    },
    onSuccess: () => toast.success("Svi pristupi uklonjeni"),
    onError: () => toast.error("Uklanjanje pristupa nije uspelo"),
    onSettled: settle,
  });

  return {
    grants: query.data ?? [],
    isLoading: query.isLoading,
    isError: query.isError,
    removeOne: removeOne.mutateAsync,
    removeAll: removeAll.mutateAsync,
    isRemoving: removeOne.isPending || removeAll.isPending,
  };
}
