-- ---------------------------------------------------------------------------
-- A connected app's token gets nothing from the database on its own
-- ---------------------------------------------------------------------------
-- Plan 019 lets a member connect an AI app (Claude, ChatGPT, Claude Code) to
-- the family's data. The AI app signs in through the Supabase OAuth 2.1 server
-- and talks to one edge function, `mcp`, whose tools do the reading and the
-- writing. The access token the OAuth server hands out is a normal Supabase
-- JWT for that member: role `authenticated`, the member's `sub`, the same
-- signing key as an app session. So whatever RLS lets the member do, that
-- token could do too, straight against the REST API, past `mcp` and its tools:
-- read every table the member reads, and write and delete whatever the member
-- may. A token that leaks out of an AI vendor, or that a prompt injection talks
-- an AI app into misusing, would be as good as the member's own session.
--
-- What tells the two apart is the `client_id` claim. The OAuth server puts it
-- on every token it issues and nothing else does: app sessions, kid sessions
-- and the service role never carry it. Scopes and the audience cannot tell
-- them apart (the scopes are OIDC only, `aud` is always `authenticated`).
-- `public.is_oauth_client()` reads that claim.
--
-- This migration makes the database refuse such a token on its own:
--
--   1. Four RESTRICTIVE policies on every table in `public` with RLS. A
--      restrictive policy is ANDed with the permissive ones, so it can only
--      take access away, never grant it. An app or kid session passes all four
--      (`NOT is_oauth_client()` is true for it), so nothing changes for them.
--      A connected app's token reads only together with `mcp`'s secret header
--      (below), and inserts, updates and deletes nothing. A later migration
--      (plan 019, 7.1) opens INSERT and UPDATE with the header on the few
--      tables `mcp` writes, under the same policy names. DELETE stays closed
--      to every connected app, `mcp` included.
--   2. A fifth RESTRICTIVE policy, "Connected apps: no reads", on the tables
--      that hold kid credentials, devices and push endpoints, notification
--      machinery, Google tokens and settings, and a rate counter. It has no
--      header exception, so not even `mcp` reads them: a kid PIN hash, for
--      one, falls to an offline guess.
--   3. `google_connections_safe` is a definer view, so it skips every policy
--      above and would show a connected app its member's Google account. It
--      filters connected apps out itself now.
--   4. The SECURITY DEFINER functions that write. `bump_receipt_import_rate`
--      refuses a connected app, so a stolen token cannot burn the member's
--      receipt-import budget. `purge_expired_completed_tasks` was only revoked
--      FROM PUBLIC, which on Supabase leaves the default-privilege grants to
--      `anon` and `authenticated` in place; they go now (pg_cron runs it as
--      `postgres`). The other definer functions `authenticated` can run were
--      checked and left alone: the readers return only the caller's own ids or
--      a yes or no, `kid_complete_task` raises for a session that is not a
--      kid's, and `kid_set_theme` is a no-op for anyone but a kid.
--
-- WHY THE HEADER. `mcp` has to read as the member, through RLS, with the
-- member's own token: it holds no secret key, so the family scope stays where
-- it is today, in the policies. But `mcp` sends the very same kind of token an
-- attacker would hold. What only `mcp` has is a secret it sends in the
-- `x-mcp-secret` request header, and `private.is_mcp_request()` compares that
-- header with the Vault secret `mcp_request_secret`. The function is SECURITY
-- DEFINER (it reads Vault), so it lives in schema `private`, which the REST
-- API does not expose: nobody can call it, or any future helper there, as an
-- RPC. It fails closed: with no header, an empty one, or no Vault secret (none
-- exists until release 2 of plan 019 creates it), it returns false.
--
-- COST. In the policies both checks are written as `(SELECT ...)`, so each
-- becomes an InitPlan that runs at most once per statement, and only when the
-- expression needs it. `NOT is_oauth_client()` comes first: for an app or kid
-- session it is already true, so the Vault read never runs.
-- supabase/tests/connected_apps_verification.sql proves that with
-- EXPLAIN (ANALYZE).
--
-- What else changes: a connected app's token can no longer join the realtime
-- `family:<id>` channel. Its policy on `realtime.messages` reads `profiles`
-- with the caller's rights, and Realtime does not see custom headers. No AI
-- app uses the channel. Definer functions and triggers are untouched: they run
-- as `postgres`, which owns every table here and bypasses RLS. The check of
-- "Users can update own profile" reads the caller's own row through definer
-- helpers now (section 5), with the same result for everyone.
--
-- THE RULE FOR TOMORROW (also in AGENTS.md):
--   - every new table in `public` gets RLS and the four "Connected apps"
--     policies (supabase/tests/connected_apps_catalog.sql and
--     supabase/tests/connected_apps_verification.sql fail without them);
--   - a policy that needs a value from its own table gets it from a SECURITY
--     DEFINER helper: a sub-select on its own table fails (section 5);
--   - a new table that holds a secret also gets "Connected apps: no reads";
--   - a new SECURITY DEFINER function that writes refuses
--     `public.is_oauth_client()`, unless the maintainer allowlists it;
--   - a new view is `security_invoker`, or filters out
--     `public.is_oauth_client()` itself.

