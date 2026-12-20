import { createFileRoute } from "@tanstack/react-router";

import { ConsentScreen } from "@/components/oauth/ConsentScreen";

/**
 * The OAuth consent page AI apps send a member to (plan 019, 6.3). A
 * standalone brand screen like `/login`, outside the `_app` frame. Supabase
 * Auth links here with `?authorization_id=<id>`.
 */
export const Route = createFileRoute("/oauth/consent")({
  // Normalized, never just dropped: the router merges this over the raw
  // search, so a non-string value would otherwise leak through.
  validateSearch: (search: Record<string, unknown>): { authorization_id?: string } => ({
    authorization_id:
      typeof search.authorization_id === "string" ? search.authorization_id : undefined,
  }),
  component: ConsentRoute,
});

function ConsentRoute() {
  const { authorization_id } = Route.useSearch();
  return <ConsentScreen authorizationId={authorization_id} />;
}
