-- Verification for the connected apps guards (plan 019, 11.1).
--
-- Run by hand against a LOCAL database, or against the test project in the
-- plan 019 rehearsal; never against prod (prod runs
-- supabase/tests/connected_apps_catalog.sql instead). CI has no Supabase
-- instance, so none of this can live in vitest:
--
--   docker exec -i <db container> \
--     psql -U postgres -d postgres -X -q -f - < supabase/tests/connected_apps_verification.sql
--
-- Everything runs inside ONE transaction that ROLLS BACK, so it writes nothing
-- and is safe against a database with real data in it. It picks its own family
-- (one with an admin and a second member, both with a login) and makes the
-- rest inside the transaction: a kid login, an activity, an event, a list with
-- a task, a second family, a row in every deny-list table, and a throwaway
-- Vault secret `mcp_request_secret` (an existing one is overwritten inside the
-- transaction and comes back with the rollback). The secret is never printed.
--
-- A session is simulated the way PostgREST sets one up: `request.jwt.claims`
-- with the member's `sub` (plus `client_id` for a connected app's token),
-- `request.headers` with `mcp`'s `x-mcp-secret` header, and SET ROLE
-- authenticated. Each session prints a "Session:" line, and its `sub` is
-- checked against `auth.uid()` before anything else is trusted.
--
-- Every check prints "PASS: ...". A failing one stops the script with
-- "FAIL: ..." (and a DETAIL saying what differed) and a non-zero exit, so the
-- last line, "All checks passed.", appears only when every check did.
--
-- PR 2 and PR 3 of plan 019 add their sections before the ROLLBACK: PR 2 adds
-- section 9, the family switch; PR 3 adds section 10, the writes through mcp
-- and the connected-app mark, and section 6 expects the header to open the
-- write set of 20261220134827_connected_app_writes.sql and
-- 20261223173542_connected_app_more_writes.sql. Section 11 is the
-- latter's own: lists, ticks, corrections, bills and receipts, and that the app
-- can undo what an AI app paid (20261223203746_bills_in_one_call.sql). Section
-- 12 is 20261224184545_connected_app_bills_and_incomes.sql's own: bills added,
-- moved and skipped, and incomes.

\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned
BEGIN;

-- ===========================================================================
-- Helpers (temporary, gone with the transaction)
-- ===========================================================================

-- Prints PASS, or stops the script.
CREATE FUNCTION pg_temp.check(label text, ok boolean, detail text DEFAULT NULL)
RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  IF ok IS NOT TRUE THEN
    RAISE EXCEPTION 'FAIL: %', label USING DETAIL = coalesce(detail, '');
  END IF;
  RETURN 'PASS: ' || label;
END $$;

-- Becomes a session for the rest of the transaction (with SET ROLE
-- authenticated around it): the member `sub`, a connected app's token when
-- `client_id` is given, `mcp`'s header when `header` is given, kid claims when
-- `kid` is true.
CREATE FUNCTION pg_temp.become(
  label text,
  sub text,
  client_id text DEFAULT NULL,
  header text DEFAULT NULL,
  kid boolean DEFAULT false
)
RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object(
    'sub', sub,
    'role', 'authenticated',
    'aud', 'authenticated',
    'client_id', client_id,
    'app_metadata', CASE WHEN kid THEN jsonb_build_object('kid', true) END
  ))::text, true);
  PERFORM set_config('request.headers', CASE
    WHEN header IS NULL THEN '{}'
    ELSE jsonb_build_object('x-mcp-secret', header)::text
  END, true);
  RETURN 'Session: ' || label;
END $$;

-- The fixture ids, which the fixtures below store as settings.
CREATE FUNCTION pg_temp.id(name text)
RETURNS text
LANGUAGE sql AS $$
  SELECT current_setting('connected_apps_check.' || name)
$$;

-- The tables "Connected apps: no reads" guards (20261219220818_ai_token_guards.sql).
CREATE FUNCTION pg_temp.deny_list()
RETURNS text[]
LANGUAGE sql AS $$
  SELECT ARRAY[
    'kid_access', 'kid_devices', 'kid_invites', 'push_subscriptions',
    'notification_log', 'notification_outbox', 'notification_preferences',
    'google_connections', 'google_calendars', 'google_sync_preferences',
    'receipt_import_rate'
  ]
$$;

-- The write set of plan 019 (7.1, 7.5 and 7.7), 20261220134827_connected_app_writes.sql,
-- 20261223173542_connected_app_more_writes.sql and
-- 20261224184545_connected_app_bills_and_incomes.sql: the INSERTs and
-- UPDATEs mcp's header lets a connected app make, as '<table> insert' and
-- '<table> update'. No DELETE is ever in it.
CREATE FUNCTION pg_temp.write_set()
RETURNS text[]
LANGUAGE sql AS $$
  SELECT ARRAY[
    'activity_overrides insert', 'event_participants insert', 'events insert',
    'expenses insert', 'income_entries insert', 'lists insert',
    'payment_history insert', 'payment_overrides insert',
    'payment_participants insert', 'payments insert',
    'receipt_items insert', 'receipts insert', 'task_assignees insert',
    'task_occurrences insert', 'tasks insert',
    'activity_overrides update', 'events update', 'expenses update',
    'income_entries update', 'lists update', 'payment_overrides update',
    'payments update', 'receipt_items update',
    'receipts update', 'task_occurrences update', 'tasks update'
  ]
$$;

-- Rows the current session sees in every table and view in public; -1 where
-- it may not read the table at all.
CREATE FUNCTION pg_temp.visible()
RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  t text;
  n bigint;
  result jsonb := '{}';
BEGIN
  FOR t IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace ns ON ns.oid = c.relnamespace
    WHERE ns.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm')
    ORDER BY 1
  LOOP
    BEGIN
      EXECUTE format('SELECT count(*) FROM public.%I', t) INTO n;
    EXCEPTION WHEN insufficient_privilege THEN
      n := -1;
    END;
    result := result || jsonb_build_object(t, n);
  END LOOP;
  RETURN result;
END $$;

-- Runs one statement and undoes it. Returns 'rows <n>' when it ran, or
-- '<sqlstate> <message>' when it failed.
CREATE FUNCTION pg_temp.try(stmt text)
RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  n bigint;
BEGIN
  BEGIN
    EXECUTE stmt;
    GET DIAGNOSTICS n = ROW_COUNT;
    RAISE EXCEPTION USING ERRCODE = 'ZZ001', MESSAGE = n::text;
  EXCEPTION
    WHEN SQLSTATE 'ZZ001' THEN
      RETURN 'rows ' || SQLERRM;
    WHEN OTHERS THEN
      RETURN SQLSTATE || ' ' || SQLERRM;
  END;
END $$;

-- An UPDATE that rewrites one column with itself, and a DELETE with no
-- filter, on every table with RLS, each undone: {table: {update, delete}}.
CREATE FUNCTION pg_temp.write_sweep()
RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  t text;
  col text;
  result jsonb := '{}';
BEGIN
  FOR t, col IN
    SELECT c.relname, (
      SELECT a.attname
      FROM pg_attribute a
      WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        AND a.attgenerated = '' AND a.attidentity = ''
      ORDER BY a.attnum
      LIMIT 1
    )
    FROM pg_class c
    JOIN pg_namespace ns ON ns.oid = c.relnamespace
    WHERE ns.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relrowsecurity
    ORDER BY 1
  LOOP
    result := result || jsonb_build_object(t, jsonb_build_object(
      'update', pg_temp.try(format('UPDATE public.%I SET %I = %I', t, col, col)),
      'delete', pg_temp.try(format('DELETE FROM public.%I', t))
    ));
  END LOOP;
  RETURN result;
END $$;

-- One valid INSERT per table on the write set plus `incomes`, which stays
-- outside it, each undone: {table: result}. Every row passes the family's own
-- policies, so for an app session each one inserts.
CREATE FUNCTION pg_temp.inserts()
RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  fam text := pg_temp.id('fam');
  member text := pg_temp.id('member');
BEGIN
  RETURN jsonb_build_object(
    'expenses', pg_temp.try(format(
      'INSERT INTO public.expenses (family_id, amount, spent_on) VALUES (%L, 100, current_date)',
      fam)),
    'events', pg_temp.try(format(
      'INSERT INTO public.events (family_id, name, date) VALUES (%L, %L, current_date)',
      fam, 'Connected apps check')),
    'event_participants', pg_temp.try(format(
      'INSERT INTO public.event_participants (event_id, person_id, family_id) VALUES (%L, %L, %L)',
      pg_temp.id('event'), member, fam)),
    'tasks', pg_temp.try(format(
      'INSERT INTO public.tasks (family_id, list_id, name) VALUES (%L, %L, %L)',
      fam, pg_temp.id('list'), 'Connected apps check')),
    'task_assignees', pg_temp.try(format(
      'INSERT INTO public.task_assignees (task_id, person_id, family_id) VALUES (%L, %L, %L)',
      pg_temp.id('task'), member, fam)),
    'activity_overrides', pg_temp.try(format(
      'INSERT INTO public.activity_overrides (schedule_id, family_id, date, action, person_id)
       VALUES (%L, %L, current_date, %L, %L)',
      pg_temp.id('schedule'), fam, 'cancel', pg_temp.id('kid_profile'))),
    'lists', pg_temp.try(format(
      'INSERT INTO public.lists (family_id, owner_id, name, scope) VALUES (%L, auth.uid(), %L, %L)',
      fam, 'Connected apps check', 'family')),
    'task_occurrences', pg_temp.try(format(
      'INSERT INTO public.task_occurrences (task_id, occurrence_date, status, completed_at)
       VALUES (%L, current_date, %L, now())',
      pg_temp.id('repeating_task'), 'done')),
    'payment_history', pg_temp.try(format(
      'INSERT INTO public.payment_history (payment_id, family_id, amount, due_date, paid_date)
       VALUES (%L, %L, 100, current_date, now())',
      pg_temp.id('bill'), fam)),
    'receipts', pg_temp.try(format(
      'INSERT INTO public.receipts (family_id, receipt_url, total_amount, issued_on)
       VALUES (%L, %L, 100, current_date)',
      fam, 'https://receipt.invalid/connected-apps-check-insert')),
    'receipt_items', pg_temp.try(format(
      'INSERT INTO public.receipt_items (receipt_id, family_id, idx, name, total)
       VALUES (%L, %L, 99, %L, 100)',
      pg_temp.id('receipt'), fam, 'Connected apps check')),
    'payments', pg_temp.try(format(
      'INSERT INTO public.payments (family_id, name, amount, due_date) VALUES (%L, %L, 100, current_date)',
      fam, 'Connected apps check')),
    'payment_participants', pg_temp.try(format(
      'INSERT INTO public.payment_participants (payment_id, person_id, family_id) VALUES (%L, %L, %L)',
      pg_temp.id('bill'), member, fam)),
    'payment_overrides', pg_temp.try(format(
      'INSERT INTO public.payment_overrides (payment_id, family_id, occurrence_date, action)
       VALUES (%L, %L, current_date, %L)',
      pg_temp.id('bill'), fam, 'cancel')),
    'income_entries', pg_temp.try(format(
      'INSERT INTO public.income_entries (family_id, name, amount, month, is_one_time)
       VALUES (%L, %L, 100, %L, true)',
      fam, 'Connected apps check', '2026-12')),
    'incomes', pg_temp.try(format(
      'INSERT INTO public.incomes (family_id, name, amount, day_of_month) VALUES (%L, %L, 100, 1)',
      fam, 'Connected apps check'))
  );
END $$;

-- An INSERT into every table with RLS, planned but never run: {table: 'ok' or
-- '<sqlstate> <message>'}. EXPLAIN expands the policies the way a real INSERT
-- does, and that is where Postgres raises "infinite recursion detected in
-- policy", so this covers the tables inserts() has no valid row for.
CREATE FUNCTION pg_temp.insert_plans()
RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  t text;
  result jsonb := '{}';
BEGIN
  FOR t IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace ns ON ns.oid = c.relnamespace
    WHERE ns.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relrowsecurity
    ORDER BY 1
  LOOP
    BEGIN
      EXECUTE format('EXPLAIN (COSTS OFF) INSERT INTO public.%I DEFAULT VALUES', t);
      result := result || jsonb_build_object(t, 'ok');
    EXCEPTION WHEN OTHERS THEN
      result := result || jsonb_build_object(t, SQLSTATE || ' ' || SQLERRM);
    END;
  END LOOP;
  RETURN result;
