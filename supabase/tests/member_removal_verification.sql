-- Verification for what a row says about its last change once a member is
-- removed from the family, or gets a login
-- (20261225220508_keep_editor_after_member_removal.sql).
--
-- Run by hand against a LOCAL database, never against prod; CI has no Supabase
-- instance, so none of this can live in vitest:
--
--   docker exec -i <db container> \
--     psql -U postgres -d postgres -X -q -f - < supabase/tests/member_removal_verification.sql
--
-- Everything runs inside ONE transaction that ROLLS BACK, with a family of its
-- own, so it writes nothing and needs nothing in the database.
--
-- Every check prints "PASS: ...". A failing one stops the script with
-- "FAIL: ..." and what differed, so the last line, "All checks passed.", appears
-- only when every check did.

\set ON_ERROR_STOP on
\pset tuples_only on
\pset format unaligned
BEGIN;

-- ===========================================================================
-- Helpers (temporary, gone with the transaction)
-- ===========================================================================

-- Prints PASS, or stops the script.
CREATE FUNCTION pg_temp.expect(label text, got text, wanted text)
RETURNS text
LANGUAGE plpgsql AS $$
BEGIN
  IF got IS DISTINCT FROM wanted THEN
    RAISE EXCEPTION 'FAIL: %', label
      USING DETAIL = format('got:    %s%swanted: %s', got, E'\n        ', wanted);
  END IF;
  RETURN 'PASS: ' || label;
END $$;

CREATE FUNCTION pg_temp.who(member uuid)
RETURNS text
LANGUAGE sql AS $$
  SELECT CASE
    WHEN member IS NULL THEN 'nobody'
    ELSE coalesce((SELECT first_name FROM public.profiles WHERE id = member), 'an id no profile has')
  END
$$;

-- now() stands still inside a transaction, so a row stamped by a check has
-- exactly this time, and the rows below are made with an older one.
CREATE FUNCTION pg_temp.at(stamp timestamptz)
RETURNS text
LANGUAGE sql AS $$
  SELECT CASE WHEN stamp = now() THEN 'just now' ELSE 'in ' || to_char(stamp, 'YYYY') END
$$;

CREATE FUNCTION pg_temp.edits(created_by uuid, updated_by uuid, updated_at timestamptz)
RETURNS text
LANGUAGE sql AS $$
  SELECT format('added by %s, changed by %s %s',
                pg_temp.who(created_by), pg_temp.who(updated_by), pg_temp.at(updated_at))
$$;

-- ===========================================================================
-- A family, and the rows of the member who leaves
-- ===========================================================================

INSERT INTO families (name) VALUES ('Removal check') RETURNING id AS fam \gset
INSERT INTO auth.users (id) VALUES (gen_random_uuid()) RETURNING id AS admin \gset
INSERT INTO auth.users (id) VALUES (gen_random_uuid()) RETURNING id AS other \gset
-- No login: only such a member can be removed, or given one.
INSERT INTO profiles (id, family_id, first_name, is_admin)
VALUES (:'admin', :'fam', 'Admin', true), (:'other', :'fam', 'Other', false),
       (gen_random_uuid(), :'fam', 'Leaving', false);
SELECT id AS leaving FROM profiles WHERE family_id = :'fam' AND first_name = 'Leaving' \gset
SELECT json_build_object('sub', :'admin', 'role', 'authenticated') AS admin_claims \gset

INSERT INTO activities (family_id, name) VALUES (:'fam', 'Removal check') RETURNING id AS activity \gset
INSERT INTO activity_schedule (activity_id, family_id, day_of_week, start_time, end_time)
VALUES (:'activity', :'fam', 1, '17:00', '18:00') RETURNING id AS schedule \gset

-- The rest is written with the triggers off, so that every row has the authors,
-- the time and the AI app it is given.
SET LOCAL session_replication_role = replica;
\set long_ago '2020-01-05 10:00+00'

INSERT INTO payments (family_id, name, amount, due_date, created_by_id, updated_by_id, created_at, updated_at)
VALUES (:'fam', 'added and changed', 1000, '2027-01-15', :'leaving', :'leaving', :'long_ago', :'long_ago'),
       (:'fam', 'only added', 1000, '2027-01-15', :'leaving', :'other', :'long_ago', :'long_ago'),
       (:'fam', 'only changed', 1000, '2027-01-15', :'other', :'leaving', :'long_ago', :'long_ago');

INSERT INTO activity_overrides (family_id, schedule_id, person_id, date, action, override_date, note,
                                via_client_id, created_by_id, updated_by_id, created_at, updated_at)
