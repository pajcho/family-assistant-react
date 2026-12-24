-- ---------------------------------------------------------------------------
-- Paying, skipping and undoing a bill: one call each
-- ---------------------------------------------------------------------------
-- The app did each of these in several requests: the history entry, the row
-- that moved the instalment, then the bill. A connection dropped between them
-- left the bill half paid, and two phones paying in the same second booked one
-- instalment twice. pay_bill() (20261223173542_connected_app_more_writes.sql)
-- does it all or nothing, but only AI apps used it. Now the app does too, and
-- skipping and undoing get a function each:
--
--   1. payment_history.occurrence_date says which instalment an entry settled.
--   2. pay_bill() leaves the rows the app always left when the app calls it.
--      Nothing changes for an AI app.
--   3. skip_bill() skips one instalment.
--   4. undo_bill_entry() takes back the bill's last payment or skip.
--   5. Undoing a skip no longer takes the expense of a payment with it.
--
-- Each of the three functions locks the bill first. The second of two calls
-- made at the same moment waits, finds the bill changed and answers 'changed'.
-- They run with the caller's rights, so RLS keeps them to the caller's family.
--
-- The caller still works out the next due date: the rules of a series live in
-- TypeScript (nextPaymentOccurrenceDate in src/utils/payment.ts, and
-- nextDueDateAfterPaying in supabase/functions/_shared/money.ts).

-- ---------------------------------------------------------------------------
-- 1. Which instalment a history entry settled
-- ---------------------------------------------------------------------------
-- An entry's due_date is the day a moved instalment was moved to, so it does
-- not say where the bill was. Undoing stepped back from the bill's current date
-- instead, and could land a month off.
ALTER TABLE public.payment_history ADD COLUMN occurrence_date DATE;

COMMENT ON COLUMN public.payment_history.occurrence_date IS
  'The bill''s own due date when this instalment was paid or skipped, before any move, like payment_overrides.occurrence_date. Undoing the entry puts the bill back on it, unless the entry closed the bill and the bill was given another date since. NULL when the entry is older than this column, or written by an older version of the app.';