END $$;

-- The `profiles` updates the self-update rule is about, each undone:
-- {update: result}. The session changes its own name, tries to set its own
-- `is_admin` either way and to move to another family, and changes another
-- member's name (the member when the admin runs this, the admin otherwise).
CREATE FUNCTION pg_temp.profile_updates()
RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  me text := auth.uid()::text;
  other text := CASE WHEN me = pg_temp.id('admin') THEN pg_temp.id('member') ELSE pg_temp.id('admin') END;
BEGIN
  RETURN jsonb_build_object(
    'own name', pg_temp.try(format(
      'UPDATE public.profiles SET first_name = %L WHERE id = %L', 'Changed', me)),
    'own is_admin true', pg_temp.try(format(
      'UPDATE public.profiles SET is_admin = true WHERE id = %L', me)),
    'own is_admin false', pg_temp.try(format(
      'UPDATE public.profiles SET is_admin = false WHERE id = %L', me)),
    'own family_id', pg_temp.try(format(
      'UPDATE public.profiles SET family_id = %L WHERE id = %L', pg_temp.id('other_fam'), me)),
    'other name', pg_temp.try(format(
      'UPDATE public.profiles SET first_name = %L WHERE id = %L', 'Changed', other))
  );
END $$;

-- Every write of the current session, each undone, as one flat
-- {"<table> update|delete|insert|insert plan" or "profiles: <update>": result}
-- object, so two runs compare key by key.
CREATE FUNCTION pg_temp.writes()
RETURNS jsonb
LANGUAGE sql AS $$
  SELECT jsonb_object_agg(k, v)
  FROM (
    SELECT e.key || ' ' || w.key AS k, w.value AS v
    FROM jsonb_each(pg_temp.write_sweep()) e, jsonb_each(e.value) w
    UNION ALL
    SELECT i.key || ' insert', i.value FROM jsonb_each(pg_temp.inserts()) i
    UNION ALL
    SELECT ip.key || ' insert plan', ip.value FROM jsonb_each(pg_temp.insert_plans()) ip
    UNION ALL
    SELECT 'profiles: ' || p.key, p.value FROM jsonb_each(pg_temp.profile_updates()) p
  ) flat
$$;

-- The writes of a connected app's token that were not refused: one entry per
-- UPDATE or DELETE that touched a row, and per INSERT that did not fail on
-- RLS, leaving out the '<table> insert|update' keys in `allowed`. With `named`
-- true, an INSERT must fail on "Connected apps: inserts" itself. Without mcp's
-- header the family's own policies already fail first, because their
-- sub-select on `profiles` sees no rows; with the header they pass, and the
-- named policy is the only thing left in the way.
CREATE FUNCTION pg_temp.writes_that_got_through(
  sweep jsonb,
  ins jsonb,
  named boolean,
  allowed text[] DEFAULT '{}'
)
RETURNS text
LANGUAGE sql AS $$
  SELECT string_agg(x, '; ' ORDER BY x)
  FROM (
    SELECT e.key || ' ' || w.key || ': ' || w.value AS x
    FROM jsonb_each(sweep) e, jsonb_each_text(e.value) w
    WHERE w.value <> 'rows 0' AND w.value NOT LIKE '42501 %'
      AND e.key || ' ' || w.key <> ALL (allowed)
    UNION ALL
    SELECT i.key || ' insert: ' || i.value
    FROM jsonb_each_text(ins) i
    WHERE i.value NOT LIKE '42501 new row violates row-level security policy '
      || CASE WHEN named THEN '"Connected apps: inserts" ' ELSE '%' END
      || 'for table "' || i.key || '"'
      AND i.key || ' insert' <> ALL (allowed)
  ) problems
$$;

-- What differs between two {key: value} objects, for a FAIL detail.
CREATE FUNCTION pg_temp.diff(a jsonb, b jsonb)
RETURNS text
LANGUAGE sql AS $$
  SELECT string_agg(k || ': ' || coalesce(a ->> k, '-') || ' vs ' || coalesce(b ->> k, '-'), '; ' ORDER BY k)
  FROM (SELECT jsonb_object_keys(a) AS k UNION SELECT jsonb_object_keys(b)) keys
  WHERE a -> k IS DISTINCT FROM b -> k
$$;

-- How many times each InitPlan that calls `fn` ran when `query` ran, from
-- EXPLAIN (ANALYZE). 0 means "never executed".
CREATE FUNCTION pg_temp.initplan_loops(query text, fn text)
RETURNS bigint[]
LANGUAGE plpgsql AS $$
DECLARE
  plan jsonb;
BEGIN
  EXECUTE 'EXPLAIN (ANALYZE, VERBOSE, FORMAT JSON) ' || query INTO plan;
  RETURN ARRAY(
    SELECT (node ->> 'Actual Loops')::bigint
    FROM jsonb_path_query(plan, 'strict $.**') AS node
    WHERE jsonb_typeof(node) = 'object'
      AND node ->> 'Parent Relationship' = 'InitPlan'
      AND coalesce(node ->> 'Output', '') LIKE '%' || fn || '%'
  );
END $$;

-- ===========================================================================
-- Fixtures
-- ===========================================================================

-- A family with an admin and a second member, both with a login. Always one
-- row, so an empty database reaches the SKIP below instead of an error.
SELECT coalesce(f.fam::text, '') AS fam,
       coalesce(f.admin, '') AS admin,
       coalesce(f.member, '') AS member,
       (f.fam IS NOT NULL) AS found_family
FROM (SELECT 1) AS one
LEFT JOIN LATERAL (
  SELECT p.family_id AS fam,
         (array_agg(p.id::text ORDER BY p.is_admin DESC, p.id))[1] AS admin,
         (array_agg(p.id::text ORDER BY p.is_admin DESC, p.id))[2] AS member
  FROM profiles p
  JOIN auth.users u ON u.id = p.id
  GROUP BY p.family_id
  HAVING count(*) >= 2 AND bool_or(p.is_admin)
  ORDER BY p.family_id
  LIMIT 1
) f ON true
\gset

\if :found_family
\else
  \echo 'SKIP: no family with an admin and a second member, both with a login'
  \quit
\endif

-- A kid login in that family, the way kid-access provisions one: a profile
-- with no login, a synthetic auth user with the kid claims, its kid_access row.
INSERT INTO profiles (family_id, first_name, last_name)
VALUES (:'fam', 'Connected apps', 'Check')
RETURNING id AS kid_profile \gset

INSERT INTO auth.users (id, instance_id, aud, role, email, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
VALUES (gen_random_uuid(), '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
        'connected-apps-check-' || :'kid_profile' || '@porodica.local',
        jsonb_build_object('provider', 'email', 'providers', jsonb_build_array('email'),
                           'kid', true, 'kid_profile_id', :'kid_profile', 'family_id', :'fam'),
        '{}'::jsonb, now(), now())
RETURNING id AS kid_user \gset

INSERT INTO kid_access (profile_id, family_id, auth_user_id, login_email, pin_hash)
VALUES (:'kid_profile', :'fam', :'kid_user',
        'connected-apps-check-' || :'kid_profile' || '@porodica.local', 'pbkdf2$1$c2FsdA==$aGFzaA==');

-- Things to write against, and for the kid to see: an activity the kid
-- attends, an event, a family list with a task assigned to the kid.
INSERT INTO activities (family_id, name) VALUES (:'fam', 'Connected apps check')
RETURNING id AS activity \gset
INSERT INTO activity_schedule (activity_id, family_id, day_of_week, start_time, end_time)
VALUES (:'activity', :'fam', extract(dow FROM current_date)::int, '17:00', '18:00')
RETURNING id AS schedule \gset
INSERT INTO activity_participants (activity_id, person_id, family_id) VALUES (:'activity', :'kid_profile', :'fam');

INSERT INTO events (family_id, name, date) VALUES (:'fam', 'Connected apps check', current_date)
RETURNING id AS event \gset

INSERT INTO lists (family_id, owner_id, name, scope) VALUES (:'fam', :'admin', 'Connected apps check', 'family')
RETURNING id AS list \gset
INSERT INTO tasks (family_id, list_id, name) VALUES (:'fam', :'list', 'Connected apps check')
RETURNING id AS task \gset
INSERT INTO task_assignees (task_id, person_id, family_id) VALUES (:'task', :'kid_profile', :'fam');

-- For the later writes: a task that repeats every week, a monthly bill, an
-- expense, and a receipt with one line nobody claimed.
INSERT INTO tasks (family_id, list_id, name, due_date, recurrence_period)
VALUES (:'fam', :'list', 'Connected apps check, weekly', current_date, 'weekly')
RETURNING id AS repeating_task \gset
INSERT INTO task_occurrences (task_id, occurrence_date, status, completed_at)
VALUES (:'repeating_task', current_date - 7, 'done', now());
INSERT INTO payments (family_id, name, amount, due_date, due_anchor_day, is_recurring, recurrence_period)
VALUES (:'fam', 'Connected apps check, bill', 3000, current_date, extract(day FROM current_date), true, 'monthly')
RETURNING id AS bill \gset
INSERT INTO payment_participants (payment_id, family_id, person_id)
VALUES (:'bill', :'fam', :'kid_profile');
INSERT INTO expenses (family_id, amount, spent_on, note)
VALUES (:'fam', 100, current_date, 'Connected apps check')
RETURNING id AS expense \gset
INSERT INTO receipts (family_id, receipt_url, total_amount, issued_on)
VALUES (:'fam', 'https://receipt.invalid/connected-apps-check', 100, current_date)
RETURNING id AS receipt \gset
INSERT INTO receipt_items (receipt_id, family_id, idx, name, total)
VALUES (:'receipt', :'fam', 0, 'Connected apps check', 100);

-- For bills and incomes: a far instalment of the bill that was moved, a regular
-- income, and a one-off one that came in.
INSERT INTO payment_overrides (payment_id, family_id, occurrence_date, action, override_date)
VALUES (:'bill', :'fam', (current_date + interval '30 months')::date, 'reschedule', (current_date + interval '30 months')::date + 1);
INSERT INTO incomes (family_id, person_id, name, amount, day_of_month)
VALUES (:'fam', :'member', 'Connected apps check, salary', 90000, 10)
RETURNING id AS income \gset
INSERT INTO income_entries (family_id, name, amount, month, is_one_time)
VALUES (:'fam', 'Connected apps check, one-off', 100, '2026-12', true);

-- A row in every deny-list table that the admin's own session can see.
INSERT INTO kid_devices (profile_id, family_id, token_hash) VALUES (:'kid_profile', :'fam', 'connected-apps-check');
INSERT INTO kid_invites (profile_id, family_id, token_hash, expires_at)
VALUES (:'kid_profile', :'fam', 'connected-apps-check', now() + interval '15 minutes');
INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
VALUES (:'admin', 'https://push.invalid/connected-apps-check', 'p256dh', 'auth');
INSERT INTO notification_log (user_id, kind, ref_id) VALUES (:'admin', 'connected-apps-check', 'check');
INSERT INTO notification_outbox (family_id, entity_type, entity_id) VALUES (:'fam', 'tasks', :'task');
INSERT INTO notification_preferences (user_id) VALUES (:'admin') ON CONFLICT DO NOTHING;
INSERT INTO google_connections (user_id, family_id, google_account_email, access_token, refresh_token)
VALUES (:'admin', :'fam', 'connected-apps-check@example.invalid', 'access', 'refresh')
RETURNING id AS connection \gset
INSERT INTO google_calendars (connection_id, family_id, owner_user_id, google_calendar_id)
VALUES (:'connection', :'fam', :'admin', 'connected-apps-check');
INSERT INTO google_sync_preferences (user_id) VALUES (:'admin') ON CONFLICT DO NOTHING;
INSERT INTO receipt_import_rate (user_id, window_start, calls) VALUES (:'admin', now(), 1) ON CONFLICT DO NOTHING;

-- A second family, with rows nobody in the first one may see.
INSERT INTO families (name) VALUES ('Connected apps check, another family')
RETURNING id AS other_fam \gset
INSERT INTO profiles (family_id, first_name) VALUES (:'other_fam', 'Other');
INSERT INTO expenses (family_id, amount, spent_on) VALUES (:'other_fam', 100, current_date);
INSERT INTO events (family_id, name, date) VALUES (:'other_fam', 'Connected apps check, another family', current_date);

-- The ids, as settings the helpers read.
SELECT bool_and(set_config('connected_apps_check.' || k, v, true) IS NOT NULL) AS ids_set
FROM (VALUES ('fam', :'fam'), ('admin', :'admin'), ('member', :'member'),
             ('kid_profile', :'kid_profile'), ('kid_user', :'kid_user'),
             ('event', :'event'), ('list', :'list'), ('task', :'task'),
             ('schedule', :'schedule'), ('other_fam', :'other_fam'),
             ('repeating_task', :'repeating_task'), ('bill', :'bill'),
             ('expense', :'expense'), ('receipt', :'receipt'),
             ('income', :'income')) AS ids (k, v)
\gset

-- A throwaway header secret, in Vault and in a setting the sessions read.
-- Never printed.
SELECT set_config('connected_apps_check.secret', gen_random_uuid()::text, true) IS NOT NULL AS secret_set \gset
DO $$
DECLARE
  existing uuid;
BEGIN
  SELECT id INTO existing FROM vault.secrets WHERE name = 'mcp_request_secret';
  IF existing IS NULL THEN
    PERFORM vault.create_secret(current_setting('connected_apps_check.secret'), 'mcp_request_secret');
  ELSE
    PERFORM vault.update_secret(existing, current_setting('connected_apps_check.secret'));
  END IF;
END $$;

-- ===========================================================================
-- 1. Structure
-- ===========================================================================
\echo ''
\echo '=== 1. Structure ==='

SELECT pg_temp.check('every table in public has RLS',
  NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT c.relrowsecurity
  ));

