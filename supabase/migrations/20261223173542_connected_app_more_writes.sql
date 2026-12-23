-- ---------------------------------------------------------------------------
-- More writes through `mcp`: lists, ticks, corrections, bills and receipts
-- (plan 019, 7.5)
-- ---------------------------------------------------------------------------
-- 20261220134827_connected_app_writes.sql let a connected app (an AI app signed
-- in through the OAuth server) add events, tasks and expenses and move events
-- and termins, through the `mcp` edge function only. The next tools create
-- lists, tick and change tasks, correct an expense, mark a bill paid and save a
-- fiscal receipt. This migration opens exactly the writes those tools make:
--
--   1. The write set grows, with the same header rule as before:
--        INSERT: lists, task_occurrences, payment_history, receipts,
--                receipt_items
--        UPDATE: tasks, task_occurrences, expenses, payments, receipts,
--                receipt_items
--      "Connected apps: deletes" stays closed on every table, mcp included.
--   2. pay_bill() marks one bill paid in a single transaction. The app does it
--      in two calls (history, then the bill), and a call cut off between them
--      books an expense for a bill that still waits.
--   3. The expense of a paid bill stays inside the family: its triggers and its
--      unique index went by the bill's id alone.
--   4. bump_ai_receipt_rate() counts the receipts an AI app fetches from the
--      tax office, apart from the member's own scans.
--
-- Nothing the app or a kid session does works differently.

-- ---------------------------------------------------------------------------
-- 1. The write set
-- ---------------------------------------------------------------------------
-- As in 20261220134827: ALTER keeps each policy's name, command and
-- RESTRICTIVE kind, and `NOT is_oauth_client()` stays first, so an app or kid
-- session never runs the Vault read behind is_mcp_request().
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'lists',
    'task_occurrences',
    'payment_history',
    'receipts',
    'receipt_items'
  ] LOOP
    EXECUTE format(
      'ALTER POLICY "Connected apps: inserts" ON public.%I
         WITH CHECK ((NOT (SELECT public.is_oauth_client())) OR (SELECT private.is_mcp_request()))',
      t
    );
    EXECUTE format(
      'COMMENT ON POLICY "Connected apps: inserts" ON public.%I IS %L',
      t,
      'A connected app (AI app) inserts here only through the mcp edge function, which sends the secret header and writes only what the app would.'
    );
  END LOOP;

  -- `receipts` and `payments` also need it for the SELECT ... FOR UPDATE that
  -- save_receipt_expense() and pay_bill() start with.
  FOREACH t IN ARRAY ARRAY[
    'tasks',
    'task_occurrences',
    'expenses',
    'payments',
    'receipts',
    'receipt_items'
  ] LOOP
    EXECUTE format(
      'ALTER POLICY "Connected apps: updates" ON public.%I
         USING ((NOT (SELECT public.is_oauth_client())) OR (SELECT private.is_mcp_request()))
         WITH CHECK ((NOT (SELECT public.is_oauth_client())) OR (SELECT private.is_mcp_request()))',
      t
    );
    EXECUTE format(
      'COMMENT ON POLICY "Connected apps: updates" ON public.%I IS %L',
      t,
      'A connected app (AI app) updates here only through the mcp edge function, which sends the secret header and writes only what the app would.'
    );
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 2. pay_bill(): one instalment paid, all or nothing
-- ---------------------------------------------------------------------------
-- The same three effects as useMarkPaymentPaid in src/hooks/usePayments.ts:
-- the paid instalment goes into payment_history (whose trigger adds the
-- expense), and the bill moves to its next due date, or closes when
-- p_next_due_date is NULL. The caller works out that date, as the app does:
-- the series rules live in TypeScript (nextDueDateAfterPaying in
-- supabase/functions/_shared/money.ts).
--
-- Three things differ from the hook:
--   - A one-time bill takes the amount really paid. The app offers no other
--     amount for such a bill, an AI app may name one.
--   - The row in payment_overrides that moved the instalment stays, because a
--     connected app never deletes. It no longer matches the bill's due date, so
--     the app does not show it; undoing the payment brings the moved date back.
--   - A bill that already has an expense on that day (two instalments moved
--     together, or an app payment cut off half way) is not paid at all: the
--     trigger would add no second one.
--
-- p_due_date is the due date the bill's row has. The row is locked first, so a
-- second call for the same instalment waits, finds the bill moved on and
-- answers 'changed' instead of paying the next one.
--
-- SECURITY INVOKER: RLS keeps it to the caller's family, and a connected app
-- gets through only with mcp's header.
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
  v_bill public.payments%ROWTYPE;
  v_one_time BOOLEAN;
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
    due_date, paid_date
  )
  VALUES (
    v_bill.id, v_bill.family_id, v_bill.name, p_amount, p_currency, p_original_amount,
    p_exchange_rate, v_booked_on, now()
  );

  -- The bills page lists and counts a paid one-time bill from its own row, not
  -- from its history. A series keeps its usual amount.
  v_one_time := v_bill.is_recurring IS NOT TRUE
    OR COALESCE(v_bill.recurrence_period, 'one-time') = 'one-time';

  UPDATE public.payments
  SET is_paid = (p_next_due_date IS NULL),
      paid_date = CASE WHEN p_next_due_date IS NULL THEN now() END,
      -- A closed bill stays on the day it was booked on.
      due_date = COALESCE(p_next_due_date, v_booked_on),
      amount = CASE WHEN v_one_time THEN p_amount ELSE amount END,
      original_amount = CASE WHEN v_one_time THEN p_original_amount ELSE original_amount END,
      exchange_rate = CASE WHEN v_one_time THEN p_exchange_rate ELSE exchange_rate END,
      remaining_occurrences = CASE
        WHEN recurrence_period = 'limited'
          THEN GREATEST(COALESCE(remaining_occurrences, 1) - 1, 0)
        ELSE remaining_occurrences
      END
  WHERE id = v_bill.id;

  RETURN jsonb_build_object('status', 'paid', 'due_date', v_booked_on);