-- ---------------------------------------------------------------------------
-- 1. Is this a connected app's token?
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.is_oauth_client()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT coalesce(auth.jwt() ->> 'client_id', '') <> ''
$$;

COMMENT ON FUNCTION public.is_oauth_client() IS
  'True when the request carries a connected app''s access token: an OAuth token, told apart by its client_id claim. App and kid sessions and the service role return false.';

-- ---------------------------------------------------------------------------
-- 2. Schema `private`: helpers the REST API must never expose
-- ---------------------------------------------------------------------------
-- `authenticated` needs USAGE because policies call `private.is_mcp_request()`
-- with the caller's rights. SECURITY DEFINER functions never go into an
-- exposed schema (`public`, `graphql_public`).
CREATE SCHEMA private;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO authenticated;

COMMENT ON SCHEMA private IS
  'Helpers that policies call and the REST API must not expose, such as SECURITY DEFINER functions.';

-- ---------------------------------------------------------------------------
-- 3. Did this request come from `mcp`?
-- ---------------------------------------------------------------------------
-- True only when the request carries `x-mcp-secret` and it equals the Vault
-- secret `mcp_request_secret`, both non-empty. PostgREST hands the request
-- headers over with lowercase names. Returns nothing but true or false.
CREATE FUNCTION private.is_mcp_request()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  sent text := nullif(current_setting('request.headers', true), '')::json ->> 'x-mcp-secret';
  expected text;
BEGIN
  IF coalesce(sent, '') = '' THEN
    RETURN false;
  END IF;
  SELECT decrypted_secret INTO expected
  FROM vault.decrypted_secrets
  WHERE name = 'mcp_request_secret';
  RETURN coalesce(expected, '') <> '' AND sent = expected;
END;
$$;

COMMENT ON FUNCTION private.is_mcp_request() IS
  'True when the request carries the x-mcp-secret header and it matches the Vault secret mcp_request_secret, so it came from the mcp edge function. False when either is missing.';

REVOKE EXECUTE ON FUNCTION private.is_mcp_request() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.is_mcp_request() TO authenticated;

-- ---------------------------------------------------------------------------
-- 4. The four "Connected apps" policies on every table with RLS
-- ---------------------------------------------------------------------------
-- Keep `NOT is_oauth_client()` first in the read policy: it is what keeps the
-- Vault read out of every app and kid query.
DO $$
DECLARE
  t text;
BEGIN
  FOR t IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND c.relrowsecurity
    ORDER BY c.relname
  LOOP
    EXECUTE format(
      'CREATE POLICY "Connected apps: reads" ON public.%I
         AS RESTRICTIVE FOR SELECT TO authenticated
         USING ((NOT (SELECT public.is_oauth_client())) OR (SELECT private.is_mcp_request()))',
      t
    );
    EXECUTE format(
      'CREATE POLICY "Connected apps: inserts" ON public.%I
         AS RESTRICTIVE FOR INSERT TO authenticated
         WITH CHECK (NOT (SELECT public.is_oauth_client()))',
      t
    );
    EXECUTE format(
      'CREATE POLICY "Connected apps: updates" ON public.%I
         AS RESTRICTIVE FOR UPDATE TO authenticated
         USING (NOT (SELECT public.is_oauth_client()))
         WITH CHECK (NOT (SELECT public.is_oauth_client()))',
      t
    );
    EXECUTE format(
      'CREATE POLICY "Connected apps: deletes" ON public.%I
         AS RESTRICTIVE FOR DELETE TO authenticated
         USING (NOT (SELECT public.is_oauth_client()))',
      t
    );

    EXECUTE format(
      'COMMENT ON POLICY "Connected apps: reads" ON public.%I IS %L',
      t,
      'A connected app (AI app) reads only through the mcp edge function, which sends the secret header. See 20261219220818_ai_token_guards.sql.'
    );
    EXECUTE format(
      'COMMENT ON POLICY "Connected apps: inserts" ON public.%I IS %L',
      t,
      'A connected app (AI app) inserts nothing. See 20261219220818_ai_token_guards.sql.'
    );
    EXECUTE format(
      'COMMENT ON POLICY "Connected apps: updates" ON public.%I IS %L',
      t,
      'A connected app (AI app) updates nothing. See 20261219220818_ai_token_guards.sql.'
    );
    EXECUTE format(
      'COMMENT ON POLICY "Connected apps: deletes" ON public.%I IS %L',
      t,
      'A connected app (AI app) deletes nothing, not even through mcp. See 20261219220818_ai_token_guards.sql.'
    );
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 5. The profile self-update check no longer reads `profiles` itself
-- ---------------------------------------------------------------------------
-- "Users can update own profile" (20260809110000_profiles_self_update_guard.sql)
-- read the caller's own `is_admin` and `family_id` with a sub-select on
-- `profiles`, inside a policy on `profiles`. Postgres allows that only while
-- the read policies of `profiles` hold no sub-select, and section 4 gives them
-- one: every update of a profile would fail with "infinite recursion detected
-- in policy". The check now gets both values from the definer helpers, which
-- read `profiles` past RLS. Same values, same snapshot (both are STABLE), so
-- nothing changes for anyone, with or without the guards.
ALTER POLICY "Users can update own profile" ON public.profiles
  WITH CHECK (
    auth.uid() = id
    AND is_admin = (SELECT public.is_family_admin(public.auth_user_family_id()))
    AND family_id = (SELECT public.auth_user_family_id())
  );

