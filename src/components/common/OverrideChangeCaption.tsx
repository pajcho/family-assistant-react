import { useFamilyMembers } from "@/hooks/useFamilyMembers";
import { cn } from "@/lib/cn";
import type { ActivityOverride, PaymentOverride } from "@/types/database";
import { occurrenceChangeCaption } from "@/utils/connectedAppMark";
import { formatDateTime, formatRelative } from "@/utils/date";
import { getDisplayName } from "@/utils/identity";

/**
 * Who moved or cancelled this termin or bill, and when: "Otkazano: Nikola ·
 * preko povezane aplikacije · pre 2 sata" (plan 019, 7.2). The change history
 * leaves these rows out, so this is the only place that says it.
 */
export function OccurrenceChangeCaption({
  row,
  className,
}: {
  row: Pick<
    ActivityOverride | PaymentOverride,
    "action" | "updated_by_id" | "via_client_id" | "updated_at"
  >;
  className?: string;
}) {
  const { byId } = useFamilyMembers();
  const editor = row.updated_by_id ? byId.get(row.updated_by_id) : undefined;
  const author = editor
    ? getDisplayName({ firstName: editor.first_name, lastName: editor.last_name, email: null }) ||
      null
    : null;

  return (
    <p className={cn("px-0.5 text-xs text-muted-foreground", className)}>
      <span title={formatDateTime(row.updated_at)}>
        {occurrenceChangeCaption({
          action: row.action,
          author,
          viaConnectedApp: !!row.via_client_id,
          when: formatRelative(row.updated_at),
        })}
      </span>
    </p>
  );
}
