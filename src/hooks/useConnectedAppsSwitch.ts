import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { useProfile } from "@/hooks/useProfile";
import { supabase } from "@/lib/supabase";

/**
 * The family's switch for connected AI apps (`families.connected_apps_enabled`,
 * plan 019 6.4). Read from the family row `useProfile` already caches, which
 * the realtime channel refreshes when another admin flips it. Updating is
 * admin-only at the DB level (the "Admins can update own family" policy),
 * mirrored in the UI by a read-only switch for other members.
 */
export function useConnectedAppsSwitch() {
  const { family, familyId, isAdmin } = useProfile();
  const queryClient = useQueryClient();

  const update = useMutation({
    mutationFn: async (enabled: boolean): Promise<void> => {
      if (!familyId) throw new Error("Nema porodice");
      const { error } = await supabase
        .from("families")
        .update({ connected_apps_enabled: enabled })
        .eq("id", familyId);
      if (error) throw new Error(error.message);
    },
    onSuccess: () => {
      // The family row lives inside the profile query.
      void queryClient.invalidateQueries({ queryKey: ["profile"] });
    },
    onError: () => {
      toast.error("Čuvanje nije uspelo");
    },
  });

  return { enabled: family?.connected_apps_enabled ?? false, isAdmin, update };
}