-- ---------------------------------------------------------------------------
-- 2. pay_bill(), for the app as well
-- ---------------------------------------------------------------------------
-- The same as in 20261223173542, plus occurrence_date and the rows the app
-- leaves behind. Two things are different for an AI app:
--   - It never deletes, so the row that moved the instalment stays. The app
--     clears that row, as it always did. A bill that an AI app closes moves to
--     the day it was booked on, or the row that stayed would still show it as
--     moved.
--   - It may name any amount, so a one-time bill takes the one really paid. In
--     the app such a bill keeps its own.
CREATE OR REPLACE FUNCTION public.pay_bill(
  p_payment_id UUID,
  p_due_date DATE,
  p_next_due_date DATE,
  p_amount NUMERIC,
  p_currency TEXT DEFAULT 'RSD',
  p_original_amount NUMERIC DEFAULT NULL,
  p_exchange_rate NUMERIC DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_ai_app BOOLEAN := public.is_oauth_client();
  v_bill public.payments%ROWTYPE;
  v_takes_amount BOOLEAN;
  v_action TEXT;
  v_moved_to DATE;
  v_booked_on DATE;
BEGIN
  SELECT * INTO v_bill FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND OR v_bill.is_paid OR v_bill.is_paused
     OR v_bill.due_date IS DISTINCT FROM p_due_date THEN
    RETURN jsonb_build_object('status', 'changed');
  END IF;

  SELECT o.action, o.override_date INTO v_action, v_moved_to
  FROM public.payment_overrides o
  WHERE o.payment_id = v_bill.id AND o.occurrence_date = v_bill.due_date;
  IF v_action = 'cancel' THEN
    RETURN jsonb_build_object('status', 'changed');
  END IF;

  IF p_next_due_date <= v_bill.due_date THEN
    RAISE EXCEPTION 'pay_bill: the next due date must be after %', v_bill.due_date
      USING ERRCODE = '22023';
  END IF;

  -- A moved instalment is booked on the day it was moved to.
  v_booked_on := COALESCE(v_moved_to, v_bill.due_date);
  IF EXISTS (
    SELECT 1 FROM public.expenses e
    WHERE e.source = 'payment' AND e.payment_id = v_bill.id AND e.payment_due_date = v_booked_on
  ) THEN
    RETURN jsonb_build_object('status', 'booked');
  END IF;

  INSERT INTO public.payment_history (
    payment_id, family_id, name, amount, currency, original_amount, exchange_rate,
    due_date, occurrence_date, paid_date
  )
  VALUES (
    v_bill.id, v_bill.family_id, v_bill.name, p_amount, p_currency, p_original_amount,
    p_exchange_rate, v_booked_on, v_bill.due_date, now()
  );

  IF NOT v_ai_app THEN
    DELETE FROM public.payment_overrides
    WHERE payment_id = v_bill.id AND occurrence_date = v_bill.due_date;
  END IF;

  -- The bills page lists and counts a paid one-time bill from its own row, not
  -- from its history. A series keeps its usual amount.
  v_takes_amount := v_ai_app AND (
    v_bill.is_recurring IS NOT TRUE
    OR COALESCE(v_bill.recurrence_period, 'one-time') = 'one-time'
  );

  UPDATE public.payments
  SET is_paid = (p_next_due_date IS NULL),
      paid_date = CASE WHEN p_next_due_date IS NULL THEN now() END,
      due_date = COALESCE(p_next_due_date, CASE WHEN v_ai_app THEN v_booked_on ELSE due_date END),
      amount = CASE WHEN v_takes_amount THEN p_amount ELSE amount END,
      original_amount = CASE WHEN v_takes_amount THEN p_original_amount ELSE original_amount END,
      exchange_rate = CASE WHEN v_takes_amount THEN p_exchange_rate ELSE exchange_rate END,
      remaining_occurrences = CASE
        WHEN recurrence_period = 'limited'
          THEN GREATEST(COALESCE(remaining_occurrences, 1) - 1, 0)
        ELSE remaining_occurrences
      END
  WHERE id = v_bill.id;

  RETURN jsonb_build_object('status', 'paid', 'due_date', v_booked_on);
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. skip_bill(): one instalment skipped
-- ---------------------------------------------------------------------------
-- pay_bill() without the money: the history gets a cancelled entry, which makes
-- no expense, and the bill moves on or closes the same way. A one-time bill is
-- never skipped, it is cancelled with a row in payment_overrides.
--
-- No AI app skips a bill, so connected apps are refused.
CREATE FUNCTION public.skip_bill(
  p_payment_id UUID,
  p_due_date DATE,
  p_next_due_date DATE,
  p_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_bill public.payments%ROWTYPE;
  v_action TEXT;
  v_moved_to DATE;
BEGIN
  IF public.is_oauth_client() THEN
    RAISE EXCEPTION 'Connected apps cannot skip a bill.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_bill FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND OR v_bill.is_paid OR v_bill.is_paused
     OR v_bill.due_date IS DISTINCT FROM p_due_date
     OR v_bill.is_recurring IS NOT TRUE
     OR COALESCE(v_bill.recurrence_period, 'one-time') = 'one-time' THEN
    RETURN jsonb_build_object('status', 'changed');
  END IF;

  SELECT o.action, o.override_date INTO v_action, v_moved_to
  FROM public.payment_overrides o
  WHERE o.payment_id = v_bill.id AND o.occurrence_date = v_bill.due_date;
  IF v_action = 'cancel' THEN
    RETURN jsonb_build_object('status', 'changed');
  END IF;

  IF p_next_due_date <= v_bill.due_date THEN
    RAISE EXCEPTION 'skip_bill: the next due date must be after %', v_bill.due_date
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.payment_history (
    payment_id, family_id, name, amount, due_date, occurrence_date, status, note
  )
  VALUES (
    v_bill.id, v_bill.family_id, v_bill.name, v_bill.amount,
    COALESCE(v_moved_to, v_bill.due_date), v_bill.due_date, 'canceled', p_reason
  );

  DELETE FROM public.payment_overrides
  WHERE payment_id = v_bill.id AND occurrence_date = v_bill.due_date;

  -- A skipped last instalment closes the bill with no paid_date, like its entry.
  UPDATE public.payments
  SET is_paid = (p_next_due_date IS NULL),
      due_date = COALESCE(p_next_due_date, due_date),
      remaining_occurrences = CASE
        WHEN recurrence_period = 'limited'
          THEN GREATEST(COALESCE(remaining_occurrences, 1) - 1, 0)
        ELSE remaining_occurrences
      END
  WHERE id = v_bill.id;

  RETURN jsonb_build_object('status', 'skipped');
END;
$$;

REVOKE ALL ON FUNCTION public.skip_bill(UUID, DATE, DATE, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.skip_bill(UUID, DATE, DATE, TEXT) TO authenticated;

COMMENT ON FUNCTION public.skip_bill(UUID, DATE, DATE, TEXT) IS
  'Skips the instalment due on p_due_date and moves the bill to p_next_due_date, or closes it when that is NULL. Answers {"status": "skipped"}, or writes nothing and answers "changed" when that instalment no longer waits. Refuses connected apps.';

-- ---------------------------------------------------------------------------
-- 4. undo_bill_entry(): the last payment or skip taken back
-- ---------------------------------------------------------------------------
-- The entry goes, a payment's expense goes with it, and the bill waits on that
-- instalment again. Only the bill's newest entry can be undone, or the bill would
-- not know where to go back to.
--
-- Three things do not come back: the row that moved the instalment, once paying or
-- skipping deleted it; the date of a closed bill that was given another one since;
-- and the amount of a one-time bill that an AI app paid with another one.
--
-- Undoing deletes, which an AI app never does, so connected apps are refused.
CREATE FUNCTION public.undo_bill_entry(p_history_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_bill public.payments%ROWTYPE;
  v_entry public.payment_history%ROWTYPE;
  v_month DATE;
  v_due_date DATE;
BEGIN
  IF public.is_oauth_client() THEN
    RAISE EXCEPTION 'Connected apps cannot undo a payment.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_bill FROM public.payments
  WHERE id = (SELECT h.payment_id FROM public.payment_history h WHERE h.id = p_history_id)
  FOR UPDATE;

  SELECT * INTO v_entry FROM public.payment_history h
  WHERE h.payment_id = v_bill.id
  ORDER BY h.created_at DESC
  LIMIT 1;
  IF NOT FOUND OR v_entry.id <> p_history_id THEN
    RETURN jsonb_build_object('status', 'changed');
  END IF;

  IF v_bill.is_paid AND v_bill.due_date <> v_entry.due_date THEN
    -- Closing in the app leaves the date alone, and a closed bill may have been
    -- given another date since.
    v_due_date := v_bill.due_date;
  ELSIF v_entry.occurrence_date IS NOT NULL THEN
    v_due_date := v_entry.occurrence_date;
  -- From here on the entry does not name its instalment (see the column), so the
  -- date comes from the bill's own. The bill has not moved on when the entry
  -- closed it, or when the payment was cut off half way: the entry is then not
  -- behind the bill.
  ELSIF v_bill.is_paid OR v_entry.due_date >= v_bill.due_date
        OR v_bill.is_recurring IS NOT TRUE
        OR COALESCE(v_bill.recurrence_period, 'one-time') = 'one-time' THEN
    v_due_date := v_bill.due_date;
  ELSIF v_bill.recurrence_period = 'weekly' THEN
    v_due_date := v_bill.due_date - 7 * v_bill.recurrence_interval;
  ELSE
    -- One step back, on the anchor day or the last day of a shorter month, so
    -- March goes back to 28 February and February to 31 January.
    v_month := date_trunc('month', v_bill.due_date::timestamp) - make_interval(
      months => CASE WHEN v_bill.recurrence_period = 'limited' THEN 1 ELSE v_bill.recurrence_interval END
    );
    v_due_date := LEAST(
      v_month + COALESCE(v_bill.due_anchor_day, EXTRACT(DAY FROM v_bill.due_date))::int - 1,
      (v_month + INTERVAL '1 month' - INTERVAL '1 day')::date
    );
  END IF;

  DELETE FROM public.payment_history WHERE id = v_entry.id;

  UPDATE public.payments
  SET is_paid = false,
      paid_date = NULL,
      due_date = v_due_date,
      remaining_occurrences = CASE
        WHEN recurrence_period = 'limited' AND (is_paid OR due_date <> v_due_date)
          THEN COALESCE(remaining_occurrences, 0) + 1
        ELSE remaining_occurrences
      END
  WHERE id = v_bill.id
  RETURNING * INTO v_bill;

  -- The app shows this bill in its lists before they reload. A sheet with the
  -- old date would be refused.
  RETURN jsonb_build_object('status', 'undone', 'bill', to_jsonb(v_bill));
END;
$$;

REVOKE ALL ON FUNCTION public.undo_bill_entry(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.undo_bill_entry(UUID) TO authenticated;

COMMENT ON FUNCTION public.undo_bill_entry(UUID) IS
  'Deletes a bill''s newest payment_history entry, a payment or a skip, and opens the bill again on the instalment it settled. Does not bring back a deleted move of that instalment, the date of a closed bill that was given another one since, or the amount of a one-time bill that an AI app paid with another one. Answers {"status": "undone", "bill": the bill as it is now}, or writes nothing and answers "changed" when that entry is gone or no longer the newest. Refuses connected apps.';

-- ---------------------------------------------------------------------------
-- 5. Undoing a skip leaves every expense
-- ---------------------------------------------------------------------------
-- The trigger finds an entry's expense by bill and day. A skip has none, so
-- undoing one took the expense of a payment for the same day: of another
-- instalment moved to it, or of this one when an older version of the app was cut
-- off while paying it. As in 20261223173542, but only for a payment.
CREATE OR REPLACE FUNCTION public.budget_expense_undo_payment()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- A history row that goes with its deleted bill leaves the expense: the
  -- money was spent. Only an undo, where the bill still exists, removes it.
  IF OLD.status = 'paid'
     AND EXISTS (SELECT 1 FROM public.payments WHERE id = OLD.payment_id) THEN
    DELETE FROM public.expenses
    WHERE source = 'payment'
      AND family_id = OLD.family_id
      AND payment_id = OLD.payment_id
      AND payment_due_date = OLD.due_date;
  END IF;
  RETURN OLD;
END;
$$;
