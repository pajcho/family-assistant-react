-- Catalog check for the connected apps guards (plan 019, 11.1).
--
-- One read-only query with no psql commands, so it runs as is in the Supabase
-- SQL editor as well as through psql. It answers one row per problem and NO
-- ROWS when every guard is in place. It is the prod check after each migration
-- push (plan 019, 9.2 step 2 and 9.4 step 2): a row is a STOP.
--
--   docker exec -i <db container> psql -U postgres -d postgres -X -q \
--     -f - < supabase/tests/connected_apps_catalog.sql
--
-- What it checks, all from 20261219220818_ai_token_guards.sql:
--   - every table in `public` has RLS;
--   - every such table has the four RESTRICTIVE "Connected apps" policies for
--     `authenticated`, and each one is exactly its guard: closed to a connected
--     app, or with the `private.is_mcp_request()` header exception, which the
--     read policies have;
--   - every deny-list table also has "Connected apps: no reads";
--   - no policy reads its own table through a sub-select. Once the guards put
--     a sub-select into every table's policies, Postgres rejects that as
--     "infinite recursion detected in policy" (section 5 of the migration);
--   - `private.is_mcp_request()` exists and is SECURITY DEFINER;
--   - every view `authenticated` can read is `security_invoker`, or filters
--     out `public.is_oauth_client()` itself (google_connections_safe does);
--   - every SECURITY DEFINER function in `public` that `authenticated` can run
--     refuses `public.is_oauth_client()`, or is on the reviewed list below.
--     That covers `bump_receipt_import_rate` (refuses) and
--     `purge_expired_completed_tasks` (nobody but `postgres` may run it).
--
-- Release 2 adds its own branches. PR 2 (20261220122211_connected_apps_switch.sql):
--   - `families.connected_apps_enabled` exists, NOT NULL, default false;
--   - the header exception is on the insert and update policies of the write
--     set (plan 019, 7.1) and on no other write.
-- PR 3 (20261220134827_connected_app_writes.sql) fills `write_set`, and:
--   - `audit_log.via_client_id` and `activity_overrides.created_by_id`,
--     `updated_by_id` and `via_client_id` exist;
--   - `audit_columns('events')` records `reschedule_reason`;
--   - `log_audit_change()` writes `via_client_id`;
--   - `activity_overrides` has its two actor triggers and its mark trigger.
-- 20261223173542_connected_app_more_writes.sql adds to `write_set`, puts
-- `bump_ai_receipt_rate` on the reviewed list, and:
--   - `pay_bill` and `bump_ai_receipt_rate` exist, `authenticated` can run
--     them and `anon` cannot, and `pay_bill` has the caller's rights, so RLS
--     keeps it to the family.
-- 20261223203746_bills_in_one_call.sql:
--   - `payment_history.occurrence_date` exists;
--   - `skip_bill` and `undo_bill_entry` have the same rights as `pay_bill`, and
--     `undo_bill_entry` refuses connected apps.
-- 20261224184545_connected_app_bills_and_incomes.sql adds bills and incomes to
-- `write_set`, lets connected apps skip a bill, and:
--   - `payment_overrides` has the same three columns and three triggers as
--     `activity_overrides`.