SELECT pg_temp.check('every table with RLS has the four "Connected apps" policies, restrictive, for authenticated',
  NOT EXISTS (
    SELECT 1
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN (VALUES ('Connected apps: reads', 'r'), ('Connected apps: inserts', 'a'),
                       ('Connected apps: updates', 'w'), ('Connected apps: deletes', 'd')) AS e (polname, cmd)
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relrowsecurity
      AND NOT EXISTS (
        SELECT 1 FROM pg_policy p
        WHERE p.polrelid = c.oid AND p.polname = e.polname AND p.polcmd = e.cmd
          AND NOT p.polpermissive AND p.polroles = ARRAY['authenticated'::regrole]::oid[]
      )
  ));

SELECT pg_temp.check('every deny-list table has "Connected apps: no reads"',
  (SELECT count(*) FROM pg_policy p
   WHERE p.polname = 'Connected apps: no reads' AND p.polcmd = 'r' AND NOT p.polpermissive
     AND p.polrelid::regclass::text = ANY (pg_temp.deny_list())) = cardinality(pg_temp.deny_list()));

SELECT pg_temp.check('public.is_oauth_client() is SECURITY INVOKER, private.is_mcp_request() is SECURITY DEFINER',
  NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'public.is_oauth_client()'::regprocedure)
  AND (SELECT prosecdef FROM pg_proc WHERE oid = 'private.is_mcp_request()'::regprocedure));

SELECT pg_temp.check('anon has no way into schema private',
  NOT has_schema_privilege('anon', 'private', 'USAGE')
  AND NOT has_function_privilege('anon', 'private.is_mcp_request()', 'EXECUTE'));

-- ===========================================================================
-- 2. The two helpers
-- ===========================================================================
\echo ''
\echo '=== 2. is_oauth_client() and is_mcp_request() ==='

SET LOCAL ROLE authenticated;

SELECT pg_temp.become('the admin, app session', :'admin');
SELECT pg_temp.check('auth.uid() is the admin', auth.uid()::text = :'admin');
SELECT pg_temp.check('an app session is not a connected app', NOT public.is_oauth_client());

SELECT pg_temp.become('the admin through a connected app', :'admin', 'test-client');
SELECT pg_temp.check('a token with a client_id is a connected app', public.is_oauth_client());

SELECT pg_temp.become('a token with an empty client_id', :'admin', '');
SELECT pg_temp.check('an empty client_id is not a connected app', NOT public.is_oauth_client());

SELECT pg_temp.become('the admin through a connected app, no header', :'admin', 'test-client');
SELECT pg_temp.check('no header: is_mcp_request() is false', NOT private.is_mcp_request());
SELECT pg_temp.become('the admin through a connected app, empty header', :'admin', 'test-client', '');
SELECT pg_temp.check('an empty header: is_mcp_request() is false', NOT private.is_mcp_request());
SELECT pg_temp.become('the admin through a connected app, wrong header', :'admin', 'test-client', 'not-the-secret');
SELECT pg_temp.check('a wrong header: is_mcp_request() is false', NOT private.is_mcp_request());
SELECT pg_temp.become('the admin through mcp', :'admin', 'test-client', pg_temp.id('secret'));
SELECT pg_temp.check('the right header: is_mcp_request() is true', private.is_mcp_request());

RESET ROLE;
SAVEPOINT without_vault_secret;
DELETE FROM vault.secrets WHERE name = 'mcp_request_secret';
SET LOCAL ROLE authenticated;
SELECT pg_temp.become('the admin through mcp, no Vault secret', :'admin', 'test-client', pg_temp.id('secret'));
SELECT pg_temp.check('no Vault secret: is_mcp_request() is false, it fails closed', NOT private.is_mcp_request());
ROLLBACK TO SAVEPOINT without_vault_secret;

SAVEPOINT empty_vault_secret;
DO $$
BEGIN
  PERFORM vault.update_secret(id, '') FROM vault.secrets WHERE name = 'mcp_request_secret';
END $$;
SET LOCAL ROLE authenticated;
SELECT pg_temp.become('the admin through mcp, empty Vault secret', :'admin', 'test-client', pg_temp.id('secret'));
SELECT pg_temp.check('an empty Vault secret: is_mcp_request() is false, it fails closed', NOT private.is_mcp_request());
ROLLBACK TO SAVEPOINT empty_vault_secret;

-- ===========================================================================
-- 3. App sessions, as they are with the guards
-- ===========================================================================
\echo ''
\echo '=== 3. App and kid sessions with the guards ==='

SET LOCAL ROLE authenticated;

SELECT pg_temp.become('the admin, app session', :'admin');
SELECT pg_temp.check('auth.uid() is the admin', auth.uid()::text = :'admin');
SELECT pg_temp.visible() AS admin_visible,
       pg_temp.writes() AS admin_writes,
       pg_temp.try('SELECT public.bump_receipt_import_rate()') AS admin_bump,
       pg_temp.try('SELECT public.bump_ai_receipt_rate()') AS admin_ai_bump
\gset
SELECT pg_temp.check('the admin''s own session inserts into every table of the write set',
  NOT EXISTS (
    SELECT 1 FROM jsonb_each_text(:'admin_writes'::jsonb) w
    WHERE w.key LIKE '% insert' AND w.value <> 'rows 1'
  ),
  (SELECT string_agg(w.key || ': ' || w.value, '; ') FROM jsonb_each_text(:'admin_writes'::jsonb) w
   WHERE w.key LIKE '% insert' AND w.value <> 'rows 1'));
SELECT pg_temp.check('the admin changes their own name and another member''s name',
  :'admin_writes'::jsonb ->> 'profiles: own name' = 'rows 1'
  AND :'admin_writes'::jsonb ->> 'profiles: other name' = 'rows 1',
  (SELECT string_agg(w.key || ': ' || w.value, '; ') FROM jsonb_each_text(:'admin_writes'::jsonb) w
   WHERE w.key LIKE 'profiles: %'));
SELECT pg_temp.check('the admin sees rows in ' || count(*) || ' tables and views, so the checks below are not vacuous',
  count(*) >= 20)
FROM jsonb_each_text(:'admin_visible'::jsonb) v WHERE v.value::bigint > 0;
SELECT pg_temp.check('the admin sees rows in ' || count(*) || ' of the 11 deny-list tables',
  count(*) >= 3)
FROM jsonb_each_text(:'admin_visible'::jsonb) v
WHERE v.key = ANY (pg_temp.deny_list()) AND v.value::bigint > 0;
SELECT pg_temp.check('google_connections_safe shows the admin their own connection',
  (:'admin_visible'::jsonb ->> 'google_connections_safe')::bigint >= 1);
SELECT pg_temp.check('bump_receipt_import_rate() runs for an app session', :'admin_bump' = 'rows 1', :'admin_bump');
SELECT pg_temp.check('bump_ai_receipt_rate() refuses an app session',
  :'admin_ai_bump' = '42501 Only the mcp function counts AI receipts.', :'admin_ai_bump');

SELECT pg_temp.become('the member, app session', :'member');
SELECT pg_temp.check('auth.uid() is the member', auth.uid()::text = :'member');
SELECT pg_temp.visible() AS member_visible,
       pg_temp.writes() AS member_writes
\gset
SELECT pg_temp.check('the member changes their own name, but not their own is_admin or family_id, nor another member''s name',
  :'member_writes'::jsonb ->> 'profiles: own name' = 'rows 1'
  AND :'member_writes'::jsonb ->> 'profiles: own is_admin true' LIKE '42501 new row violates row-level security policy%'
  AND :'member_writes'::jsonb ->> 'profiles: own family_id' LIKE '42501 new row violates row-level security policy%'
  AND :'member_writes'::jsonb ->> 'profiles: other name' = 'rows 0',
  (SELECT string_agg(w.key || ': ' || w.value, '; ') FROM jsonb_each_text(:'member_writes'::jsonb) w
   WHERE w.key LIKE 'profiles: %'));

SELECT pg_temp.become('the kid', :'kid_user', NULL, NULL, true);
SELECT pg_temp.check('auth.uid() is the kid', auth.uid()::text = :'kid_user');
SELECT pg_temp.check('the kid session resolves to the kid profile', public.kid_profile_id()::text = :'kid_profile');
SELECT pg_temp.visible() AS kid_visible,
       pg_temp.writes() AS kid_writes,
       pg_temp.try('SELECT public.kid_set_theme(''space'')') AS kid_theme
\gset
SELECT pg_temp.check('the kid sees the activity and the task assigned to them',
  (:'kid_visible'::jsonb ->> 'activities')::bigint >= 1 AND (:'kid_visible'::jsonb ->> 'tasks')::bigint >= 1);
SELECT pg_temp.check('kid_set_theme() still works for the kid', :'kid_theme' = 'rows 1', :'kid_theme');

-- ===========================================================================
-- 4. Nothing changes for app and kid sessions
-- ===========================================================================
-- The same reads and writes again inside a savepoint, on the database as it
-- was before 20261219220818_ai_token_guards.sql: every "Connected apps" policy
-- dropped, and the WITH CHECK of "Users can update own profile" put back the
-- way 20260809110000_profiles_self_update_guard.sql wrote it.
\echo ''
\echo '=== 4. App and kid sessions without the guards, for comparison ==='

RESET ROLE;
SAVEPOINT without_guards;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.polname, c.relname
    FROM pg_policy p
    JOIN pg_class c ON c.oid = p.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND p.polname LIKE 'Connected apps:%'
  LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', r.polname, r.relname);
  END LOOP;
END $$;
ALTER POLICY "Users can update own profile" ON public.profiles
  WITH CHECK (
    auth.uid() = id
    AND is_admin = (SELECT p.is_admin FROM public.profiles p WHERE p.id = auth.uid())
    AND family_id = (SELECT p.family_id FROM public.profiles p WHERE p.id = auth.uid())
  );
SET LOCAL ROLE authenticated;

SELECT pg_temp.become('the admin, app session, no guards', :'admin');
SELECT pg_temp.visible() AS admin_visible_before, pg_temp.writes() AS admin_writes_before \gset
SELECT pg_temp.become('the member, app session, no guards', :'member');
SELECT pg_temp.visible() AS member_visible_before, pg_temp.writes() AS member_writes_before \gset
SELECT pg_temp.become('the kid, no guards', :'kid_user', NULL, NULL, true);
SELECT pg_temp.visible() AS kid_visible_before, pg_temp.writes() AS kid_writes_before \gset
ROLLBACK TO SAVEPOINT without_guards;