-- ---------------------------------------------------------------------------
-- 6. The deny list: tables a connected app never reads, not even through mcp
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'kid_access',
    'kid_devices',
    'kid_invites',
    'push_subscriptions',
    'notification_log',
    'notification_outbox',
    'notification_preferences',
    'google_connections',
    'google_calendars',
    'google_sync_preferences',
    'receipt_import_rate'
  ]
  LOOP
    EXECUTE format(
      'CREATE POLICY "Connected apps: no reads" ON public.%I
         AS RESTRICTIVE FOR SELECT TO authenticated
         USING (NOT (SELECT public.is_oauth_client()))',
      t
    );
    EXECUTE format(
      'COMMENT ON POLICY "Connected apps: no reads" ON public.%I IS %L',
      t,
      'Holds secrets, devices or notification machinery: no connected app (AI app) reads it, not even through mcp. See 20261219220818_ai_token_guards.sql.'
    );
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 7. google_connections_safe: a definer view filters connected apps out itself
-- ---------------------------------------------------------------------------
-- The same columns in the same order as 20260608000000_google_connections.sql,
-- so CREATE OR REPLACE keeps the view's owner and grants.
CREATE OR REPLACE VIEW public.google_connections_safe AS
SELECT
  id,
  user_id,
  family_id,
  google_account_email,
  scopes,
  needs_reauth,
  created_at,
  updated_at
FROM public.google_connections
WHERE user_id = auth.uid()
  AND NOT public.is_oauth_client();

COMMENT ON VIEW public.google_connections_safe IS
  'The member''s own Google connections without the tokens. A definer view (the base table is service-role only), so it filters out connected apps itself.';

-- ---------------------------------------------------------------------------
-- 8. SECURITY DEFINER functions that write
-- ---------------------------------------------------------------------------
-- The definition from 20260719000000_receipt_refresh.sql with one change: a
-- connected app is refused before the counter moves. CREATE OR REPLACE keeps
-- its grants (authenticated only).
CREATE OR REPLACE FUNCTION public.bump_receipt_import_rate()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_max CONSTANT INTEGER := 20;                     -- calls...
  v_window CONSTANT INTERVAL := INTERVAL '10 min';  -- ...per window
  v_calls INTEGER;
BEGIN
  IF public.is_oauth_client() THEN
    RAISE EXCEPTION 'Connected apps cannot import receipts.' USING ERRCODE = '42501';
  END IF;

  IF auth.uid() IS NULL THEN
    RETURN FALSE;
  END IF;

  INSERT INTO receipt_import_rate AS r (user_id, window_start, calls)
  VALUES (auth.uid(), now(), 1)
  ON CONFLICT (user_id) DO UPDATE SET
    calls = CASE WHEN now() - r.window_start > v_window THEN 1 ELSE r.calls + 1 END,
    window_start = CASE WHEN now() - r.window_start > v_window THEN now() ELSE r.window_start END
  RETURNING calls INTO v_calls;

  RETURN v_calls <= v_max;
END;
$$;

-- pg_cron runs it as `postgres`, so the job keeps working. Nobody else needs
-- it: the REVOKE FROM PUBLIC in 20260811000000_tasks.sql left the direct
-- default-privilege grants to anon and authenticated in place.
REVOKE EXECUTE ON FUNCTION public.purge_expired_completed_tasks() FROM anon, authenticated;
