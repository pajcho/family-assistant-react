import type { ActivityOverrideAction, PaymentOverrideAction } from "@/types/database";

/**
 * Said after a member's name for a change a connected app (an AI app, plan 019)
 * made on their behalf: in the change history and on a changed termin or bill.
 * Never the app's name, because those are self-declared when an app registers.
 */
export const VIA_CONNECTED_APP = "preko povezane aplikacije";

/**
 * The caption under a moved or cancelled termin or bill, in its own dialog
 * (plan 019, 7.2), for a change made in the app and through a connected app
 * alike.
 *
 * A neuter participle and a byline, the `DetailAuditLine` rule: the app does
 * not know a member's gender, so "Otkazala Marija" is never an option.
 * `author` is the member's display name, NULL when it is unknown (a change made
 * before these rows had an author). `when` is already formatted, e.g. by
 * `formatRelative`.
 *
 *   "Otkazano: Nikola · preko povezane aplikacije · pre 2 sata"
 *   "Pomereno: Marija · pre 1 dan"
 *   "Otkazano · pre 3 dana"
 */
export function occurrenceChangeCaption({
  action,
  author,
  viaConnectedApp,
  when,
}: {
  action: ActivityOverrideAction | PaymentOverrideAction;
  author: string | null;
  viaConnectedApp: boolean;
  when: string;
}): string {
  const verb = action === "cancel" ? "Otkazano" : "Pomereno";
  return [author ? `${verb}: ${author}` : verb, viaConnectedApp ? VIA_CONNECTED_APP : null, when]
    .filter((part): part is string => part !== null)
    .join(" · ");
}