SELECT pg_temp.check('the admin reads the same rows in every table and view as without the guards',
  :'admin_visible'::jsonb = :'admin_visible_before'::jsonb,
  pg_temp.diff(:'admin_visible'::jsonb, :'admin_visible_before'::jsonb));
SELECT pg_temp.check('every update, delete, insert and INSERT plan of the admin comes out exactly as without the guards',
  :'admin_writes'::jsonb = :'admin_writes_before'::jsonb,
  pg_temp.diff(:'admin_writes'::jsonb, :'admin_writes_before'::jsonb));
SELECT pg_temp.check('the member reads the same rows in every table and view as without the guards',
  :'member_visible'::jsonb = :'member_visible_before'::jsonb,
  pg_temp.diff(:'member_visible'::jsonb, :'member_visible_before'::jsonb));
SELECT pg_temp.check('every update, delete, insert and INSERT plan of the member comes out exactly as without the guards',
  :'member_writes'::jsonb = :'member_writes_before'::jsonb,
  pg_temp.diff(:'member_writes'::jsonb, :'member_writes_before'::jsonb));
SELECT pg_temp.check('the kid reads the same rows in every table and view as without the guards',
  :'kid_visible'::jsonb = :'kid_visible_before'::jsonb,
  pg_temp.diff(:'kid_visible'::jsonb, :'kid_visible_before'::jsonb));
SELECT pg_temp.check('every update, delete, insert and INSERT plan of the kid comes out exactly as without the guards',
  :'kid_writes'::jsonb = :'kid_writes_before'::jsonb,
  pg_temp.diff(:'kid_writes'::jsonb, :'kid_writes_before'::jsonb));

-- ===========================================================================
-- 5. A connected app's token without mcp's header, or with a wrong one
-- ===========================================================================
\echo ''
\echo '=== 5. A connected app without the header, and with a wrong one ==='

SET LOCAL ROLE authenticated;

SELECT pg_temp.become('the admin through a connected app, no header', :'admin', 'test-client');
SELECT pg_temp.check('auth.uid() is the admin', auth.uid()::text = :'admin');
SELECT pg_temp.visible() AS ai_visible,
       pg_temp.write_sweep() AS ai_sweep,
       pg_temp.inserts() AS ai_inserts,
       pg_temp.try('SELECT public.bump_receipt_import_rate()') AS ai_bump,
       pg_temp.try('SELECT public.bump_ai_receipt_rate()') AS ai_ai_bump
\gset
SELECT pg_temp.check('no header: every table and view reads zero rows',
  NOT EXISTS (SELECT 1 FROM jsonb_each_text(:'ai_visible'::jsonb) v WHERE v.value::bigint > 0),
  (SELECT string_agg(v.key || '=' || v.value, ', ') FROM jsonb_each_text(:'ai_visible'::jsonb) v WHERE v.value::bigint > 0));
SELECT pg_temp.check('no header: no UPDATE or DELETE touches a row in any table, and RLS refuses every INSERT',
  pg_temp.writes_that_got_through(:'ai_sweep'::jsonb, :'ai_inserts'::jsonb, false) IS NULL,
  pg_temp.writes_that_got_through(:'ai_sweep'::jsonb, :'ai_inserts'::jsonb, false));
SELECT pg_temp.check('no header: bump_receipt_import_rate() refuses a connected app',
  :'ai_bump' = '42501 Connected apps cannot import receipts.', :'ai_bump');
SELECT pg_temp.check('no header: bump_ai_receipt_rate() refuses a connected app too',
  :'ai_ai_bump' = '42501 Only the mcp function counts AI receipts.', :'ai_ai_bump');
SELECT pg_temp.check('no header: pay_bill() and skip_bill() find no bill',
  public.pay_bill(:'bill', current_date, NULL, 3000) ->> 'status' = 'changed'
  AND public.skip_bill(:'bill', current_date, NULL) ->> 'status' = 'changed');
SELECT pg_temp.try('SELECT public.undo_bill_entry(gen_random_uuid())') AS ai_undo \gset
SELECT pg_temp.check('no header: undo_bill_entry() refuses a connected app',
  :'ai_undo' = '42501 Connected apps cannot undo a payment.', :'ai_undo');

SELECT pg_temp.become('the admin through a connected app, wrong header', :'admin', 'test-client', 'not-the-secret');
SELECT pg_temp.visible() AS ai_wrong_visible,
       pg_temp.write_sweep() AS ai_wrong_sweep,
       pg_temp.inserts() AS ai_wrong_inserts
\gset
SELECT pg_temp.check('a wrong header: every table and view reads zero rows',
  NOT EXISTS (SELECT 1 FROM jsonb_each_text(:'ai_wrong_visible'::jsonb) v WHERE v.value::bigint > 0),
  (SELECT string_agg(v.key || '=' || v.value, ', ') FROM jsonb_each_text(:'ai_wrong_visible'::jsonb) v WHERE v.value::bigint > 0));
SELECT pg_temp.check('a wrong header: no write gets through',
  pg_temp.writes_that_got_through(:'ai_wrong_sweep'::jsonb, :'ai_wrong_inserts'::jsonb, false) IS NULL,
  pg_temp.writes_that_got_through(:'ai_wrong_sweep'::jsonb, :'ai_wrong_inserts'::jsonb, false));

-- ===========================================================================
-- 6. A connected app's token with mcp's header
-- ===========================================================================
\echo ''
\echo '=== 6. A connected app with the header (mcp) ==='

SELECT pg_temp.become('the admin through mcp', :'admin', 'test-client', pg_temp.id('secret'));
SELECT pg_temp.check('auth.uid() is the admin', auth.uid()::text = :'admin');
SELECT pg_temp.visible() AS mcp_visible,
       pg_temp.write_sweep() AS mcp_sweep,
       pg_temp.inserts() AS mcp_inserts,
       pg_temp.try('SELECT public.bump_receipt_import_rate()') AS mcp_bump
\gset

-- What the admin's own session reads, minus the deny list and
-- google_connections_safe.
SELECT (SELECT jsonb_object_agg(v.key, CASE
          WHEN (v.key = ANY (pg_temp.deny_list()) OR v.key = 'google_connections_safe') AND v.value::bigint > 0 THEN 0
          ELSE v.value::bigint
        END)
        FROM jsonb_each_text(:'admin_visible'::jsonb) v) AS mcp_expected
\gset
SELECT pg_temp.check('with the header: every table and view reads what the admin''s own session reads, minus the deny list',
  :'mcp_visible'::jsonb = :'mcp_expected'::jsonb,
  pg_temp.diff(:'mcp_visible'::jsonb, :'mcp_expected'::jsonb));
SELECT pg_temp.check('with the header: the deny-list tables and google_connections_safe stay empty, even for an admin',
  NOT EXISTS (
    SELECT 1 FROM jsonb_each_text(:'mcp_visible'::jsonb) v
    WHERE (v.key = ANY (pg_temp.deny_list()) OR v.key = 'google_connections_safe') AND v.value::bigint > 0
  ));
SELECT pg_temp.check('with the header: another family''s expenses and events stay invisible',
  (SELECT count(*) FROM public.expenses WHERE family_id::text = pg_temp.id('other_fam')) = 0
  AND (SELECT count(*) FROM public.events WHERE family_id::text = pg_temp.id('other_fam')) = 0);
-- 20261220134827_connected_app_writes.sql,
-- 20261223173542_connected_app_more_writes.sql and
-- 20261224184545_connected_app_bills_and_incomes.sql open INSERT and UPDATE
-- with the header on the write set, and nowhere else: INSERT on incomes and
-- UPDATE on incomes, families or activities stay refused, and no DELETE touches
-- a row.
SELECT pg_temp.check('with the header: outside the write set no UPDATE or DELETE touches a row, and INSERT fails on "Connected apps: inserts"',
  pg_temp.writes_that_got_through(:'mcp_sweep'::jsonb, :'mcp_inserts'::jsonb, true, pg_temp.write_set()) IS NULL,
  pg_temp.writes_that_got_through(:'mcp_sweep'::jsonb, :'mcp_inserts'::jsonb, true, pg_temp.write_set()));
SELECT pg_temp.check('with the header: every INSERT of the write set inserts its row',
  NOT EXISTS (
    SELECT 1 FROM jsonb_each_text(:'mcp_inserts'::jsonb) i
    WHERE i.key || ' insert' = ANY (pg_temp.write_set()) AND i.value <> 'rows 1'
  ),
  (SELECT string_agg(i.key || ': ' || i.value, '; ' ORDER BY i.key) FROM jsonb_each_text(:'mcp_inserts'::jsonb) i
   WHERE i.key || ' insert' = ANY (pg_temp.write_set()) AND i.value <> 'rows 1'));
SELECT pg_temp.check('with the header: UPDATE reaches the family''s rows in every table of the write set',
  NOT EXISTS (
    SELECT 1 FROM jsonb_each(:'mcp_sweep'::jsonb) t
    WHERE t.key || ' update' = ANY (pg_temp.write_set())
      -- The fixtures hold no termin change; section 10 updates one.
      AND t.key <> 'activity_overrides'
      AND t.value ->> 'update' !~ '^rows [1-9]'
  ),
  (SELECT string_agg(t.key || ': ' || (t.value ->> 'update'), '; ' ORDER BY t.key)
   FROM jsonb_each(:'mcp_sweep'::jsonb) t
   WHERE t.key || ' update' = ANY (pg_temp.write_set()) AND t.value ->> 'update' !~ '^rows [1-9]'));
SELECT pg_temp.check('with the header: bump_receipt_import_rate() still refuses',
  :'mcp_bump' = '42501 Connected apps cannot import receipts.', :'mcp_bump');

-- ===========================================================================
-- 7. An app session never reads Vault
-- ===========================================================================
\echo ''
\echo '=== 7. EXPLAIN (ANALYZE): who runs the Vault read ==='

SELECT pg_temp.become('the admin, app session', :'admin');
SELECT pg_temp.initplan_loops('SELECT * FROM public.expenses', 'is_mcp_request') AS app_mcp_loops,
       pg_temp.initplan_loops('SELECT * FROM public.expenses', 'is_oauth_client') AS app_ai_loops
\gset
SELECT pg_temp.check('app session, SELECT on expenses: the is_mcp_request InitPlan is never executed',
  cardinality(:'app_mcp_loops'::bigint[]) > 0 AND 0 = ALL (:'app_mcp_loops'::bigint[]), :'app_mcp_loops');
SELECT pg_temp.check('app session, SELECT on expenses: the is_oauth_client InitPlan runs once',
  cardinality(:'app_ai_loops'::bigint[]) > 0 AND 1 = ALL (:'app_ai_loops'::bigint[]), :'app_ai_loops');

SELECT pg_temp.become('the kid', :'kid_user', NULL, NULL, true);
SELECT pg_temp.initplan_loops('SELECT * FROM public.tasks', 'is_mcp_request') AS kid_mcp_loops \gset
SELECT pg_temp.check('kid session, SELECT on tasks: the is_mcp_request InitPlan is never executed',
  cardinality(:'kid_mcp_loops'::bigint[]) > 0 AND 0 = ALL (:'kid_mcp_loops'::bigint[]), :'kid_mcp_loops');

SELECT pg_temp.become('the admin through mcp', :'admin', 'test-client', pg_temp.id('secret'));
SELECT pg_temp.initplan_loops('SELECT * FROM public.expenses', 'is_mcp_request') AS mcp_mcp_loops \gset
SELECT pg_temp.check('through mcp, the same query does run it, so the check above is not vacuous',
  1 = ANY (:'mcp_mcp_loops'::bigint[]), :'mcp_mcp_loops');

-- ===========================================================================
-- 8. SECURITY DEFINER functions
-- ===========================================================================
\echo ''
\echo '=== 8. SECURITY DEFINER functions ==='

RESET ROLE;

