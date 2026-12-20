-- The family switch for connected apps (plan 019, 6.2).
--
-- While it is off, the `mcp` edge function answers every tool call with a
-- refusal that tells the member a family admin turns connected apps on in
-- Settings > Povezane aplikacije; discovery and tools/list still work, so a
-- connection survives the switch being off. It starts off for every family,
-- and no migration turns it on.
--
-- Nothing else is needed:
--   - UPDATE on `families` is admin-only already ("Admins can update own
--     family").
--   - 20261219220818_ai_token_guards.sql keeps a connected app's token from
--     writing `families` at all.
--   - `families` is on the realtime broadcast, so Settings shows a change live.

ALTER TABLE public.families
  ADD COLUMN connected_apps_enabled BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN public.families.connected_apps_enabled IS
  'Whether members may use connected AI apps (MCP). Off by default; a family admin turns it on in Settings. While off, the mcp function refuses every tool call.';