END;
$$;

REVOKE ALL ON FUNCTION public.pay_bill(UUID, DATE, DATE, NUMERIC, TEXT, NUMERIC, NUMERIC)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pay_bill(UUID, DATE, DATE, NUMERIC, TEXT, NUMERIC, NUMERIC)
  TO authenticated;

COMMENT ON FUNCTION public.pay_bill(UUID, DATE, DATE, NUMERIC, TEXT, NUMERIC, NUMERIC) IS
  'Marks the instalment due on p_due_date paid and moves the bill to p_next_due_date, or closes it when that is NULL. Answers {"status": "paid", "due_date": the day it was booked on}. Writes nothing and answers "changed" when that instalment no longer waits, or "booked" when the bill already has an expense on that day.';

-- ---------------------------------------------------------------------------
-- 3. A paid bill's expense stays inside the family
-- ---------------------------------------------------------------------------
-- The two trigger functions on payment_history run with their owner's rights,
-- so RLS does not hold them back, and they went by the bill's id alone. Somebody
-- in another family who knew that id could name the bill in a history row or an
-- expense of their own, and so read its name, delete the expense it had, or keep
-- it from getting one. Nothing in the app or in `mcp` writes such rows, and now
-- they reach only the writer's own family.

-- The key of a bill's expense: one per family, bill and due date.
DROP INDEX public.idx_expenses_payment_occurrence;
CREATE UNIQUE INDEX idx_expenses_payment_occurrence
  ON public.expenses (payment_id, payment_due_date, family_id)
  WHERE source = 'payment';