VALUES (:'fam', :'schedule', :'other', '2027-01-18', 'reschedule', '2027-01-19', 'added and changed',
        'an-ai-app', :'leaving', :'leaving', :'long_ago', :'long_ago'),
       (:'fam', :'schedule', :'other', '2027-01-25', 'reschedule', '2027-01-26', 'only added',
        'an-ai-app', :'leaving', :'other', :'long_ago', :'long_ago');

INSERT INTO expenses (family_id, amount, spent_on, activity_id, person_id,
                      created_by_id, updated_by_id, created_at, updated_at)
VALUES (:'fam', 500, '2027-01-15', :'activity', :'leaving', :'other', :'other', :'long_ago', :'long_ago')
RETURNING id AS expense \gset
INSERT INTO expenses (family_id, amount, spent_on, activity_id, person_id, parent_expense_id,
                      created_by_id, updated_by_id, created_at, updated_at)
VALUES (:'fam', 50, '2027-01-15', :'activity', :'leaving', :'expense',
        :'other', :'other', :'long_ago', :'long_ago');

INSERT INTO lists (family_id, owner_id, name, updated_by_id, created_at, updated_at)
VALUES (:'fam', :'other', 'Removal check', :'other', :'long_ago', :'long_ago')
RETURNING id AS list \gset
INSERT INTO tasks (family_id, list_id, name, is_completed, completed_at, completed_by_person_id,
                   created_by_id, updated_by_id, created_at, updated_at)
VALUES (:'fam', :'list', 'Removal check', true, :'long_ago', :'leaving',
        :'other', :'other', :'long_ago', :'long_ago')
RETURNING id AS task \gset

INSERT INTO task_occurrences (task_id, family_id, occurrence_date, status, completed_at, completed_by_person_id,
                              acted_by_person_id, acted_at, created_at, updated_at)
VALUES (:'task', :'fam', '2027-01-15', 'skipped', NULL, NULL, :'leaving', :'long_ago', :'long_ago', :'long_ago'),
       (:'task', :'fam', '2027-01-16', 'done', :'long_ago', :'leaving', :'other', :'long_ago', :'long_ago', :'long_ago');

SET LOCAL session_replication_role = origin;

-- What the app can say about each of them.
CREATE TEMP VIEW rows_now AS
SELECT 'a bill they ' || name AS label, pg_temp.edits(created_by_id, updated_by_id, updated_at) AS says
FROM payments WHERE family_id = :'fam'
UNION ALL
SELECT 'an AI app''s move they ' || note,
       pg_temp.edits(created_by_id, updated_by_id, updated_at) || ' through ' || coalesce(via_client_id, 'the app')
FROM activity_overrides WHERE family_id = :'fam'
UNION ALL
SELECT CASE WHEN parent_expense_id IS NULL THEN 'their expense' ELSE 'its tip' END,
       'of ' || pg_temp.who(person_id) || ', ' || pg_temp.edits(created_by_id, updated_by_id, updated_at)
FROM expenses WHERE family_id = :'fam'
UNION ALL
SELECT 'a task they ticked',
       'ticked by ' || pg_temp.who(completed_by_person_id) || ', '
         || pg_temp.edits(created_by_id, updated_by_id, updated_at)
FROM tasks WHERE family_id = :'fam'
UNION ALL
SELECT 'the list it is in', pg_temp.edits(owner_id, updated_by_id, updated_at)
FROM lists WHERE family_id = :'fam'
UNION ALL
SELECT 'a repeat they had ' || status,
       format('done by %s, left so by %s %s, saved %s', pg_temp.who(completed_by_person_id),
              pg_temp.who(acted_by_person_id), pg_temp.at(acted_at), pg_temp.at(updated_at))
FROM task_occurrences WHERE family_id = :'fam';

CREATE TEMP TABLE rows_before AS SELECT * FROM rows_now;

-- Every row still says what it did, with `name_now` in the leaving member's place.
CREATE FUNCTION pg_temp.only_the_name_changed(title text, name_now text)
RETURNS SETOF text
LANGUAGE sql AS $$
  SELECT pg_temp.expect(title || ': ' || label, n.says, replace(b.says, 'Leaving', name_now))
  FROM rows_before b LEFT JOIN rows_now n USING (label)
  ORDER BY label
$$;

CREATE FUNCTION pg_temp.says(row_label text)
RETURNS text
LANGUAGE sql AS $$ SELECT says FROM rows_now WHERE label = row_label $$;

