-- ---------------------------------------------------------------------------
-- Bills and incomes through `mcp` (plan 019, 7.7)
-- ---------------------------------------------------------------------------
-- 20261223173542_connected_app_more_writes.sql let a connected app (an AI app
-- signed in through the OAuth server) mark a bill paid, through the `mcp` edge
-- function only. The next tools add, change, move and skip a bill, confirm an
-- expected income, add a one-off one and correct one. This migration opens
-- exactly the writes those tools make:
--
--   1. The write set grows, with the same header rule as before:
--        INSERT: payments, payment_participants, payment_overrides,
--                income_entries
--        UPDATE: payment_overrides, income_entries
--      `incomes`, the regular incomes themselves, stays closed: they are set up
--      in the app. "Connected apps: deletes" stays closed on every table, mcp
--      included.
--   2. skip_bill() runs for an AI app too.
--   3. payment_overrides gets an author and the connected-app mark, so the app
--      can say who moved an instalment or cancelled a one-time bill.
--
-- Nothing the app or a kid session does works differently.

-- ---------------------------------------------------------------------------
-- 1. The write set
-- ---------------------------------------------------------------------------
-- As in 20261220134827_connected_app_writes.sql: ALTER keeps each policy's name,
-- command and RESTRICTIVE kind, and `NOT is_oauth_client()` stays first, so an
-- app or kid session never runs the Vault read behind is_mcp_request().
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'payments',
    'payment_participants',
    'payment_overrides',
    'income_entries'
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

  FOREACH t IN ARRAY ARRAY[
    'payment_overrides',
    'income_entries'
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
-- 2. skip_bill(), for AI apps as well
-- ---------------------------------------------------------------------------
-- The same as in 20261223203746_bills_in_one_call.sql, without the refusal. As
-- in pay_bill(), an AI app never deletes, so the row that moved the instalment
-- stays, and a bill that an AI app closes moves to the day that instalment was
-- moved to, or the row that stayed would still show it as moved. Undoing the
-- skip in the app puts the bill back on its own date, still moved.
--
-- A connected app's token without mcp's header finds no bill to lock, so it
-- gets 'changed', as from pay_bill().
CREATE OR REPLACE FUNCTION public.skip_bill(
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
  v_ai_app BOOLEAN := public.is_oauth_client();
  v_bill public.payments%ROWTYPE;
  v_action TEXT;
  v_moved_to DATE;
  v_skipped_on DATE;
BEGIN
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

  v_skipped_on := COALESCE(v_moved_to, v_bill.due_date);
  INSERT INTO public.payment_history (
    payment_id, family_id, name, amount, due_date, occurrence_date, status, note
  )
  VALUES (
    v_bill.id, v_bill.family_id, v_bill.name, v_bill.amount,
    v_skipped_on, v_bill.due_date, 'canceled', p_reason
  );

  IF NOT v_ai_app THEN
    DELETE FROM public.payment_overrides
    WHERE payment_id = v_bill.id AND occurrence_date = v_bill.due_date;
  END IF;

  -- A skipped last instalment closes the bill with no paid_date, like its entry.
  UPDATE public.payments
  SET is_paid = (p_next_due_date IS NULL),
      due_date = COALESCE(p_next_due_date, CASE WHEN v_ai_app THEN v_skipped_on ELSE due_date END),
      remaining_occurrences = CASE
        WHEN recurrence_period = 'limited'
          THEN GREATEST(COALESCE(remaining_occurrences, 1) - 1, 0)
        ELSE remaining_occurrences
      END
  WHERE id = v_bill.id;

  RETURN jsonb_build_object('status', 'skipped');
END;
$$;

COMMENT ON FUNCTION public.skip_bill(UUID, DATE, DATE, TEXT) IS
  'Skips the instalment due on p_due_date and moves the bill to p_next_due_date, or closes it when that is NULL. Answers {"status": "skipped"}, or writes nothing and answers "changed" when that instalment no longer waits.';

-- ---------------------------------------------------------------------------
-- 3. A moved or cancelled instalment gets an author and the mark
-- ---------------------------------------------------------------------------
-- As activity_overrides got them in 20261220134827_connected_app_writes.sql,
-- with the same trigger functions, and for the same reason no audit trigger:
-- "Vrati datum" and "Vrati plaćanje" delete the row. No backfill either, because
-- nothing records who wrote the existing rows.
ALTER TABLE public.payment_overrides
  ADD COLUMN created_by_id UUID,
  ADD COLUMN updated_by_id UUID,
  ADD COLUMN via_client_id TEXT,
  ADD CONSTRAINT payment_overrides_created_by_id_fkey
    FOREIGN KEY (created_by_id) REFERENCES public.profiles(id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT payment_overrides_updated_by_id_fkey
    FOREIGN KEY (updated_by_id) REFERENCES public.profiles(id)
    ON DELETE SET NULL ON UPDATE CASCADE;

COMMENT ON COLUMN public.payment_overrides.created_by_id IS
  'Who created this row (profiles.id). NULL for rows older than this column.';
COMMENT ON COLUMN public.payment_overrides.updated_by_id IS
  'Who last changed this row (profiles.id). Equals created_by_id until the first edit.';
COMMENT ON COLUMN public.payment_overrides.via_client_id IS
  'The OAuth client_id of the connected app (AI app) that made the last change, from the signed token. NULL when the last change was made in the app.';

CREATE TRIGGER set_audit_actor
  BEFORE INSERT ON public.payment_overrides
  FOR EACH ROW EXECUTE FUNCTION public.set_audit_actor();

CREATE TRIGGER update_audit_actor
  BEFORE UPDATE ON public.payment_overrides
  FOR EACH ROW EXECUTE FUNCTION public.update_audit_actor();

CREATE TRIGGER set_via_client_id
  BEFORE INSERT OR UPDATE ON public.payment_overrides
  FOR EACH ROW EXECUTE FUNCTION public.set_via_client_id();