-- As in 20261022120000_expenses_birthday_link.sql, but for the family.
CREATE OR REPLACE FUNCTION public.budget_expense_from_payment()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  pay public.payments%ROWTYPE;
BEGIN
  -- Only PAID occurrences become spend; canceled (skipped) ones don't.
  IF NEW.status IS DISTINCT FROM 'paid' THEN
    RETURN NEW;
  END IF;

  SELECT * INTO pay FROM public.payments
  WHERE id = NEW.payment_id AND family_id = NEW.family_id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.expenses (
    family_id, amount, currency, original_amount, exchange_rate,
    spent_on, category_id, note,
    source, payment_id, payment_due_date, activity_id, event_id, birthday_id
  )
  VALUES (
    NEW.family_id,
    NEW.amount,
    NEW.currency,
    NEW.original_amount,
    NEW.exchange_rate,
    NEW.due_date, pay.category_id, pay.name,
    'payment', NEW.payment_id, NEW.due_date, pay.activity_id, pay.event_id, pay.birthday_id
  )
  ON CONFLICT (payment_id, payment_due_date, family_id) WHERE source = 'payment' DO NOTHING;

  RETURN NEW;
END;
$$;

-- As in 20260715000000_budget_expenses.sql, but for the family.
CREATE OR REPLACE FUNCTION public.budget_expense_undo_payment()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- A history row that goes with its deleted bill leaves the expense: the
  -- money was spent. Only an undo, where the bill still exists, removes it.
  IF EXISTS (SELECT 1 FROM public.payments WHERE id = OLD.payment_id) THEN
    DELETE FROM public.expenses
    WHERE source = 'payment'
      AND family_id = OLD.family_id
      AND payment_id = OLD.payment_id
      AND payment_due_date = OLD.due_date;
  END IF;
  RETURN OLD;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. bump_ai_receipt_rate(): the AI apps' own limit
-- ---------------------------------------------------------------------------
-- The receipt-import function and its counter stay closed to connected apps
-- (20261219220818_ai_token_guards.sql), so an AI app cannot use up the
-- member's scans. `mcp` counts its own fetches here instead, 20 in 10 minutes,
-- before it asks the tax office for a receipt.
--
-- SECURITY DEFINER, because the table has no policies: nobody may read or
-- reset a counter. It runs only for a connected app with mcp's header; any
-- other caller is refused, so a stolen AI token cannot reach it.
ALTER TABLE public.receipt_import_rate
  ADD COLUMN IF NOT EXISTS ai_window_start TIMESTAMP WITH TIME ZONE,
  ADD COLUMN IF NOT EXISTS ai_calls INTEGER NOT NULL DEFAULT 0;

COMMENT ON COLUMN public.receipt_import_rate.ai_window_start IS
  'Start of the current 10-minute window for receipts fetched by AI apps. NULL until the first one.';
COMMENT ON COLUMN public.receipt_import_rate.ai_calls IS
  'Receipts AI apps fetched for this member in that window (bump_ai_receipt_rate).';

CREATE OR REPLACE FUNCTION public.bump_ai_receipt_rate()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_max CONSTANT INTEGER := 20;                     -- calls...
  v_window CONSTANT INTERVAL := INTERVAL '10 min';  -- ...per window
  v_calls INTEGER;
BEGIN
  IF NOT (public.is_oauth_client() AND private.is_mcp_request()) THEN
    RAISE EXCEPTION 'Only the mcp function counts AI receipts.' USING ERRCODE = '42501';
  END IF;

  -- `window_start` and `calls` are the member's own scans: untouched here.
  INSERT INTO public.receipt_import_rate AS r
    (user_id, window_start, calls, ai_window_start, ai_calls)
  VALUES (auth.uid(), now(), 0, now(), 1)
  ON CONFLICT (user_id) DO UPDATE SET
    ai_calls = CASE
      WHEN r.ai_window_start > now() - v_window THEN r.ai_calls + 1
      ELSE 1
    END,
    ai_window_start = CASE
      WHEN r.ai_window_start > now() - v_window THEN r.ai_window_start
      ELSE now()
    END
  RETURNING r.ai_calls INTO v_calls;

  RETURN v_calls <= v_max;
END;
$$;

REVOKE ALL ON FUNCTION public.bump_ai_receipt_rate() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.bump_ai_receipt_rate() TO authenticated;

COMMENT ON FUNCTION public.bump_ai_receipt_rate() IS
  'Counts one receipt an AI app fetches for the signed-in member. False once the 20 in 10 minutes are used up. Refuses every caller but the mcp edge function.';
