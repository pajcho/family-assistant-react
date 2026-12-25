-- Verification for paying, skipping and undoing a bill, as the app does it:
-- pay_bill() and undo_bill_entry() (20261223203746_bills_in_one_call.sql), and
-- skip_bill() (20261224184545_connected_app_bills_and_incomes.sql). What a
-- connected app may do with them is in connected_apps_verification.sql,
-- sections 5, 11 and 12.
--
-- Run by hand against a LOCAL database, never against prod; CI has no Supabase
-- instance, so none of this can live in vitest:
--
--   docker exec -i <db container> \
--     psql -U postgres -d postgres -X -q -f - < supabase/tests/bill_payments_verification.sql
--
-- Everything runs inside ONE transaction that ROLLS BACK, with a family of its
-- own, so it writes nothing and needs nothing in the database.
--
-- Every check prints "PASS: ...". A failing one stops the script with
-- "FAIL: ..." and what differed, so the last line, "All checks passed.", appears
-- only when every check did.
--
-- Not here: two calls at the same moment, which take two connections. The lock
-- that settles them is the FOR UPDATE at the top of each function, and section 5
-- only checks that it is there.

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

-- A bill of 4000 RSD in the family of the current session. `moved_to` moves the
-- instalment that waits.
CREATE FUNCTION pg_temp.bill(
  period text,
  due date,
  remaining int DEFAULT NULL,
  every int DEFAULT 1,
  anchor int DEFAULT NULL,
  moved_to date DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE
  made uuid;
BEGIN
  INSERT INTO public.payments (family_id, name, amount, due_date, due_anchor_day, is_recurring,
                               recurrence_period, recurrence_interval, remaining_occurrences)
  VALUES (public.auth_user_family_id(), 'Bill check', 4000, due,
          coalesce(anchor, extract(day FROM due)), period <> 'one-time', period, every, remaining)
  RETURNING id INTO made;
  IF moved_to IS NOT NULL THEN
    PERFORM pg_temp.move(made, due, moved_to);
  END IF;
  RETURN made;
END $$;

CREATE FUNCTION pg_temp.move(bill uuid, instalment date, moved_to date)
RETURNS void
LANGUAGE sql AS $$
  INSERT INTO public.payment_overrides (payment_id, family_id, occurrence_date, action, override_date)
  VALUES (bill, public.auth_user_family_id(), instalment, 'reschedule', moved_to)
$$;

-- The bill's newest entry, the one the app offers to undo.
CREATE FUNCTION pg_temp.newest(bill uuid)
RETURNS uuid
LANGUAGE sql AS $$
  SELECT id FROM public.payment_history WHERE payment_id = bill ORDER BY created_at DESC LIMIT 1
$$;

-- now() stands still inside a transaction, so before a bill gets its next entry
-- the ones it has are made older. A member may not update them, postgres may.
CREATE FUNCTION pg_temp.a_day_passes(bill uuid)
RETURNS void
LANGUAGE sql SECURITY DEFINER AS $$
  UPDATE public.payment_history SET created_at = created_at - interval '1 day' WHERE payment_id = bill
$$;

-- Everything the app shows of a bill, in one line: the bill itself, its history,
-- its expenses and the rows that move an instalment, as in
--   4000 due 2027-02-28, open, 2 left; paid 4000 for 2027-01-31; expense 4000 on 2027-01-31
-- 'closed' is a bill with nothing left to pay and no date it was paid on, which
-- is what a skipped last instalment leaves.
CREATE FUNCTION pg_temp.state(bill uuid)
RETURNS text
LANGUAGE sql AS $$
  SELECT concat_ws('; ',
    concat_ws(', ',
      trim_scale(p.amount) || ' due ' || p.due_date,
      CASE
        WHEN p.is_paid AND p.paid_date IS NOT NULL THEN 'paid'
        WHEN p.is_paid THEN 'closed'
        WHEN p.paid_date IS NOT NULL THEN 'open with a paid date'
        ELSE 'open'
      END,
      p.remaining_occurrences || ' left'),
    (SELECT string_agg(
              h.status || ' ' || trim_scale(h.amount)
                || coalesce(' (' || trim_scale(h.original_amount) || ' ' || h.currency
                            || ' at ' || trim_scale(h.exchange_rate) || ')', '')
                || ' for ' || h.due_date || coalesce(', ' || h.note, ''),
              '; ' ORDER BY h.created_at)
     FROM public.payment_history h WHERE h.payment_id = p.id),
    (SELECT string_agg(
              'expense ' || trim_scale(e.amount)
                || coalesce(' (' || trim_scale(e.original_amount) || ' ' || e.currency
                            || ' at ' || trim_scale(e.exchange_rate) || ')', '')
                || ' on ' || e.spent_on,
              '; ' ORDER BY e.spent_on)
     FROM public.expenses e WHERE e.payment_id = p.id),
    (SELECT string_agg(o.occurrence_date || ' moved to ' || o.override_date, '; ' ORDER BY o.occurrence_date)
     FROM public.payment_overrides o WHERE o.payment_id = p.id AND o.action = 'reschedule'))
  FROM public.payments p WHERE p.id = bill
$$;

-- Pays a bill's instalment, asks for the same payment again, undoes it, and undoes
-- it again. Then the same with a skip, unless `skipped` is NULL. `paid` and
-- `skipped` are the states in between.
CREATE FUNCTION pg_temp.round_trip(label text, bill uuid, next date, paid text, skipped text)
RETURNS SETOF text
LANGUAGE plpgsql AS $$
DECLARE
  due CONSTANT date := (SELECT p.due_date FROM public.payments p WHERE p.id = bill);
  -- Undoing does not move the instalment again.
  before CONSTANT text := regexp_replace(pg_temp.state(bill), '; \S+ moved to .*', '');
  entry uuid;
BEGIN
  RETURN NEXT pg_temp.expect(label || ' is paid',
    (public.pay_bill(bill, due, next, 4000) ->> 'status') || ': ' || pg_temp.state(bill), 'paid: ' || paid);
  entry := pg_temp.newest(bill);
  RETURN NEXT pg_temp.expect(label || ' is not paid twice',
    (public.pay_bill(bill, due, next, 4000) ->> 'status') || ': ' || pg_temp.state(bill), 'changed: ' || paid);
  RETURN NEXT pg_temp.expect(label || ' is as before once the payment is undone',
    (public.undo_bill_entry(entry) ->> 'status') || ': ' || pg_temp.state(bill), 'undone: ' || before);
  RETURN NEXT pg_temp.expect(label || ' is not undone twice',
    (public.undo_bill_entry(entry) ->> 'status') || ': ' || pg_temp.state(bill), 'changed: ' || before);

  IF skipped IS NULL THEN RETURN; END IF;
  RETURN NEXT pg_temp.expect(label || ' is skipped',
    (public.skip_bill(bill, due, next) ->> 'status') || ': ' || pg_temp.state(bill), 'skipped: ' || skipped);
  entry := pg_temp.newest(bill);
  RETURN NEXT pg_temp.expect(label || ' is not skipped twice',
    (public.skip_bill(bill, due, next) ->> 'status') || ': ' || pg_temp.state(bill), 'changed: ' || skipped);
  RETURN NEXT pg_temp.expect(label || ' is as before once the skip is undone',
    (public.undo_bill_entry(entry) ->> 'status') || ': ' || pg_temp.state(bill), 'undone: ' || before);
END $$;

-- Undoes an entry that does not say which instalment it settled, as older
-- versions of the app write them.
CREATE FUNCTION pg_temp.older_entry(label text, bill uuid, entry_due date, wanted text)
RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  entry uuid;
BEGIN
  INSERT INTO public.payment_history (payment_id, family_id, name, amount, due_date, paid_date)
  VALUES (bill, public.auth_user_family_id(), 'Bill check', 4000, entry_due, now())
  RETURNING id INTO entry;
  RETURN pg_temp.expect(label,
    (public.undo_bill_entry(entry) ->> 'status') || ': ' || pg_temp.state(bill), 'undone: ' || wanted);
END $$;

-- The same bill, closed by its last payment.
CREATE FUNCTION pg_temp.closed(bill uuid)
RETURNS uuid
LANGUAGE sql AS $$
  UPDATE public.payments
  SET is_paid = true, paid_date = now(),
      remaining_occurrences = CASE WHEN recurrence_period = 'limited' THEN 0 END
  WHERE id = bill
  RETURNING id
$$;

-- ===========================================================================
-- Two families with a member each
-- ===========================================================================

INSERT INTO families (name) VALUES ('Bill check') RETURNING id AS fam \gset
INSERT INTO families (name) VALUES ('Bill check, another family') RETURNING id AS other_fam \gset
INSERT INTO auth.users (id) VALUES (gen_random_uuid()) RETURNING id AS member \gset
INSERT INTO auth.users (id) VALUES (gen_random_uuid()) RETURNING id AS stranger \gset
INSERT INTO profiles (id, family_id, first_name)
VALUES (:'member', :'fam', 'Member'), (:'stranger', :'other_fam', 'Stranger');

SELECT json_build_object('sub', :'member', 'role', 'authenticated') AS member_claims,
       json_build_object('sub', :'stranger', 'role', 'authenticated') AS stranger_claims \gset

SET LOCAL request.jwt.claims = :'member_claims';
SET LOCAL ROLE authenticated;
SELECT pg_temp.expect('the session is the member', auth.uid()::text, :'member');

-- ===========================================================================
-- 1. Every kind of bill: paid, skipped, undone
-- ===========================================================================
\echo ''
\echo '=== 1. Every kind of bill: paid, skipped, undone ==='

SELECT pg_temp.round_trip('a one-time bill', pg_temp.bill('one-time', '2027-01-31'), NULL,
  '4000 due 2027-01-31, paid; paid 4000 for 2027-01-31; expense 4000 on 2027-01-31',
  NULL);
SELECT pg_temp.round_trip('a monthly bill on the 31st', pg_temp.bill('monthly', '2027-01-31'), '2027-02-28',
  '4000 due 2027-02-28, open; paid 4000 for 2027-01-31; expense 4000 on 2027-01-31',
  '4000 due 2027-02-28, open; canceled 4000 for 2027-01-31');
SELECT pg_temp.round_trip('a weekly bill', pg_temp.bill('weekly', '2027-01-31'), '2027-02-07',
  '4000 due 2027-02-07, open; paid 4000 for 2027-01-31; expense 4000 on 2027-01-31',
  '4000 due 2027-02-07, open; canceled 4000 for 2027-01-31');
SELECT pg_temp.round_trip('a bill with three instalments left', pg_temp.bill('limited', '2027-01-31', 3), '2027-02-28',
  '4000 due 2027-02-28, open, 2 left; paid 4000 for 2027-01-31; expense 4000 on 2027-01-31',
  '4000 due 2027-02-28, open, 2 left; canceled 4000 for 2027-01-31');
SELECT pg_temp.round_trip('a last instalment', pg_temp.bill('limited', '2027-01-31', 1), NULL,
  '4000 due 2027-01-31, paid, 0 left; paid 4000 for 2027-01-31; expense 4000 on 2027-01-31',
  '4000 due 2027-01-31, closed, 0 left; canceled 4000 for 2027-01-31');
-- A moved instalment is booked on its new day, and the row that moved it goes.
SELECT pg_temp.round_trip('a moved instalment', pg_temp.bill('monthly', '2027-01-31', moved_to => '2027-02-10'), '2027-02-28',
  '4000 due 2027-02-28, open; paid 4000 for 2027-02-10; expense 4000 on 2027-02-10',
  '4000 due 2027-02-28, open; canceled 4000 for 2027-01-31');
SELECT pg_temp.round_trip('a moved last instalment', pg_temp.bill('limited', '2027-01-31', 1, moved_to => '2027-02-10'), NULL,
  '4000 due 2027-01-31, paid, 0 left; paid 4000 for 2027-02-10; expense 4000 on 2027-02-10',
  '4000 due 2027-01-31, closed, 0 left; canceled 4000 for 2027-01-31');
-- Undoing the payment above took the move with it, so one that is still moved is skipped here.
SELECT pg_temp.bill('limited', '2027-01-31', 1, moved_to => '2027-02-10') AS b \gset
SELECT public.skip_bill(:'b', '2027-01-31', NULL) \g /dev/null
SELECT pg_temp.expect('a last instalment that is still moved is skipped on its new day', pg_temp.state(:'b'),
  '4000 due 2027-01-31, closed, 0 left; canceled 4000 for 2027-02-10');

-- The amount really paid goes to the history and the expense. The bill keeps its own.
SELECT pg_temp.bill('monthly', '2027-01-31') AS variable,
       pg_temp.bill('monthly', '2027-01-31') AS euro,
       pg_temp.bill('one-time', '2027-01-31') AS one_time \gset
SELECT public.pay_bill(:'variable', '2027-01-31', '2027-02-28', 9120.5),
       public.pay_bill(:'euro', '2027-01-31', '2027-02-28', 11738, 'EUR', 100, 117.38),
       public.pay_bill(:'one_time', '2027-01-31', NULL, 4500) \g /dev/null
SELECT pg_temp.expect('a variable bill is paid with the amount typed', pg_temp.state(:'variable'),
  '4000 due 2027-02-28, open; paid 9120.5 for 2027-01-31; expense 9120.5 on 2027-01-31');
SELECT pg_temp.expect('a bill in euros is paid at the confirmed rate', pg_temp.state(:'euro'),
  '4000 due 2027-02-28, open; paid 11738 (100 EUR at 117.38) for 2027-01-31; expense 11738 (100 EUR at 117.38) on 2027-01-31');
SELECT pg_temp.expect('a one-time bill keeps its own amount in the app', pg_temp.state(:'one_time'),
  '4000 due 2027-01-31, paid; paid 4500 for 2027-01-31; expense 4500 on 2027-01-31');
-- isClosedInHistory() in the app finds a closed bill's entry by its paid_date.
SELECT pg_temp.expect('a closed bill and its entry have the same paid_date',
  (SELECT (h.paid_date = p.paid_date)::text FROM public.payment_history h
   JOIN public.payments p ON p.id = h.payment_id WHERE p.id = :'one_time'), 'true');

-- A skip of a moved instalment stays on the day it was moved to, with its reason.
-- The next instalment, moved too, stays moved.
SELECT pg_temp.bill('monthly', '2027-01-31', moved_to => '2027-02-10') AS b \gset
SELECT pg_temp.move(:'b', '2027-02-28', '2027-03-05') \g /dev/null
SELECT public.skip_bill(:'b', '2027-01-31', '2027-02-28', 'Odmor') \g /dev/null
SELECT pg_temp.expect('a skip keeps the reason and the day the instalment was moved to', pg_temp.state(:'b'),
  '4000 due 2027-02-28, open; canceled 4000 for 2027-02-10, Odmor; 2027-02-28 moved to 2027-03-05');
SELECT pg_temp.expect('and names the instalment by its own date',
  (SELECT h.occurrence_date::text FROM public.payment_history h WHERE h.payment_id = :'b'), '2027-01-31');

-- ===========================================================================
-- 2. Refused, with nothing written
-- ===========================================================================
\echo ''
\echo '=== 2. Refused, with nothing written ==='

-- Pays and skips the instalment of 31 January: neither may do anything.
CREATE FUNCTION pg_temp.refused(label text, bill uuid)
RETURNS SETOF text
LANGUAGE plpgsql AS $$
DECLARE
  before CONSTANT text := pg_temp.state(bill);
BEGIN
  RETURN NEXT pg_temp.expect('paying refuses ' || label,
    (public.pay_bill(bill, '2027-01-31', '2027-02-28', 4000) ->> 'status') || ': ' || pg_temp.state(bill),
    'changed: ' || before);
  RETURN NEXT pg_temp.expect('skipping refuses ' || label,
    (public.skip_bill(bill, '2027-01-31', '2027-02-28') ->> 'status') || ': ' || pg_temp.state(bill),
    'changed: ' || before);
END $$;

SELECT pg_temp.bill('monthly', '2027-01-31') AS paused,
       pg_temp.bill('monthly', '2027-01-31') AS cancelled \gset
UPDATE public.payments SET is_paused = true WHERE id = :'paused';
INSERT INTO public.payment_overrides (payment_id, family_id, occurrence_date, action)
VALUES (:'cancelled', :'fam', '2027-01-31', 'cancel');
SELECT pg_temp.refused('a paused bill', :'paused');
SELECT pg_temp.refused('a cancelled instalment', :'cancelled');
SELECT pg_temp.refused('a bill that waits on another date', pg_temp.bill('monthly', '2027-02-28', anchor => 31));
SELECT pg_temp.refused('a closed bill', pg_temp.closed(pg_temp.bill('limited', '2027-01-31', 0)));

SELECT pg_temp.bill('one-time', '2027-01-31') AS b \gset
SELECT pg_temp.expect('skipping refuses a one-time bill',
  (public.skip_bill(:'b', '2027-01-31', NULL) ->> 'status') || ': ' || pg_temp.state(:'b'),
  'changed: 4000 due 2027-01-31, open');

-- Two instalments moved to one day: the second would get no expense of its own.
SELECT pg_temp.bill('monthly', '2027-01-31', moved_to => '2027-02-10') AS b \gset
SELECT pg_temp.move(:'b', '2027-02-28', '2027-02-10') \g /dev/null
SELECT public.pay_bill(:'b', '2027-01-31', '2027-02-28', 4000) \g /dev/null
SELECT pg_temp.expect('paying says when the bill already has an expense on that day',
  (public.pay_bill(:'b', '2027-02-28', '2027-03-31', 4000) ->> 'status') || ': ' || pg_temp.state(:'b'),
  'booked: 4000 due 2027-02-28, open; paid 4000 for 2027-02-10; expense 4000 on 2027-02-10; 2027-02-28 moved to 2027-02-10');

-- Another family's bill and entry. The bill is paid first, so there is an entry.
SELECT pg_temp.bill('monthly', '2027-01-31') AS b, pg_temp.bill('monthly', '2027-01-31') AS b_open \gset
SELECT public.pay_bill(:'b', '2027-01-31', '2027-02-28', 4000) \g /dev/null
SELECT pg_temp.newest(:'b') AS entry, pg_temp.state(:'b') AS before \gset
SET LOCAL request.jwt.claims = :'stranger_claims';
SELECT concat_ws(', ',
  public.pay_bill(:'b_open', '2027-01-31', '2027-02-28', 4000) ->> 'status',
  public.skip_bill(:'b_open', '2027-01-31', '2027-02-28') ->> 'status',
  public.undo_bill_entry(:'entry') ->> 'status') AS answers \gset
SET LOCAL request.jwt.claims = :'member_claims';
SELECT pg_temp.expect('another family can neither pay, skip nor undo', :'answers', 'changed, changed, changed');
SELECT pg_temp.expect('and leaves the paid bill as it was', pg_temp.state(:'b'), :'before');
SELECT pg_temp.expect('and the open one too', pg_temp.state(:'b_open'), '4000 due 2027-01-31, open');

-- ===========================================================================
-- 3. Undoing
-- ===========================================================================
\echo ''
\echo '=== 3. Undoing ==='

-- Two payments, the last one of a moved instalment.
SELECT pg_temp.bill('limited', '2027-01-31', 2) AS b \gset
SELECT public.pay_bill(:'b', '2027-01-31', '2027-02-28', 4000) \g /dev/null
SELECT pg_temp.newest(:'b') AS first_entry, pg_temp.a_day_passes(:'b'), pg_temp.move(:'b', '2027-02-28', '2027-03-05') \gset
SELECT public.pay_bill(:'b', '2027-02-28', NULL, 4000) \g /dev/null
SELECT pg_temp.expect('an entry that is not the newest is not undone',
  public.undo_bill_entry(:'first_entry') ->> 'status', 'changed');
SELECT public.undo_bill_entry(pg_temp.newest(:'b')) ->> 'bill' AS answered \gset
SELECT pg_temp.expect('the last instalment waits again', pg_temp.state(:'b'),
  '4000 due 2027-02-28, open, 1 left; paid 4000 for 2027-01-31; expense 4000 on 2027-01-31');
SELECT pg_temp.expect('undoing answers with the whole bill as it is now', :'answered',
  (SELECT to_jsonb(p)::text FROM public.payments p WHERE p.id = :'b'));
SELECT public.undo_bill_entry(pg_temp.newest(:'b')) \g /dev/null
SELECT pg_temp.expect('and then the one before it', pg_temp.state(:'b'), '4000 due 2027-01-31, open, 2 left');

-- The date was changed after the payment.
SELECT pg_temp.bill('one-time', '2027-01-31') AS closed, pg_temp.bill('monthly', '2027-01-31') AS open \gset
SELECT public.pay_bill(:'closed', '2027-01-31', NULL, 4000),
       public.pay_bill(:'open', '2027-01-31', '2027-02-28', 4000) \g /dev/null
UPDATE public.payments SET due_date = '2027-03-15', due_anchor_day = 15 WHERE id IN (:'closed', :'open');
SELECT public.undo_bill_entry(pg_temp.newest(:'closed')), public.undo_bill_entry(pg_temp.newest(:'open')) \g /dev/null
SELECT pg_temp.expect('a closed bill keeps the date it was given since', pg_temp.state(:'closed'), '4000 due 2027-03-15, open');
SELECT pg_temp.expect('an open one goes back to the instalment that was paid', pg_temp.state(:'open'), '4000 due 2027-01-31, open');

-- Two instalments moved to one day: the first is paid, and the second skipped,
-- because paying it is refused.
SELECT pg_temp.bill('weekly', '2027-01-04', moved_to => '2027-01-08') AS b \gset
SELECT public.pay_bill(:'b', '2027-01-04', '2027-01-11', 4000) \g /dev/null
SELECT pg_temp.a_day_passes(:'b'), pg_temp.move(:'b', '2027-01-11', '2027-01-08') \g /dev/null
SELECT public.skip_bill(:'b', '2027-01-11', '2027-01-18') \g /dev/null
SELECT public.undo_bill_entry(pg_temp.newest(:'b')) \g /dev/null
SELECT pg_temp.expect('undoing a skip leaves the expense of a payment on the same day', pg_temp.state(:'b'),
  '4000 due 2027-01-11, open; paid 4000 for 2027-01-08; expense 4000 on 2027-01-08');

\echo ''
\echo '=== 4. Undoing an entry of an older version of the app ==='

SELECT pg_temp.older_entry('from 28 February back to the 31st',
  pg_temp.bill('monthly', '2027-02-28', anchor => 31), '2027-01-31', '4000 due 2027-01-31, open');
SELECT pg_temp.older_entry('from 31 March back to 28 February',
  pg_temp.bill('monthly', '2027-03-31'), '2027-02-28', '4000 due 2027-02-28, open');
SELECT pg_temp.older_entry('three months back',
  pg_temp.bill('monthly', '2027-02-28', every => 3, anchor => 30), '2026-11-30', '4000 due 2026-11-30, open');
SELECT pg_temp.older_entry('two weeks back',
  pg_temp.bill('weekly', '2027-01-11', every => 2), '2026-12-28', '4000 due 2026-12-28, open');
SELECT pg_temp.older_entry('a limited bill goes back one month, whatever its interval, and gets its instalment back',
  pg_temp.bill('limited', '2027-02-28', 2, every => 4, anchor => 31), '2027-01-31', '4000 due 2027-01-31, open, 3 left');
SELECT pg_temp.older_entry('an instalment that was moved',
  pg_temp.bill('monthly', '2027-02-28', anchor => 31), '2027-02-10', '4000 due 2027-01-31, open');
SELECT pg_temp.older_entry('a one-time bill opens again on its date',
  pg_temp.closed(pg_temp.bill('one-time', '2027-01-31')), '2027-01-31', '4000 due 2027-01-31, open');
SELECT pg_temp.older_entry('a last instalment that was moved opens again on its own date',
  pg_temp.closed(pg_temp.bill('limited', '2027-01-31', 0)), '2027-02-10', '4000 due 2027-01-31, open, 1 left');
SELECT pg_temp.older_entry('a payment cut off before the bill moved on leaves the bill where it is',
  pg_temp.bill('limited', '2027-01-31', 3), '2027-01-31', '4000 due 2027-01-31, open, 3 left');
SELECT pg_temp.older_entry('and so does one of an instalment that was moved to a later day',
  pg_temp.bill('monthly', '2027-01-31'), '2027-02-10', '4000 due 2027-01-31, open');

\echo ''
\echo '=== 5. The lock ==='

SELECT pg_temp.expect('paying, skipping and undoing each lock the bill',
  (SELECT count(*)::text FROM pg_proc
   WHERE pronamespace = 'public'::regnamespace
     AND proname IN ('pay_bill', 'skip_bill', 'undo_bill_entry')
     AND prosrc ~ 'FROM public\.payments\s[^;]*FOR UPDATE;'), '3');

RESET ROLE;
ROLLBACK;

\echo ''
\echo 'All checks passed.'