SELECT pg_temp.check('neither authenticated nor anon can run purge_expired_completed_tasks(), postgres (pg_cron) can',
  NOT has_function_privilege('authenticated', 'public.purge_expired_completed_tasks()', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.purge_expired_completed_tasks()', 'EXECUTE')
  AND has_function_privilege('postgres', 'public.purge_expired_completed_tasks()', 'EXECUTE'));

-- Every definer function in public that authenticated can run, as reviewed in
-- plan 019 (section 4). Each one refuses public.is_oauth_client() first
-- thing, as bump_receipt_import_rate does, or the maintainer reviews it and
-- adds it to the reviewed list in connected_apps_catalog.sql. Either way its
-- name goes here, and a new one fails this check until it is. The two lists
-- differ on purpose: this one holds every such function,
-- bump_receipt_import_rate included; the catalog's holds only the reviewed
-- ones that do not refuse, and bump_ai_receipt_rate, which runs for a connected
-- app alone.
WITH actual AS (
  SELECT p.proname::text AS name
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.prokind = 'f' AND p.prosecdef
    AND p.prorettype <> 'trigger'::regtype
    AND has_function_privilege('authenticated', p.oid, 'EXECUTE')
),
expected (name) AS (
  SELECT unnest(ARRAY[
    'audit_actor_id', 'auth_user_family_id', 'bump_ai_receipt_rate',
    'bump_receipt_import_rate',
    'is_family_admin', 'kid_complete_task', 'kid_family_id', 'kid_profile_id',
    'kid_set_theme', 'profile_has_login'
  ])
)
SELECT pg_temp.check('the SECURITY DEFINER functions authenticated can run are the ones plan 019 reviewed',
  NOT EXISTS (SELECT name FROM actual EXCEPT SELECT name FROM expected)
  AND NOT EXISTS (SELECT name FROM expected EXCEPT SELECT name FROM actual),
  'new: ' || coalesce((SELECT string_agg(name, ', ') FROM (SELECT name FROM actual EXCEPT SELECT name FROM expected) d), 'none')
  || '; gone: ' || coalesce((SELECT string_agg(name, ', ') FROM (SELECT name FROM expected EXCEPT SELECT name FROM actual) d), 'none'));

-- ===========================================================================
-- 9. The family switch (PR 2, 20261220122211_connected_apps_switch.sql)
-- ===========================================================================
\echo ''
\echo '=== 9. The family switch for connected apps ==='

RESET ROLE;

SELECT pg_temp.check('families.connected_apps_enabled is NOT NULL and defaults to false',
  coalesce((
    SELECT a.attnotnull AND pg_get_expr(d.adbin, d.adrelid) = 'false'
    FROM pg_attribute a
    JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = 'public.families'::regclass
      AND a.attname = 'connected_apps_enabled'
      AND NOT a.attisdropped
  ), false));
SELECT pg_temp.check('a family made without it starts with connected apps off',
  (SELECT NOT connected_apps_enabled FROM public.families WHERE id::text = pg_temp.id('other_fam')));

-- The fixture's member may be a second admin; this check needs one who is not.
-- Done as postgres, with the last session's claims cleared first.
SELECT set_config('request.jwt.claims', '{}', true) IS NOT NULL
       AND set_config('request.headers', '{}', true) IS NOT NULL AS claims_cleared
\gset
UPDATE profiles SET is_admin = false WHERE id = :'member';

SELECT format('UPDATE public.families SET connected_apps_enabled = NOT connected_apps_enabled WHERE id = %L',
              pg_temp.id('fam')) AS flip_switch
\gset

SET LOCAL ROLE authenticated;

SELECT pg_temp.become('the member, app session', :'member');
SELECT pg_temp.check('auth.uid() is the member', auth.uid()::text = :'member');
SELECT pg_temp.try(:'flip_switch') AS member_flip \gset
SELECT pg_temp.check('a member who is not an admin cannot change it',
  :'member_flip' = 'rows 0' OR :'member_flip' NOT LIKE 'rows %', :'member_flip');

SELECT pg_temp.become('the admin through mcp', :'admin', 'test-client', pg_temp.id('secret'));
SELECT pg_temp.check('auth.uid() is the admin', auth.uid()::text = :'admin');
SELECT pg_temp.try(:'flip_switch') AS mcp_flip \gset
SELECT pg_temp.check('an admin''s connected app cannot change it, even with the header',
  :'mcp_flip' = 'rows 0' OR :'mcp_flip' NOT LIKE 'rows %', :'mcp_flip');

SELECT pg_temp.become('the admin, app session', :'admin');
SELECT pg_temp.try(:'flip_switch') AS admin_flip \gset
SELECT pg_temp.check('the admin''s own session can change it, so the two checks above are not vacuous',
  :'admin_flip' = 'rows 1', :'admin_flip');

-- ===========================================================================
-- 10. Writes through mcp, and the connected-app mark (PR 3,
--     20261220134827_connected_app_writes.sql)
-- ===========================================================================
-- The member writes the way mcp's write tools do (plan 019, 7.3), each write
-- kept so the next one and the history can be checked; the admin edits in
-- the app. NULLs are coalesced to '<null>' before \gset, which would leave a
-- NULL column's variable unset.
\echo ''
\echo '=== 10. Writes through mcp and the connected-app mark ==='

SET LOCAL ROLE authenticated;

SELECT pg_temp.become('the member through mcp', :'member', 'test-client', pg_temp.id('secret'));
SELECT pg_temp.check('auth.uid() is the member', auth.uid()::text = :'member');
SELECT pg_temp.check('before: the member is not the list''s last editor, so the bump check below is not vacuous',
  (SELECT updated_by_id IS DISTINCT FROM :'member'::uuid FROM public.lists WHERE id = :'list'));

-- add_event: the event, then its participants.
INSERT INTO public.events (family_id, name, date, start_time, end_time)
VALUES (:'fam', 'Connected apps check, added', current_date + 7, '18:00', '19:00')
RETURNING id AS ai_event,
          coalesce(created_by_id::text, '<null>') AS ai_event_created_by,
          coalesce(updated_by_id::text, '<null>') AS ai_event_updated_by
\gset
INSERT INTO public.event_participants (event_id, family_id, person_id)
VALUES (:'ai_event', :'fam', :'kid_profile');
SELECT pg_temp.check('add_event: an event added through mcp has the member as its author',
  :'ai_event_created_by' = :'member' AND :'ai_event_updated_by' = :'member',
  :'ai_event_created_by' || ', ' || :'ai_event_updated_by');

-- add_tasks: one into the family list, one into the Inbox private to the
-- member, each with its assignee.
INSERT INTO public.tasks (list_id, name, sort_order)
VALUES (:'list', 'Connected apps check, added', 1)
RETURNING id AS ai_task \gset
INSERT INTO public.task_assignees (task_id, family_id, person_id)
VALUES (:'ai_task', :'fam', :'kid_profile');
SELECT pg_temp.check('add_tasks: a task added to a list through mcp bumps that list',
  (SELECT updated_by_id::text FROM public.lists WHERE id = :'list') = :'member');

INSERT INTO public.tasks (name, scope, sort_order)
VALUES ('Connected apps check, Inbox', 'personal', 1)
RETURNING id AS ai_inbox_task,
          coalesce(family_id::text, '<null>') AS ai_inbox_family,
          coalesce(owner_id::text, '<null>') AS ai_inbox_owner
\gset
INSERT INTO public.task_assignees (task_id, family_id, person_id)
VALUES (:'ai_inbox_task', :'fam', :'member');
SELECT pg_temp.check('add_tasks: an Inbox task added through mcp gets the member''s family and the member as its owner',
  :'ai_inbox_family' = :'fam' AND :'ai_inbox_owner' = :'member',
  :'ai_inbox_family' || ', ' || :'ai_inbox_owner');

-- add_expense: a foreign amount, converted and frozen.
WITH added AS (
  INSERT INTO public.expenses (family_id, amount, spent_on, source, currency, original_amount, exchange_rate)
  VALUES (:'fam', 11730.4, current_date, 'manual', 'EUR', 100, 117.304)
  RETURNING created_by_id
)
SELECT pg_temp.check('add_expense: an expense added through mcp has the member as its author',
  count(*) = 1 AND bool_and(created_by_id::text = :'member'))
FROM added;

-- move_event, cancel_event, restore_event.
WITH moved AS (
  UPDATE public.events
  SET date = date + 1, start_time = '18:30', end_time = '19:30',
      reschedule_reason = 'Connected apps check'
  WHERE id = :'ai_event'
  RETURNING updated_by_id
)
SELECT pg_temp.check('move_event: an event moves through mcp, with its reason',
  count(*) = 1 AND bool_and(updated_by_id::text = :'member'))
FROM moved;
WITH canceled AS (
  UPDATE public.events SET canceled_at = now(), cancel_reason = 'Connected apps check'
  WHERE id = :'ai_event'
  RETURNING 1
)
SELECT pg_temp.check('cancel_event: an event is cancelled through mcp', count(*) = 1) FROM canceled;
WITH restored AS (
  UPDATE public.events SET canceled_at = NULL, cancel_reason = NULL
  WHERE id = :'ai_event'
  RETURNING 1
)
SELECT pg_temp.check('restore_event: a cancelled event comes back through mcp', count(*) = 1) FROM restored;

-- cancel_termin, then move_termin over it: the upsert useUpsertActivityOverride
-- makes, twice on one termin. The first also tries to set the mark by hand.
INSERT INTO public.activity_overrides
  (schedule_id, person_id, family_id, date, action, override_start_time, override_end_time, override_date, note, via_client_id)
VALUES (:'schedule', :'kid_profile', :'fam', current_date + 7, 'cancel', NULL, NULL, NULL, 'Connected apps check', 'not-a-real-client')
ON CONFLICT (schedule_id, date, person_id) DO UPDATE SET
  schedule_id = EXCLUDED.schedule_id, person_id = EXCLUDED.person_id, family_id = EXCLUDED.family_id,
  date = EXCLUDED.date, action = EXCLUDED.action, override_start_time = EXCLUDED.override_start_time,
  override_end_time = EXCLUDED.override_end_time, override_date = EXCLUDED.override_date, note = EXCLUDED.note
RETURNING id AS ai_override,
          coalesce(via_client_id, '<null>') AS ai_override_mark,
          coalesce(created_by_id::text, '<null>') AS ai_override_created_by,
          coalesce(updated_by_id::text, '<null>') AS ai_override_updated_by
\gset
SELECT pg_temp.check('cancel_termin: the termin change carries the connected app''s mark from the token and the member as its author',
  :'ai_override_mark' = 'test-client'
  AND :'ai_override_created_by' = :'member' AND :'ai_override_updated_by' = :'member',
  :'ai_override_mark' || ', ' || :'ai_override_created_by' || ', ' || :'ai_override_updated_by');

INSERT INTO public.activity_overrides
  (schedule_id, person_id, family_id, date, action, override_start_time, override_end_time, override_date, note)
VALUES (:'schedule', :'kid_profile', :'fam', current_date + 7, 'reschedule', '18:00', '19:00', current_date + 8, NULL)
ON CONFLICT (schedule_id, date, person_id) DO UPDATE SET
  schedule_id = EXCLUDED.schedule_id, person_id = EXCLUDED.person_id, family_id = EXCLUDED.family_id,
  date = EXCLUDED.date, action = EXCLUDED.action, override_start_time = EXCLUDED.override_start_time,
  override_end_time = EXCLUDED.override_end_time, override_date = EXCLUDED.override_date, note = EXCLUDED.note
RETURNING id AS ai_override_again, action AS ai_override_action,
          coalesce(via_client_id, '<null>') AS ai_override_again_mark
\gset
SELECT pg_temp.check('move_termin: a second change of the same termin updates its one row, and a cancel becomes a move',
  :'ai_override_again' = :'ai_override' AND :'ai_override_action' = 'reschedule'
  AND :'ai_override_again_mark' = 'test-client'
  AND (SELECT count(*) FROM public.activity_overrides
       WHERE schedule_id = :'schedule' AND person_id = :'kid_profile' AND date = current_date + 7) = 1,
  :'ai_override_action' || ', ' || :'ai_override_again_mark');

-- The admin edits the same termin in the app, and tries to keep the mark.
SELECT pg_temp.become('the admin, app session', :'admin');
UPDATE public.activity_overrides SET note = 'Changed in the app', via_client_id = 'test-client'
WHERE id = :'ai_override'
RETURNING coalesce(via_client_id, '<null>') AS app_override_mark,
          coalesce(created_by_id::text, '<null>') AS app_override_created_by,
          coalesce(updated_by_id::text, '<null>') AS app_override_updated_by
\gset
SELECT pg_temp.check('an app edit of the termin change clears the mark and names the admin as the last editor',
  :'app_override_mark' = '<null>'
  AND :'app_override_created_by' = :'member' AND :'app_override_updated_by' = :'admin',
  :'app_override_mark' || ', ' || :'app_override_created_by' || ', ' || :'app_override_updated_by');

-- An app edit of the event the member added through mcp, for the history.
UPDATE public.events SET notes = 'Changed in the app' WHERE id = :'ai_event';

-- An app session never runs the Vault read on a write either: the header
-- exception sits behind `NOT is_oauth_client()` in the write set's policies.
SAVEPOINT app_write_plans;
SELECT pg_temp.initplan_loops(
         format('INSERT INTO public.events (family_id, name, date) VALUES (%L, %L, current_date)',
                pg_temp.id('fam'), 'Connected apps check, plan'),
         'is_mcp_request') AS app_insert_mcp_loops,
       pg_temp.initplan_loops(
         format('UPDATE public.events SET name = name WHERE id = %L', pg_temp.id('event')),
         'is_mcp_request') AS app_update_mcp_loops
\gset
ROLLBACK TO SAVEPOINT app_write_plans;
SELECT pg_temp.check('app session, INSERT into events: the is_mcp_request InitPlan is never executed',
  cardinality(:'app_insert_mcp_loops'::bigint[]) > 0 AND 0 = ALL (:'app_insert_mcp_loops'::bigint[]),
  :'app_insert_mcp_loops');
SELECT pg_temp.check('app session, UPDATE of events: the is_mcp_request InitPlan is never executed',
  cardinality(:'app_update_mcp_loops'::bigint[]) > 0 AND 0 = ALL (:'app_update_mcp_loops'::bigint[]),
  :'app_update_mcp_loops');

SELECT pg_temp.become('the member through mcp', :'member', 'test-client', pg_temp.id('secret'));
SAVEPOINT mcp_write_plans;
SELECT pg_temp.initplan_loops(
         format('INSERT INTO public.events (family_id, name, date) VALUES (%L, %L, current_date)',
                pg_temp.id('fam'), 'Connected apps check, plan'),
         'is_mcp_request') AS mcp_insert_mcp_loops
\gset
ROLLBACK TO SAVEPOINT mcp_write_plans;
SELECT pg_temp.check('through mcp, the same INSERT does run it, so the check above is not vacuous',
  1 = ANY (:'mcp_insert_mcp_loops'::bigint[]), :'mcp_insert_mcp_loops');

-- The history, read as postgres.
RESET ROLE;

SELECT pg_temp.check('the history of the event added through mcp marks the connected app',
  (SELECT via_client_id FROM public.audit_log
   WHERE entity_type = 'events' AND entity_id = :'ai_event' AND action = 'create') = 'test-client');
SELECT pg_temp.check('the history of the move records reschedule_reason and the new date, marked with the connected app',
  EXISTS (
    SELECT 1 FROM public.audit_log
    WHERE entity_type = 'events' AND entity_id = :'ai_event' AND action = 'update'
      AND changes ? 'reschedule_reason' AND changes ? 'date' AND via_client_id = 'test-client'
  ));
SELECT pg_temp.check('the history of the task and the expense added through mcp marks the connected app',
  (SELECT via_client_id FROM public.audit_log
   WHERE entity_type = 'tasks' AND entity_id = :'ai_task' AND action = 'create') = 'test-client'
  AND EXISTS (
    SELECT 1 FROM public.audit_log
    WHERE entity_type = 'expenses' AND action = 'create' AND family_id = :'fam'
      AND actor_id = :'member' AND via_client_id = 'test-client'
  ));
SELECT pg_temp.check('the history of the app edit has no mark',
  EXISTS (
    SELECT 1 FROM public.audit_log
    WHERE entity_type = 'events' AND entity_id = :'ai_event' AND action = 'update'
      AND changes ? 'notes' AND actor_id = :'admin' AND via_client_id IS NULL
  ));

-- ===========================================================================
-- 11. Lists, ticks, corrections, bills and receipts through mcp
--     (20261223173542_connected_app_more_writes.sql)
-- ===========================================================================
-- The writes of plan 019's 7.5 tools, by the member, each kept like the ones
-- in section 10.
\echo ''
\echo '=== 11. Lists, ticks, corrections, bills and receipts through mcp ==='

SET LOCAL ROLE authenticated;

SELECT pg_temp.become('the member through mcp', :'member', 'test-client', pg_temp.id('secret'));
SELECT pg_temp.check('auth.uid() is the member', auth.uid()::text = :'member');

-- create_list.
INSERT INTO public.lists (family_id, owner_id, name, scope, sort_order)
VALUES (:'fam', :'member', 'Connected apps check, made', 'personal', 99)
RETURNING id AS ai_list, coalesce(owner_id::text, '<null>') AS ai_list_owner \gset
SELECT pg_temp.check('create_list: a list made through mcp is the member''s own', :'ai_list_owner' = :'member');

-- add_tasks with no list: the policies follow the task's own scope and owner.
INSERT INTO public.tasks (family_id, name, scope) VALUES (:'fam', 'Connected apps check, no list', 'personal')
RETURNING owner_id::text AS inbox_owner, list_id IS NULL AS inbox_listless \gset
SELECT pg_temp.check('add_tasks: a private task in no list is made through mcp, owned by the member',
  :'inbox_listless'::boolean AND :'inbox_owner' = :'member', :'inbox_owner');

-- complete_tasks, change_task: the tick and the change bump the list.
WITH ticked AS (
  UPDATE public.tasks SET is_completed = true, completed_at = now(), completed_by_person_id = :'member'
  WHERE id = :'task' AND NOT is_completed
  RETURNING 1
)
SELECT pg_temp.check('complete_tasks: a task is ticked through mcp', count(*) = 1) FROM ticked;
WITH changed AS (
  UPDATE public.tasks SET is_completed = false, completed_at = NULL, completed_by_person_id = NULL,
                          name = 'Connected apps check, renamed', due_date = current_date + 3
  WHERE id = :'task'
  RETURNING name, due_date
)
SELECT pg_temp.check('reopen_task, change_task: it opens again with a new title and date',
  count(*) = 1 AND bool_and(name = 'Connected apps check, renamed' AND due_date = current_date + 3))
FROM changed;

-- complete_tasks on a repeat, then skip_task_repeat on the same one: the upsert
-- useUpsertOccurrenceOverride makes, on its one row.
INSERT INTO public.task_occurrences (task_id, family_id, occurrence_date, person_id, status, completed_at, completed_by_person_id)
VALUES (:'repeating_task', :'fam', current_date, NULL, 'done', now(), :'member')
ON CONFLICT (task_id, occurrence_date, person_id) DO UPDATE SET
  status = EXCLUDED.status, completed_at = EXCLUDED.completed_at, completed_by_person_id = EXCLUDED.completed_by_person_id;
INSERT INTO public.task_occurrences (task_id, family_id, occurrence_date, person_id, status, completed_at, completed_by_person_id)
VALUES (:'repeating_task', :'fam', current_date, NULL, 'skipped', NULL, NULL)
ON CONFLICT (task_id, occurrence_date, person_id) DO UPDATE SET
  status = EXCLUDED.status, completed_at = EXCLUDED.completed_at, completed_by_person_id = EXCLUDED.completed_by_person_id;
SELECT pg_temp.check('a repeat is ticked, then skipped, through mcp, on one row by the member',
  count(*) = 1 AND bool_and(status = 'skipped' AND acted_by_person_id::text = :'member'))
FROM public.task_occurrences WHERE task_id = :'repeating_task' AND occurrence_date = current_date;

-- change_expense.
WITH corrected AS (
  UPDATE public.expenses SET amount = 230 WHERE id = :'expense' RETURNING amount
)
SELECT pg_temp.check('change_expense: an expense is corrected through mcp', count(*) = 1 AND bool_and(amount = 230))
FROM corrected;

-- mark_payment_paid, through pay_bill().
SELECT pg_temp.check('pay_bill() refuses to move a bill back in time',
  pg_temp.try(format('SELECT public.pay_bill(%L, current_date, current_date, 3000)', pg_temp.id('bill')))
    LIKE '22023 pay_bill: the next due date must be after %');
SELECT public.pay_bill(:'bill', current_date, (current_date + interval '1 month')::date, 3000) ->> 'status' AS paid,
       public.pay_bill(:'bill', current_date, (current_date + interval '1 month')::date, 3000) ->> 'status' AS paid_again
\gset
SELECT pg_temp.check('mark_payment_paid: the bill is paid once, and the same call again pays nothing',
  :'paid' = 'paid' AND :'paid_again' = 'changed'
  AND (SELECT count(*) FROM public.payment_history WHERE payment_id = :'bill') = 1,
  :'paid' || ', ' || :'paid_again');
SELECT pg_temp.check('mark_payment_paid: the bill waits on its next due date',
  (SELECT due_date = (current_date + interval '1 month')::date AND NOT is_paid AND paid_date IS NULL
   FROM public.payments WHERE id = :'bill'));
SELECT pg_temp.check('pay_bill() with no due date pays nothing',
  public.pay_bill(:'bill', NULL, NULL, 3000) ->> 'status' = 'changed');
SELECT pg_temp.check('mark_payment_paid: the paid instalment has one expense, on its due date',
  (SELECT count(*) = 1 AND bool_and(amount = 3000 AND spent_on = current_date AND source = 'payment')
   FROM public.expenses WHERE payment_id = :'bill'));

-- A moved instalment is booked on the day it was moved to; a cancelled one and
-- a paused bill are not paid at all; the last instalment closes the bill on the
-- day it was booked on; a one-time bill takes the amount really paid.
RESET ROLE;
INSERT INTO payment_overrides (payment_id, family_id, occurrence_date, action, override_date)
SELECT id, family_id, due_date, 'reschedule', due_date + 4 FROM payments WHERE id = :'bill';
INSERT INTO payments (family_id, name, amount, due_date, is_recurring, recurrence_period, remaining_occurrences)
VALUES (:'fam', 'Connected apps check, last instalment', 500, current_date, true, 'limited', 1)
RETURNING id AS last_bill \gset
INSERT INTO payment_overrides (payment_id, family_id, occurrence_date, action, override_date)
VALUES (:'last_bill', :'fam', current_date, 'reschedule', current_date + 2);
INSERT INTO payments (family_id, name, amount, due_date)
VALUES (:'fam', 'Connected apps check, one-time', 500, current_date)
RETURNING id AS one_time_bill \gset
INSERT INTO payments (family_id, name, amount, currency, original_amount, exchange_rate, due_date)
VALUES (:'fam', 'Connected apps check, one-time in euros', 11730, 'EUR', 100, 117.3, current_date)
RETURNING id AS euro_bill \gset
INSERT INTO payments (family_id, name, amount, due_date, is_paused)
VALUES (:'fam', 'Connected apps check, paused', 500, current_date, true)
RETURNING id AS paused_bill \gset
INSERT INTO payments (family_id, name, amount, due_date)
VALUES (:'fam', 'Connected apps check, cancelled', 500, current_date)
RETURNING id AS cancelled_bill \gset
INSERT INTO payment_overrides (payment_id, family_id, occurrence_date, action)
VALUES (:'cancelled_bill', :'fam', current_date, 'cancel');
SET LOCAL ROLE authenticated;
SELECT pg_temp.become('the member through mcp', :'member', 'test-client', pg_temp.id('secret'));
SELECT public.pay_bill(:'bill', (current_date + interval '1 month')::date, (current_date + interval '2 months')::date,
                       11730.4, 'EUR', 100, 117.304) ->> 'status' AS paid_moved,
       public.pay_bill(:'last_bill', current_date, NULL, 500) AS paid_last,
       public.pay_bill(:'one_time_bill', current_date, NULL, 650) ->> 'status' AS paid_one_time,
       public.pay_bill(:'one_time_bill', current_date, NULL, 650) ->> 'status' AS paid_closed,
       public.pay_bill(:'euro_bill', current_date, NULL, 10566, 'EUR', 90, 117.4) ->> 'status' AS paid_euro,
       public.pay_bill(:'paused_bill', current_date, NULL, 500) ->> 'status' AS paid_paused,
       public.pay_bill(:'cancelled_bill', current_date, NULL, 500) ->> 'status' AS paid_cancelled
\gset
SELECT pg_temp.check('pay_bill() pays a moved instalment, and leaves a paused bill and a cancelled instalment alone',
  :'paid_moved' = 'paid' AND :'paid_paused' = 'changed' AND :'paid_cancelled' = 'changed',
  concat_ws(', ', :'paid_moved', :'paid_paused', :'paid_cancelled'));
SELECT pg_temp.check('the moved instalment''s expense has the day it was moved to, and its own currency and rate',
  (SELECT count(*) = 1 FROM public.expenses
   WHERE payment_id = :'bill' AND spent_on = (current_date + interval '1 month')::date + 4
     AND amount = 11730.4 AND currency = 'EUR' AND original_amount = 100 AND exchange_rate = 117.304));
SELECT pg_temp.check('a bill that repeats keeps its own amount, whatever was paid',
  (SELECT amount = 3000 AND currency = 'RSD' AND original_amount IS NULL FROM public.payments WHERE id = :'bill'));
SELECT pg_temp.check('a one-time bill takes the amount really paid',
  :'paid_one_time' = 'paid'
  AND (SELECT is_paid AND amount = 650 AND due_date = current_date FROM public.payments WHERE id = :'one_time_bill'));
SELECT pg_temp.check('a one-time bill in euros takes the paid amount in both currencies, with that day''s rate',
  :'paid_euro' = 'paid'
  AND (SELECT amount = 10566 AND currency = 'EUR' AND original_amount = 90 AND exchange_rate = 117.4
       FROM public.payments WHERE id = :'euro_bill'));
SELECT pg_temp.check('pay_bill() answers "changed" for a bill that is paid already',
  :'paid_closed' = 'changed', :'paid_closed');
-- The app finds a closed bill's entry by its paid_date (isClosedInHistory).
SELECT pg_temp.check('the last instalment closes the bill, on the day it was moved to',
  :'paid_last'::jsonb = jsonb_build_object('status', 'paid', 'due_date', current_date + 2)
  AND (SELECT p.is_paid AND p.remaining_occurrences = 0 AND p.due_date = current_date + 2
              AND h.due_date = p.due_date AND h.paid_date = p.paid_date
       FROM public.payments p JOIN public.payment_history h ON h.payment_id = p.id
       WHERE p.id = :'last_bill'), :'paid_last');

-- Only the app undoes: an AI app never deletes a row.
SELECT pg_temp.try(format('SELECT public.undo_bill_entry(%L)', h.id)) AS ai_undo
FROM public.payment_history h WHERE h.payment_id = :'last_bill' \gset
SELECT pg_temp.check('with the header too, undo_bill_entry() refuses a connected app',
  :'ai_undo' = '42501 Connected apps cannot undo a payment.', :'ai_undo');

-- The app undoes what an AI app paid. The row that moved an instalment is still
-- there and finds it by its own date, so the bill has to go back to that one, and
-- not to the day the payment was booked on, more than a month later here.
RESET ROLE;
SELECT (current_date + interval '1 month')::date AS second_due \gset
INSERT INTO payments (family_id, name, amount, due_date, due_anchor_day, is_recurring, recurrence_period, remaining_occurrences)
VALUES (:'fam', 'Connected apps check, two instalments', 500, current_date, extract(day FROM current_date), true, 'limited', 2)
RETURNING id AS two_bill \gset
INSERT INTO payment_overrides (payment_id, family_id, occurrence_date, action, override_date)
VALUES (:'two_bill', :'fam', :'second_due', 'reschedule', :'second_due'::date + 40);
SET LOCAL ROLE authenticated;
SELECT pg_temp.become('the member through mcp', :'member', 'test-client', pg_temp.id('secret'));
SELECT public.pay_bill(:'two_bill', current_date, :'second_due', 500) ->> 'status' AS paid_first \gset
-- now() stands still inside a transaction, and the entries need an order.
RESET ROLE;
UPDATE payment_history SET created_at = created_at - interval '1 day' WHERE payment_id = :'two_bill';
SET LOCAL ROLE authenticated;
SELECT public.pay_bill(:'two_bill', :'second_due', NULL, 500) ->> 'status' AS paid_second \gset
SELECT pg_temp.become('the member, app session', :'member');
SELECT public.undo_bill_entry(h.id) ->> 'status' AS undone_second
FROM public.payment_history h WHERE h.payment_id = :'two_bill' ORDER BY h.created_at DESC LIMIT 1 \gset
SELECT pg_temp.check('the app undoes an AI app''s payment of a moved last instalment: it waits on its own date, still moved',
  concat_ws(' ', :'paid_first', :'paid_second', :'undone_second') = 'paid paid undone'
  AND (SELECT NOT p.is_paid AND p.paid_date IS NULL AND p.remaining_occurrences = 1 AND p.due_date = :'second_due'
              AND o.override_date = :'second_due'::date + 40
       FROM public.payments p JOIN public.payment_overrides o ON o.payment_id = p.id AND o.occurrence_date = p.due_date
       WHERE p.id = :'two_bill'), concat_ws(' ', :'paid_first', :'paid_second', :'undone_second'));
SELECT public.undo_bill_entry(h.id) ->> 'status' AS undone_first
FROM public.payment_history h WHERE h.payment_id = :'two_bill' \gset
SELECT pg_temp.check('and then the payment before it: the bill is back where it started',
  :'undone_first' = 'undone'
  AND (SELECT NOT p.is_paid AND p.remaining_occurrences = 2 AND p.due_date = current_date
       FROM public.payments p WHERE p.id = :'two_bill'), :'undone_first');

-- The next instalment, moved to the day the one before it was booked on: the
-- trigger adds no second expense for one bill and day.
RESET ROLE;
INSERT INTO payment_overrides (payment_id, family_id, occurrence_date, action, override_date)
SELECT id, family_id, due_date, 'reschedule', (current_date + interval '1 month')::date + 4 FROM payments WHERE id = :'bill';
SET LOCAL ROLE authenticated;
SELECT pg_temp.become('the member through mcp', :'member', 'test-client', pg_temp.id('secret'));
SELECT public.pay_bill(:'bill', (current_date + interval '2 months')::date, (current_date + interval '3 months')::date,
                       3000) ->> 'status' AS paid_booked \gset
SELECT pg_temp.check('pay_bill() writes nothing when the bill already has an expense on that day',
  :'paid_booked' = 'booked'
  AND (SELECT count(*) FROM public.payment_history WHERE payment_id = :'bill') = 2
  AND (SELECT due_date = (current_date + interval '2 months')::date FROM public.payments WHERE id = :'bill'),
  :'paid_booked');

-- The expense triggers run with their owner's rights, so they have to look at
-- the family themselves: rows of the member's own that name another family's
-- bill must not read, block or delete that bill's expense.
RESET ROLE;
INSERT INTO payments (family_id, name, amount, due_date)
VALUES (:'other_fam', 'Connected apps check, another family''s bill', 500, current_date)
RETURNING id AS other_bill \gset
SET LOCAL ROLE authenticated;
SELECT pg_temp.become('the member, app session', :'member');
INSERT INTO public.payment_history (payment_id, family_id, amount, due_date, paid_date)
VALUES (:'other_bill', :'fam', 500, current_date, now())
RETURNING id AS foreign_history \gset
SELECT pg_temp.check('a history row that names another family''s bill makes no expense',
  NOT EXISTS (SELECT 1 FROM public.expenses WHERE payment_id = :'other_bill'));
INSERT INTO public.expenses (family_id, amount, spent_on, source, payment_id, payment_due_date)
VALUES (:'fam', 1, current_date, 'payment', :'other_bill', current_date);
RESET ROLE;
INSERT INTO payment_history (payment_id, family_id, amount, due_date, paid_date)
VALUES (:'other_bill', :'other_fam', 500, current_date, now());
SELECT pg_temp.check('an expense that names another family''s bill does not keep that bill''s own from being made',
  EXISTS (SELECT 1 FROM expenses WHERE payment_id = :'other_bill' AND family_id = :'other_fam' AND amount = 500));
SET LOCAL ROLE authenticated;
SELECT pg_temp.become('the member, app session', :'member');
DELETE FROM public.payment_history WHERE id = :'foreign_history';
RESET ROLE;
SELECT pg_temp.check('undoing that history row takes only the member''s own expense',
  (SELECT count(*) = 1 AND bool_and(family_id = :'other_fam') FROM expenses WHERE payment_id = :'other_bill'));
SET LOCAL ROLE authenticated;
SELECT pg_temp.become('the member through mcp', :'member', 'test-client', pg_temp.id('secret'));

-- add_receipt, through save_receipt_expense().
SELECT public.save_receipt_expense(
  '{"receipt_url": "https://receipt.invalid/connected-apps-check-new", "merchant": "Connected apps check", "total_amount": 150, "issued_on": "2026-12-20"}',
  '{"amount": 150, "spent_on": "2026-12-20", "extras": []}',
  '[{"idx": 0, "name": "A", "quantity": 2, "unit_price": 50, "total": 100}, {"idx": 1, "name": "B", "quantity": 1, "unit_price": 50, "total": 50}]'
) AS saved \gset
SELECT pg_temp.check('add_receipt: a receipt is saved through mcp, and its expense holds every line',
  :'saved'::jsonb ->> 'status' = 'saved'
  AND (SELECT count(*) FROM public.receipt_items
       WHERE expense_id = (:'saved'::jsonb ->> 'expense_id')::uuid) = 2, :'saved');
SELECT pg_temp.check('add_receipt: the same receipt again is a duplicate',
  public.save_receipt_expense(
    '{"receipt_url": "https://receipt.invalid/connected-apps-check-new", "total_amount": 150, "issued_on": "2026-12-20"}',
    '{"amount": 150, "spent_on": "2026-12-20", "extras": []}'
  ) ->> 'status' = 'duplicate');
SELECT public.save_receipt_expense(
  '{"receipt_url": "https://receipt.invalid/connected-apps-check", "total_amount": 100, "issued_on": "2026-12-20"}',
  '{"amount": 100, "spent_on": "2026-12-20", "extras": []}'
) AS saved_again \gset
SELECT pg_temp.check('add_receipt: a stored receipt whose expenses were deleted is saved again, from its own lines',
  :'saved_again'::jsonb ->> 'status' = 'saved'
  AND (SELECT count(*) FROM public.receipt_items
       WHERE expense_id = (:'saved_again'::jsonb ->> 'expense_id')::uuid) = 1, :'saved_again');

SELECT pg_temp.check('bump_ai_receipt_rate() allows 20 receipts and refuses the 21st',
  (SELECT count(*) FROM (SELECT public.bump_ai_receipt_rate() AS ok FROM generate_series(1, 21)) b WHERE ok) = 20);

RESET ROLE;
SELECT pg_temp.check('the AI apps'' receipts do not use up the member''s own scans',
  (SELECT ai_calls = 21 AND calls = 0 FROM public.receipt_import_rate WHERE user_id = :'member'));
UPDATE receipt_import_rate SET ai_window_start = now() - interval '11 minutes' WHERE user_id = :'member';
SET LOCAL ROLE authenticated;
SELECT pg_temp.check('ten minutes later it allows them again', public.bump_ai_receipt_rate());

-- The history, read as postgres.
RESET ROLE;
SELECT pg_temp.check('the history marks the connected app on the list, the task, the expense, the bill and the receipt',
  (SELECT count(DISTINCT entity_type) FROM public.audit_log
   WHERE via_client_id = 'test-client' AND actor_id = :'member'
     AND ((entity_type = 'lists' AND entity_id = :'ai_list' AND action = 'create')
       OR (entity_type = 'tasks' AND entity_id = :'task' AND changes ? 'due_date')
       OR (entity_type = 'expenses' AND entity_id = :'expense' AND changes ? 'amount')
       OR (entity_type = 'payments' AND entity_id = :'last_bill' AND changes ? 'is_paid')
       OR (entity_type = 'receipts' AND action = 'create'))) = 5,
  (SELECT string_agg(DISTINCT entity_type || ' ' || action, ', ') FROM public.audit_log
   WHERE via_client_id = 'test-client' AND actor_id = :'member'));

-- ===========================================================================
-- 12. Bills added, moved and skipped, and incomes, through mcp
--     (20261224184545_connected_app_bills_and_incomes.sql)
-- ===========================================================================
-- The writes of plan 019's 7.7 tools, by the member, each kept like the ones in
-- sections 10 and 11.
\echo ''
\echo '=== 12. Bills added, moved and skipped, and incomes through mcp ==='

SET LOCAL ROLE authenticated;

SELECT pg_temp.become('the member through mcp', :'member', 'test-client', pg_temp.id('secret'));
SELECT pg_temp.check('auth.uid() is the member', auth.uid()::text = :'member');

-- add_payment: the bill, then whom it is for.
INSERT INTO public.payments (family_id, name, amount, due_date, due_anchor_day, is_recurring, recurrence_period, remaining_occurrences)
VALUES (:'fam', 'Connected apps check, added bill', 500, current_date, extract(day FROM current_date), true, 'limited', 3)
RETURNING id AS ai_bill, coalesce(created_by_id::text, '<null>') AS ai_bill_created_by \gset
INSERT INTO public.payment_participants (payment_id, family_id, person_id)
VALUES (:'ai_bill', :'fam', :'kid_profile');
SELECT pg_temp.check('add_payment: a bill added through mcp has the member as its author',
  :'ai_bill_created_by' = :'member', :'ai_bill_created_by');

-- move_payment, twice on one instalment, as useUpsertPaymentOverride writes it.
-- The first also tries to set the mark by hand.
INSERT INTO public.payment_overrides (payment_id, family_id, occurrence_date, action, override_date, reason, via_client_id)
VALUES (:'ai_bill', :'fam', current_date, 'reschedule', current_date + 3, 'Connected apps check', 'not-a-real-client')
ON CONFLICT (payment_id, occurrence_date) DO UPDATE SET
  action = EXCLUDED.action, override_date = EXCLUDED.override_date, reason = EXCLUDED.reason
RETURNING coalesce(via_client_id, '<null>') AS ai_first_move_mark \gset
SELECT pg_temp.check('move_payment: the mark comes from the token, never from the call',
  :'ai_first_move_mark' = 'test-client', :'ai_first_move_mark');
INSERT INTO public.payment_overrides (payment_id, family_id, occurrence_date, action, override_date, reason)
VALUES (:'ai_bill', :'fam', current_date, 'reschedule', current_date + 5, NULL)
ON CONFLICT (payment_id, occurrence_date) DO UPDATE SET
  action = EXCLUDED.action, override_date = EXCLUDED.override_date, reason = EXCLUDED.reason
RETURNING id AS ai_move, override_date = current_date + 5 AS ai_move_again,
          coalesce(via_client_id, '<null>') AS ai_move_mark,
          coalesce(created_by_id::text, '<null>') AS ai_move_created_by,
          coalesce(updated_by_id::text, '<null>') AS ai_move_updated_by
\gset
SELECT pg_temp.check('move_payment: a moved instalment carries the connected app''s mark from the token and the member as its author',
  :'ai_move_again'::boolean AND :'ai_move_mark' = 'test-client'
  AND :'ai_move_created_by' = :'member' AND :'ai_move_updated_by' = :'member',
  :'ai_move_mark' || ', ' || :'ai_move_created_by' || ', ' || :'ai_move_updated_by');

SELECT pg_temp.become('the admin, app session', :'admin');
UPDATE public.payment_overrides SET reason = 'Changed in the app', via_client_id = 'test-client'
WHERE id = :'ai_move'
RETURNING coalesce(via_client_id, '<null>') AS app_move_mark,
          coalesce(created_by_id::text, '<null>') AS app_move_created_by,
          coalesce(updated_by_id::text, '<null>') AS app_move_updated_by
\gset
SELECT pg_temp.check('an app edit of the moved instalment clears the mark and names the admin as the last editor',
  :'app_move_mark' = '<null>'
  AND :'app_move_created_by' = :'member' AND :'app_move_updated_by' = :'admin',
  :'app_move_mark' || ', ' || :'app_move_created_by' || ', ' || :'app_move_updated_by');

-- skip_payment on a bill that repeats, through skip_bill(): twice for the same
-- instalment, which was moved.
SELECT pg_temp.become('the member through mcp', :'member', 'test-client', pg_temp.id('secret'));
SELECT pg_temp.check('skip_bill() refuses to move a bill back in time',
  pg_temp.try(format('SELECT public.skip_bill(%L, current_date, current_date)', :'ai_bill'))
    LIKE '22023 skip_bill: the next due date must be after %');
SELECT (current_date + interval '1 month')::date AS next_due \gset
SELECT public.skip_bill(:'ai_bill', current_date, :'next_due', 'Connected apps check') ->> 'status' AS skipped,
       public.skip_bill(:'ai_bill', current_date, :'next_due', 'Connected apps check') ->> 'status' AS skipped_again
\gset
SELECT pg_temp.check('skip_payment: the instalment is skipped once, with its reason and no expense, and the bill moves on',
  :'skipped' = 'skipped' AND :'skipped_again' = 'changed'
  AND (SELECT count(*) = 1 AND bool_and(status = 'canceled' AND note = 'Connected apps check'
                                        AND due_date = current_date + 5 AND occurrence_date = current_date)
       FROM public.payment_history WHERE payment_id = :'ai_bill')
  AND NOT EXISTS (SELECT 1 FROM public.expenses WHERE payment_id = :'ai_bill')
  AND (SELECT due_date = :'next_due' AND NOT is_paid AND remaining_occurrences = 2
       FROM public.payments WHERE id = :'ai_bill'),
  :'skipped' || ', ' || :'skipped_again');
SELECT pg_temp.check('skip_payment: the row that moved the instalment stays',
  EXISTS (SELECT 1 FROM public.payment_overrides WHERE id = :'ai_move'));

-- The last instalment, moved: skipping it closes the bill on the day it was
-- moved to. The app undoes that, and the bill waits on its own date, still moved.
RESET ROLE;
INSERT INTO payments (family_id, name, amount, due_date, due_anchor_day, is_recurring, recurrence_period, remaining_occurrences)
VALUES (:'fam', 'Connected apps check, last to skip', 500, current_date, extract(day FROM current_date), true, 'limited', 1)
RETURNING id AS last_skip \gset
INSERT INTO payment_overrides (payment_id, family_id, occurrence_date, action, override_date)
VALUES (:'last_skip', :'fam', current_date, 'reschedule', current_date + 40);
SET LOCAL ROLE authenticated;
SELECT public.skip_bill(:'last_skip', current_date, NULL) ->> 'status' AS skipped_last \gset
SELECT pg_temp.check('skip_payment: a skipped last instalment closes the bill, on the day it was moved to',
  :'skipped_last' = 'skipped'
  AND (SELECT is_paid AND paid_date IS NULL AND remaining_occurrences = 0 AND due_date = current_date + 40
       FROM public.payments WHERE id = :'last_skip'), :'skipped_last');
SELECT pg_temp.become('the member, app session', :'member');
SELECT public.undo_bill_entry(h.id) ->> 'status' AS undone_skip
FROM public.payment_history h WHERE h.payment_id = :'last_skip' \gset
SELECT pg_temp.check('the app undoes that skip: the bill waits on its own date, still moved',
  :'undone_skip' = 'undone'
  AND (SELECT NOT p.is_paid AND p.remaining_occurrences = 1 AND p.due_date = current_date
              AND o.override_date = current_date + 40
       FROM public.payments p JOIN public.payment_overrides o ON o.payment_id = p.id AND o.occurrence_date = p.due_date
       WHERE p.id = :'last_skip'), :'undone_skip');

-- skip_payment on a one-time bill cancels it with a row of its own, and
-- skip_bill() leaves it, a paused bill and a cancelled instalment alone.
RESET ROLE;
INSERT INTO payments (family_id, name, amount, due_date, is_recurring, recurrence_period, is_paused)
VALUES (:'fam', 'Connected apps check, paused monthly', 500, current_date, true, 'monthly', true)
RETURNING id AS paused_monthly \gset
INSERT INTO payments (family_id, name, amount, due_date, is_recurring, recurrence_period)
VALUES (:'fam', 'Connected apps check, cancelled monthly', 500, current_date, true, 'monthly')
RETURNING id AS cancelled_monthly \gset
INSERT INTO payment_overrides (payment_id, family_id, occurrence_date, action)
VALUES (:'cancelled_monthly', :'fam', current_date, 'cancel');
SET LOCAL ROLE authenticated;
SELECT pg_temp.become('the member through mcp', :'member', 'test-client', pg_temp.id('secret'));
INSERT INTO public.payments (family_id, name, amount, due_date)
VALUES (:'fam', 'Connected apps check, to cancel', 500, current_date)
RETURNING id AS to_cancel \gset
INSERT INTO public.payment_overrides (payment_id, family_id, occurrence_date, action, reason)
VALUES (:'to_cancel', :'fam', current_date, 'cancel', 'Connected apps check')
RETURNING coalesce(via_client_id, '<null>') AS cancel_mark \gset
SELECT pg_temp.check('skip_payment: a one-time bill is cancelled through mcp, with the mark', :'cancel_mark' = 'test-client', :'cancel_mark');
SELECT concat_ws(', ',
  public.skip_bill(:'to_cancel', current_date, :'next_due') ->> 'status',
  public.skip_bill(:'paused_monthly', current_date, :'next_due') ->> 'status',
  public.skip_bill(:'cancelled_monthly', current_date, :'next_due') ->> 'status') AS not_skipped \gset
SELECT pg_temp.check('skip_bill() leaves a one-time, a paused and a cancelled bill alone',
  :'not_skipped' = 'changed, changed, changed', :'not_skipped');

-- confirm_income: one entry per regular income and month, so a second one fails.
INSERT INTO public.income_entries (family_id, income_id, person_id, name, amount, month, received_on, is_one_time)
VALUES (:'fam', :'income', :'member', 'Connected apps check, salary', 91000, '2026-12', '2026-12-10', false)
RETURNING id AS ai_entry, coalesce(created_by_id::text, '<null>') AS ai_entry_created_by \gset
SELECT pg_temp.check('confirm_income: an income confirmed through mcp has the member as its author',
  :'ai_entry_created_by' = :'member', :'ai_entry_created_by');
SELECT pg_temp.try(format(
  'INSERT INTO public.income_entries (family_id, income_id, name, amount, month, is_one_time) VALUES (%L, %L, %L, 1, %L, false)',
  pg_temp.id('fam'), pg_temp.id('income'), 'Connected apps check, salary', '2026-12')) AS confirmed_twice \gset
SELECT pg_temp.check('confirm_income: the same income for the same month is refused by its key',
  :'confirmed_twice' LIKE '23505 %', :'confirmed_twice');

-- add_income, change_income.
INSERT INTO public.income_entries (family_id, income_id, person_id, name, amount, month, received_on, note, is_one_time)
VALUES (:'fam', NULL, NULL, 'Connected apps check, bonus', 5000, '2026-12', '2026-12-12', 'Connected apps check', true);
WITH corrected AS (
  UPDATE public.income_entries SET amount = 92000, received_on = '2026-12-11' WHERE id = :'ai_entry'
  RETURNING amount, updated_by_id
)
SELECT pg_temp.check('add_income, change_income: a one-off income is added and an income is corrected through mcp',
  count(*) = 1 AND bool_and(amount = 92000 AND updated_by_id::text = :'member'))
FROM corrected;

-- The history, read as postgres.
RESET ROLE;
SELECT pg_temp.check('the history marks the connected app on the added and skipped bill, and on the added and corrected income',
  (SELECT count(DISTINCT (entity_type, action)) FROM public.audit_log
   WHERE via_client_id = 'test-client' AND actor_id = :'member'
     AND ((entity_type = 'payments' AND entity_id = :'ai_bill' AND (action = 'create' OR changes ? 'due_date'))
       OR (entity_type = 'income_entries' AND entity_id = :'ai_entry' AND (action = 'create' OR changes ? 'amount')))) = 4);

RESET ROLE;
ROLLBACK;

\echo ''
\echo 'All checks passed.'
