import { useState } from "react";
import type { OAuthGrant } from "@supabase/supabase-js";
import { SparklesIcon } from "@heroicons/react/24/outline";

import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { SwitchRow } from "@/components/common/SwitchRow";
import { SettingsFootnote } from "@/components/settings/SettingsChrome";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useConnectedAppsSwitch } from "@/hooks/useConnectedAppsSwitch";
import { useOAuthGrants } from "@/hooks/useOAuthGrants";
import { formatDate } from "@/utils/date";

/**
 * Settings > Povezane aplikacije (plan 019, 6.4): the family's switch for AI
 * apps, and the member's own connections with a way to remove them.
 *
 * An admin can neither see nor remove other members' connections: Supabase
 * has no API for another user's grants. An admin's tools are the switch and
 * "Ugasi nalog", which deletes a login and with it all its sessions.
 */
export function ConnectedAppsSection() {
  return (
    <div className="space-y-4">
      <SwitchCard />
      <GrantsCard />
    </div>
  );
}

function SwitchCard() {
  const { enabled, isAdmin, update } = useConnectedAppsSwitch();
  return (
    <Card className="shadow-card">
      <CardHeader>
        <CardTitle>AI aplikacije</CardTitle>
        <CardDescription>
          Članovi porodice mogu da povežu Claude ili ChatGPT sa Porodičnim asistentom: da ga pitaju
          za raspored, školu, zadatke, plaćanja i troškove, i da mu kažu šta da doda ili promeni. AI
          aplikacija nikad ništa ne briše.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <SwitchRow
          icon={SparklesIcon}
          title="Povezane aplikacije"
          description={
            isAdmin
              ? "Dok je isključeno, AI aplikacije članova javljaju da su isključene. Ništa se ne briše: čim uključiš, rade kao pre."
              : "Uključuje ih administrator porodice."
          }
          checked={enabled}
          disabled={!isAdmin || update.isPending}
          onChange={(next) => update.mutate(next)}
        />
      </CardContent>
    </Card>
  );
}

type Pending = { kind: "one"; grant: OAuthGrant } | { kind: "all" } | null;

function GrantsCard() {
  const { grants, isLoading, isError, removeOne, removeAll, isRemoving } = useOAuthGrants();
  const [pending, setPending] = useState<Pending>(null);

  async function confirm() {
    if (!pending) return;
    try {
      if (pending.kind === "one") await removeOne(pending.grant.client.id);
      else await removeAll(grants.map((grant) => grant.client.id));
    } catch {
      // The hook toasts the failure; the dialog closes either way.
    }
    setPending(null);
  }

  return (
    <>
      <Card className="shadow-card">
        <CardHeader>
          <CardTitle>Tvoje povezane aplikacije</CardTitle>
          <CardDescription>
            AI aplikacije kojima si dozvolio/la pristup, najnovije prve.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <p className="text-sm font-normal text-muted-foreground">Učitavanje…</p>
          ) : isError ? (
            <p className="text-sm font-normal text-muted-foreground">
              Spisak trenutno nije dostupan. Pokušaj ponovo malo kasnije.
            </p>
          ) : grants.length === 0 ? (
            <p className="text-sm font-normal text-muted-foreground">
              Nijedna AI aplikacija nije povezana. Povezivanje pokrećeš iz same aplikacije, na
              primer iz Claude-a ili ChatGPT-a.
            </p>
          ) : (
            <>
              <ul className="divide-y divide-border">
                {grants.map((grant) => (
                  <li
                    key={grant.client.id}
                    className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-semibold">{grant.client.name}</div>
                      <div className="text-xs font-normal text-muted-foreground">
                        Pristup dat {formatDate(grant.granted_at)}
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={isRemoving}
                      onClick={() => setPending({ kind: "one", grant })}
                    >
                      Ukloni pristup
                    </Button>
                  </li>
                ))}
              </ul>
              {grants.length >= 2 ? (
                <div className="flex justify-end pt-3">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={isRemoving}
                    onClick={() => setPending({ kind: "all" })}
                  >
                    Ukloni sve
                  </Button>
                </div>
              ) : null}
            </>
          )}
        </CardContent>
      </Card>
      <SettingsFootnote>
        Ukloni pristup odmah prekida vezu sa tom aplikacijom. Odjavi se prekida vezu svim AI
        aplikacijama odjednom, ali one ostaju na spisku. Da bi aplikacija opet radila, poveži je
        ponovo iz nje same. U ChatGPT-u: Plugins &gt; aplikacija &gt; Settings &gt; Disconnect, pa
        Connect.
      </SettingsFootnote>

      <ConfirmDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) setPending(null);
        }}
        title={pending?.kind === "all" ? "Ukloniti sve pristupe?" : "Ukloniti pristup?"}
        message={
          pending?.kind === "one"
            ? `${pending.grant.client.name} više neće imati pristup podacima porodice. Da bi opet radila, poveži je ponovo iz nje same.`
            : "Nijedna AI aplikacija više neće imati pristup podacima porodice. Da bi neka opet radila, poveži je ponovo iz nje same."
        }
        confirmLabel={pending?.kind === "all" ? "Ukloni sve" : "Ukloni pristup"}
        loading={isRemoving}
        onConfirm={() => void confirm()}
      />
    </>
  );
}