WITH rls_tables AS (
  SELECT c.oid, c.relname
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relrowsecurity
),
-- The two guards a "Connected apps" policy can be, as Postgres prints them.
-- They are compared whole, so an expression that only mentions the helpers
-- does not pass. Spaces are left out, and `public.` too: it comes and goes with
-- the search_path of whoever runs this.
guards (closed, via_mcp) AS (
  VALUES ('(NOT(SELECTis_oauth_client()ASis_oauth_client))',
          '((NOT(SELECTis_oauth_client()ASis_oauth_client))OR(SELECTprivate.is_mcp_request()ASis_mcp_request))')
),
policies AS (
  SELECT p.polrelid, p.polname, p.polcmd::text AS cmd,
         regexp_replace(pg_get_expr(p.polqual, p.polrelid), '\s|public\.', '', 'g') AS qual,
         regexp_replace(pg_get_expr(p.polwithcheck, p.polrelid), '\s|public\.', '', 'g') AS "check"
  FROM pg_policy p
  WHERE NOT p.polpermissive
    AND p.polroles = ARRAY['authenticated'::regrole]::oid[]
),
deny_list (name) AS (
  SELECT unnest(ARRAY[
    'kid_access', 'kid_devices', 'kid_invites', 'push_subscriptions',
    'notification_log', 'notification_outbox', 'notification_preferences',
    'google_connections', 'google_calendars', 'google_sync_preferences',
    'receipt_import_rate'
  ])
),
-- The table and command pairs where `mcp`'s header lets a connected app
-- write ('a' insert, 'w' update; never 'd'), plan 019 7.1, 7.5 and 7.7. `lists`
-- has its update only because a change to a task bumps its list.
write_set (relname, cmd) AS (
  VALUES ('events', 'a'), ('event_participants', 'a'), ('tasks', 'a'),
         ('task_assignees', 'a'), ('expenses', 'a'), ('activity_overrides', 'a'),
         ('lists', 'a'), ('task_occurrences', 'a'), ('payment_history', 'a'),
         ('receipts', 'a'), ('receipt_items', 'a'), ('payments', 'a'),
         ('payment_participants', 'a'), ('payment_overrides', 'a'),
         ('income_entries', 'a'),
         ('events', 'w'), ('activity_overrides', 'w'), ('lists', 'w'),
         ('tasks', 'w'), ('task_occurrences', 'w'), ('expenses', 'w'),
         ('payments', 'w'), ('receipts', 'w'), ('receipt_items', 'w'),
         ('payment_overrides', 'w'), ('income_entries', 'w')
),
-- One row per policy every RLS table must have. A read or a delete has only
-- USING, an insert only WITH CHECK, an update both.
expected AS (
  SELECT t.oid, t.relname, e.polname, e.cmd,
         CASE WHEN e.cmd <> 'a' THEN x.guard END AS qual,
         CASE WHEN e.cmd IN ('a', 'w') THEN x.guard END AS "check"
  FROM rls_tables t
  CROSS JOIN (VALUES ('Connected apps: reads', 'r'), ('Connected apps: inserts', 'a'),
                     ('Connected apps: updates', 'w'), ('Connected apps: deletes', 'd')) AS e (polname, cmd)
  CROSS JOIN guards g
  CROSS JOIN LATERAL (
    SELECT CASE
      WHEN e.cmd = 'r' OR EXISTS (
        SELECT 1 FROM write_set w WHERE w.relname = t.relname::text AND w.cmd = e.cmd
      ) THEN g.via_mcp
      ELSE g.closed
    END AS guard
  ) x
)
SELECT 'table without RLS: ' || c.relname AS problem
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relrowsecurity

UNION ALL
SELECT 'missing or wrong policy "' || e.polname || '" on ' || e.relname
FROM expected e
WHERE NOT EXISTS (
  SELECT 1 FROM policies p
  WHERE p.polrelid = e.oid
    AND p.polname = e.polname
    AND p.cmd = e.cmd
    AND p.qual IS NOT DISTINCT FROM e.qual
    AND p."check" IS NOT DISTINCT FROM e."check"
)

UNION ALL
SELECT 'deny-list table is missing: ' || d.name
FROM deny_list d
WHERE to_regclass('public.' || d.name) IS NULL

UNION ALL
SELECT 'missing or wrong "Connected apps: no reads" on ' || d.name
FROM deny_list d
WHERE to_regclass('public.' || d.name) IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM policies p, guards g
    WHERE p.polrelid = to_regclass('public.' || d.name)
      AND p.polname = 'Connected apps: no reads'
      AND p.cmd = 'r'
      AND p.qual = g.closed
  )

UNION ALL
-- The table name may come back with or without `public.`, depending on the
-- search_path of whoever runs this.
SELECT 'policy "' || p.polname || '" on ' || c.relname
       || ' reads its own table through a sub-select'
FROM pg_policy p
JOIN pg_class c ON c.oid = p.polrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND concat_ws(' ', pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid))
      ~* ('\m(from|join)\s+(public\.)?' || c.relname || '\M')

UNION ALL
SELECT 'private.is_mcp_request() is missing or not SECURITY DEFINER'
WHERE NOT EXISTS (
  SELECT 1 FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'private' AND p.proname = 'is_mcp_request' AND p.prosecdef
)

UNION ALL
SELECT 'view ' || c.relname || ' is a definer view that does not filter out connected apps'
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind IN ('v', 'm')
  AND has_table_privilege('authenticated', c.oid, 'SELECT')
  AND NOT EXISTS (
    SELECT 1 FROM unnest(c.reloptions) AS o (opt)
    WHERE lower(o.opt) IN ('security_invoker=true', 'security_invoker=on', 'security_invoker=1')
  )
  AND pg_get_viewdef(c.oid) NOT LIKE '%is_oauth_client%'