SAVEPOINT rows_made;

-- ===========================================================================
\echo ''
\echo '=== 1. An admin removes the member ==='

SET LOCAL request.jwt.claims = :'admin_claims';
SET LOCAL ROLE authenticated;
DELETE FROM public.profiles WHERE id = :'leaving';
RESET ROLE;
SELECT pg_temp.only_the_name_changed('removed by an admin', 'nobody');
ROLLBACK TO rows_made;

-- ===========================================================================
\echo ''
\echo '=== 2. The member is removed with nobody signed in ==='

DELETE FROM public.profiles WHERE id = :'leaving';
SELECT pg_temp.only_the_name_changed('removed with nobody signed in', 'nobody');
ROLLBACK TO rows_made;

-- ===========================================================================
\echo ''
\echo '=== 3. The member gets a login, as manage-family-login gives it ==='

SET LOCAL ROLE service_role;
UPDATE public.profiles SET id = gen_random_uuid() WHERE id = :'leaving';
RESET ROLE;
SELECT pg_temp.expect('the member has another id',
  (SELECT count(*)::text FROM profiles WHERE family_id = :'fam' AND first_name = 'Leaving' AND id <> :'leaving'), '1');
SELECT pg_temp.only_the_name_changed('given a login', 'Leaving');
ROLLBACK TO rows_made;

-- ===========================================================================
\echo ''
\echo '=== 4. An edit is stamped, whatever it writes ==='

-- Ids that no profile has, the one thing that tells the key's UPDATE apart. A
-- removal with nobody signed in used to leave such rows behind.
SET LOCAL session_replication_role = replica;
UPDATE payments SET updated_by_id = gen_random_uuid() WHERE family_id = :'fam';
UPDATE activity_overrides SET updated_by_id = gen_random_uuid() WHERE family_id = :'fam';
UPDATE expenses SET person_id = gen_random_uuid() WHERE family_id = :'fam';
UPDATE tasks SET completed_by_person_id = gen_random_uuid() WHERE family_id = :'fam';
UPDATE task_occurrences SET acted_by_person_id = gen_random_uuid() WHERE family_id = :'fam';
SET LOCAL session_replication_role = origin;

SET LOCAL request.jwt.claims = :'admin_claims';
SET LOCAL ROLE authenticated;
UPDATE public.payments SET updated_by_id = NULL WHERE family_id = :'fam';
UPDATE public.activity_overrides SET updated_by_id = NULL WHERE family_id = :'fam';
UPDATE public.expenses SET person_id = NULL WHERE id = :'expense';
UPDATE public.tasks SET completed_by_person_id = NULL WHERE family_id = :'fam';
UPDATE public.task_occurrences SET acted_by_person_id = NULL WHERE family_id = :'fam';
RESET ROLE;

SELECT pg_temp.expect('a member who clears the editor of a bill is its editor',
  pg_temp.says('a bill they only changed'), 'added by Other, changed by Admin just now');
SELECT pg_temp.expect('and that of a moved termin, which was not moved through the AI app any more',
  pg_temp.says('an AI app''s move they only added'), 'added by Leaving, changed by Admin just now through the app');
SELECT pg_temp.expect('and whoever clears the member of an expense changed the expense',
  pg_temp.says('their expense'), 'of nobody, added by Other, changed by Admin just now');
SELECT pg_temp.expect('and its tip, which follows it',
  pg_temp.says('its tip'), 'of nobody, added by Other, changed by Admin just now');
SELECT pg_temp.expect('and whoever clears the tick of a task changed the task',
  pg_temp.says('a task they ticked'), 'ticked by nobody, added by Other, changed by Admin just now');
SELECT pg_temp.expect('and the list it is in',
  pg_temp.says('the list it is in'), 'added by Other, changed by Admin just now');
SELECT pg_temp.expect('and a skipped repeat names who touched it last',
  pg_temp.says('a repeat they had skipped'), 'done by nobody, left so by Admin just now, saved just now');
ROLLBACK TO rows_made;

-- Nobody signed in, and no RLS that would hide a profile. The member it takes
-- out is still there, and the activity never had a profile.
UPDATE public.expenses SET person_id = :'other', activity_id = NULL WHERE id = :'expense';
SELECT pg_temp.expect('a tip that follows its expense is stamped too',
  pg_temp.says('its tip'), 'of Other, added by Other, changed by Other just now');
ROLLBACK TO rows_made;

ROLLBACK;

\echo ''
\echo 'All checks passed.'