UNION ALL
SELECT 'SECURITY DEFINER function ' || p.oid::regprocedure::text
       || ' can be run by authenticated but does not refuse connected apps'
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.prokind = 'f'
  AND p.prosecdef
  AND p.prorettype <> 'trigger'::regtype
  AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
  AND p.prosrc NOT LIKE '%is_oauth_client%'
  -- Reviewed in plan 019 (section 4) and safe for a connected app's token.
  -- Add a function here only after the maintainer has looked at it.
  AND p.proname <> ALL (ARRAY[
    -- Return only the caller's own ids or a yes or no; policies call them.
    'auth_user_family_id', 'audit_actor_id', 'kid_profile_id', 'kid_family_id',
    'is_family_admin', 'profile_has_login',
    -- Write only for a kid session, which never holds a connected app's token:
    -- kid_complete_task raises for any other session, kid_set_theme is a no-op.
    'kid_complete_task', 'kid_set_theme',
    -- Only for a connected app, and only with mcp's header: it counts the
    -- receipts AI apps fetch and refuses every other caller.
    'bump_ai_receipt_rate'
  ])
  AND NOT EXISTS (
    SELECT 1 FROM pg_depend d
    WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
  )

UNION ALL
SELECT 'families.connected_apps_enabled is missing, nullable or not default false'
WHERE NOT EXISTS (
  SELECT 1
  FROM pg_attribute a
  JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
  WHERE a.attrelid = to_regclass('public.families')
    AND a.attname = 'connected_apps_enabled'
    AND NOT a.attisdropped
    AND a.attnotnull
    AND pg_get_expr(d.adbin, d.adrelid) = 'false'
)

UNION ALL
SELECT 'column ' || x.tab || '.' || x.col || ' is missing'
FROM (VALUES ('audit_log', 'via_client_id'),
             ('activity_overrides', 'created_by_id'),
             ('activity_overrides', 'updated_by_id'),
             ('activity_overrides', 'via_client_id'),
             ('payment_history', 'occurrence_date'),
             ('payment_overrides', 'created_by_id'),
             ('payment_overrides', 'updated_by_id'),
             ('payment_overrides', 'via_client_id')) AS x (tab, col)
WHERE NOT EXISTS (
  SELECT 1 FROM pg_attribute a
  WHERE a.attrelid = to_regclass('public.' || x.tab)
    AND a.attname = x.col
    AND NOT a.attisdropped
)

UNION ALL
SELECT 'audit_columns(''events'') does not record reschedule_reason'
WHERE NOT ('reschedule_reason' = ANY (public.audit_columns('events')))

UNION ALL
SELECT 'log_audit_change() does not write via_client_id'
WHERE NOT EXISTS (
  SELECT 1 FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'log_audit_change'
    AND p.prosrc LIKE '%via_client_id%'
)

UNION ALL
-- tgtype: ROW 1 + BEFORE 2, plus INSERT 4 and/or UPDATE 16.
SELECT o.tab || ' is missing its trigger ' || x.tgname
FROM (VALUES ('activity_overrides'), ('payment_overrides')) AS o (tab)
CROSS JOIN (VALUES ('set_audit_actor', 'public.set_audit_actor()', 7),
                   ('update_audit_actor', 'public.update_audit_actor()', 19),
                   ('set_via_client_id', 'public.set_via_client_id()', 23)) AS x (tgname, fn, tgtype)
WHERE NOT EXISTS (
  SELECT 1 FROM pg_trigger t
  WHERE t.tgrelid = to_regclass('public.' || o.tab)
    AND t.tgname = x.tgname
    AND t.tgfoid = to_regprocedure(x.fn)
    AND t.tgtype = x.tgtype
    AND t.tgenabled <> 'D'
)

UNION ALL
SELECT 'function ' || x.fn || ' is missing or has the wrong rights'
FROM (VALUES ('public.pay_bill(uuid,date,date,numeric,text,numeric,numeric)', false),
             ('public.skip_bill(uuid,date,date,text)', false),
             ('public.undo_bill_entry(uuid)', false),
             ('public.bump_ai_receipt_rate()', true)) AS x (fn, definer)
WHERE NOT EXISTS (
  SELECT 1 FROM pg_proc p
  WHERE p.oid = to_regprocedure(x.fn)
    AND p.prosecdef = x.definer
    AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
    AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
)

UNION ALL
SELECT 'function ' || p.oid::regprocedure::text || ' does not refuse connected apps'
FROM pg_proc p
WHERE p.oid = to_regprocedure('public.undo_bill_entry(uuid)')
  AND p.prosrc NOT LIKE '%is_oauth_client%'

ORDER BY 1;
