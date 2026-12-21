-- ---------------------------------------------------------------------------
-- Writes through `mcp`, and the connected-app mark (plan 019, 7.1)
-- ---------------------------------------------------------------------------
-- 20261219220818_ai_token_guards.sql left a connected app's token (an AI app
-- signed in through the OAuth server) able to read through the `mcp` edge
-- function and to write nothing at all. The write tools of plan 019 (7.3) add
-- events, tasks and expenses, move, cancel and restore events, and move or
-- cancel one termin of an activity. This migration opens exactly the writes
-- those tools make, and marks what a connected app changed:
--
--   1. "Connected apps: inserts" and "Connected apps: updates" pass with mcp's
--      secret header on the tables mcp writes, and only there:
--        INSERT: events, event_participants, tasks, task_assignees, expenses,
--                activity_overrides
--        UPDATE: events, activity_overrides, and lists, only because
--                bump_parent_list_on_item_change bumps the parent list when a
--                task lands in it.
--      "Connected apps: deletes" stays closed on every table, mcp included.
--      The policies are not simply dropped: a raw token would then write every
--      column of those tables straight through the REST API, and on `lists` it
--      could rename a list, set an auto-delete window that purges ticked items,
--      or make a family list personal. With the header, only mcp's code
--      decides which columns and values are written.
--   2. audit_log.via_client_id records the OAuth client behind a change, from
--      the signed token, never from a tool argument. The app shows "preko
--      povezane aplikacije" next to the member's name when it is set.
--   3. events.reschedule_reason joins the event's change history.
--   4. activity_overrides gets an author (created_by_id, updated_by_id) and the
--      same mark (via_client_id), so the termin dialog can say who changed a
--      termin and whether a connected app did it. It gets no audit trigger:
--      the history view looks a record up by id, and "Vrati u redovan termin"
--      deletes the row.
--
-- Nothing else changes: no new table, no new operation. The write tools, the
-- app's caption and the history line are plan 019's PR 3.

-- ---------------------------------------------------------------------------
-- 1. The write set: inserts and updates pass with mcp's header
-- ---------------------------------------------------------------------------
-- ALTER keeps each policy's name, command and RESTRICTIVE kind. Keep
-- `NOT is_oauth_client()` first: an app or kid session passes on it and never
-- runs the Vault read behind is_mcp_request().
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'events',
    'event_participants',
    'tasks',
    'task_assignees',
    'expenses',
    'activity_overrides'
  ] LOOP
    EXECUTE format(
      'ALTER POLICY "Connected apps: inserts" ON public.%I
         WITH CHECK ((NOT (SELECT public.is_oauth_client())) OR (SELECT private.is_mcp_request()))',
      t
    );
    EXECUTE format(
      'COMMENT ON POLICY "Connected apps: inserts" ON public.%I IS %L',
      t,
      'A connected app (AI app) inserts here only through the mcp edge function, which sends the secret header and writes only what the app would. See 20261220134827_connected_app_writes.sql.'
    );
  END LOOP;

  FOREACH t IN ARRAY ARRAY[
    'events',
    'activity_overrides',
    'lists'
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
      CASE t
        WHEN 'lists' THEN
          'A connected app (AI app) updates a list only through the mcp edge function, and only because adding a task bumps its list (bump_parent_list_on_item_change). See 20261220134827_connected_app_writes.sql.'
        ELSE
          'A connected app (AI app) updates here only through the mcp edge function, which sends the secret header and writes only what the app would. See 20261220134827_connected_app_writes.sql.'
      END
    );
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 2. The change history marks connected apps
-- ---------------------------------------------------------------------------
ALTER TABLE public.audit_log ADD COLUMN IF NOT EXISTS via_client_id TEXT;

COMMENT ON COLUMN public.audit_log.via_client_id IS
  'The OAuth client_id of the connected app (AI app) that made this change, from the signed token. NULL for a change made in the app.';

-- Recreated from 20260814160000_audit_school_and_receipts.sql. The only change
-- is via_client_id. An app or kid session has no client_id claim, so it stays
-- NULL for them.
CREATE OR REPLACE FUNCTION public.log_audit_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  actor    UUID;
  old_json JSONB;
  new_json JSONB;
  subject  JSONB;
  diff     JSONB := '{}'::JSONB;
  col      TEXT;
  fam      UUID;
  ent      UUID;
  act      TEXT;
BEGIN
  actor := public.audit_actor_id();
  IF actor IS NULL THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'DELETE' THEN
    old_json := to_jsonb(OLD);
    act := 'delete';
  ELSIF TG_OP = 'INSERT' THEN
    new_json := to_jsonb(NEW);
    act := 'create';
  ELSE
    old_json := to_jsonb(OLD);
    new_json := to_jsonb(NEW);
    act := 'update';
  END IF;

  subject := COALESCE(new_json, old_json);
  fam := NULLIF(subject ->> 'family_id', '')::UUID;
  IF fam IS NULL THEN
    RETURN NULL;
  END IF;

  ent := COALESCE(
    NULLIF(subject ->> 'id', '')::UUID,
    NULLIF(subject ->> 'person_id', '')::UUID,
    fam);

  IF act = 'update' THEN
    FOREACH col IN ARRAY public.audit_columns(TG_TABLE_NAME) LOOP
      IF (old_json -> col) IS DISTINCT FROM (new_json -> col) THEN
        diff := diff || jsonb_build_object(
          col, jsonb_build_array(old_json -> col, new_json -> col));
      END IF;
    END LOOP;
    IF diff = '{}'::JSONB THEN
      RETURN NULL;
    END IF;
  END IF;

  INSERT INTO audit_log (
    family_id, entity_type, entity_id, action, actor_id,
    visibility, owner_id, label, changes, via_client_id
  )
  VALUES (
    fam,
    TG_TABLE_NAME,
    ent,
    act,
    actor,
    CASE WHEN subject ->> 'scope' = 'personal' THEN 'owner' ELSE 'family' END,
    COALESCE(
      NULLIF(subject ->> 'owner_id', '')::UUID,
      NULLIF(subject ->> 'created_by_id', '')::UUID),
    -- `subject` is the receipt's shop, `merchant` the expense's; a timetable
    -- entry is named by what is taught in it.
    COALESCE(
      subject ->> 'name',
      subject ->> 'subject',
      subject ->> 'store_name',
      subject ->> 'merchant',
      subject ->> 'note'),
    CASE WHEN act = 'update' THEN diff ELSE NULL END,
    -- The connected app behind this change: only the OAuth server puts a
    -- client_id on a token, and the token is signed, so no tool argument can
    -- set or clear it.
    NULLIF(auth.jwt() ->> 'client_id', '')
  );

  RETURN NULL;
EXCEPTION
  WHEN OTHERS THEN
    RAISE WARNING 'audit_log write failed for % on %: %', TG_OP, TG_TABLE_NAME, SQLERRM;
    RETURN NULL;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. The move reason is history too
-- ---------------------------------------------------------------------------
-- Recreated from 20260814160000_audit_school_and_receipts.sql, whole body,
-- because CREATE OR REPLACE takes the whole body. The changes are
-- 'reschedule_reason' on events, and a fixed search_path, which the database
-- advisors asked for (the body names no table, so nothing else moves). Keep in
-- sync with AUDIT_FIELDS in src/components/common/auditFields.ts, which
-- decides what is SHOWN.
CREATE OR REPLACE FUNCTION public.audit_columns(subject TEXT)
RETURNS TEXT[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE subject
    WHEN 'payments' THEN ARRAY[
      'name', 'description', 'amount', 'currency', 'due_date', 'category_id',
      'is_paid', 'is_paused', 'is_recurring', 'recurrence_period',
      'recurrence_interval', 'remind_days_before']
    WHEN 'events' THEN ARRAY[
      'name', 'description', 'notes', 'date', 'end_date', 'start_time',
      'end_time', 'canceled_at', 'cancel_reason', 'reschedule_reason',
      'remind_minutes_before']
    WHEN 'expenses' THEN ARRAY[
      'amount', 'currency', 'spent_on', 'category_id', 'person_id', 'note',
      'merchant']
    WHEN 'activities' THEN ARRAY[
      'name', 'description', 'notes', 'active_from', 'active_to', 'is_paused',
      'remind_minutes_before']
    WHEN 'birthdays' THEN ARRAY['name', 'description', 'birth_date']
    WHEN 'incomes' THEN ARRAY[
      'name', 'amount', 'person_id', 'day_of_month', 'is_recurring', 'active']
    WHEN 'income_entries' THEN ARRAY[
      'name', 'amount', 'month', 'received_on', 'person_id', 'note',
      'is_one_time']
    WHEN 'tasks' THEN ARRAY[
      'name', 'description', 'due_date', 'due_time', 'list_id',
      'recurrence_period', 'recurrence_interval', 'recurrence_until',
      'completion_mode', 'remind_minutes_before', 'remind_days_before']
    WHEN 'lists' THEN ARRAY[
      'name', 'description', 'scope', 'smart_sort_enabled',
      'auto_delete_completed_after_hours']
    WHEN 'expense_categories' THEN ARRAY['name', 'color', 'icon', 'monthly_limit']
    -- Škola
    WHEN 'school_timetable_entries' THEN ARRAY[
      'subject', 'room', 'day_of_week', 'period_index', 'variant', 'person_id']
    WHEN 'school_breaks' THEN ARRAY[
      'name', 'start_month', 'start_day', 'end_month', 'end_day']
    WHEN 'bell_schedules' THEN ARRAY[
      'period_minutes', 'small_break_minutes', 'big_break_minutes',
      'max_periods', 'morning_start', 'afternoon_start']
    WHEN 'school_shift_anchors' THEN ARRAY[
      'anchor_week_start', 'anchor_shift', 'flip_interval_weeks',
      'is_alternating', 'fixed_time_band']
    -- Računi. `checked_at` is written by the refresh job, not by a person, and
    -- `receipt_url` never changes after import.
    WHEN 'receipts' THEN ARRAY[
      'merchant', 'store_name', 'total_amount', 'issued_on']
    ELSE ARRAY[]::TEXT[]
  END
$$;

COMMENT ON FUNCTION public.audit_columns(TEXT) IS
  'The columns audit_log records per table. A table missing here logs nothing.';

-- ---------------------------------------------------------------------------
-- 4. Termin changes get an author and the mark
-- ---------------------------------------------------------------------------
-- The author columns have the shape of 20260814140000_audit_actor_columns.sql:
-- REFERENCES profiles (a member without a login can be the author), ON UPDATE
-- CASCADE (promoting a member rewrites profiles.id), ON DELETE SET NULL
-- (removing a member keeps the row), and no backfill, because nothing records
-- who wrote the existing rows.
ALTER TABLE public.activity_overrides
  ADD COLUMN IF NOT EXISTS created_by_id UUID,
  ADD COLUMN IF NOT EXISTS updated_by_id UUID,
  ADD COLUMN IF NOT EXISTS via_client_id TEXT;

ALTER TABLE public.activity_overrides
  DROP CONSTRAINT IF EXISTS activity_overrides_created_by_id_fkey,
  DROP CONSTRAINT IF EXISTS activity_overrides_updated_by_id_fkey;

ALTER TABLE public.activity_overrides
  ADD CONSTRAINT activity_overrides_created_by_id_fkey
    FOREIGN KEY (created_by_id) REFERENCES public.profiles(id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT activity_overrides_updated_by_id_fkey
    FOREIGN KEY (updated_by_id) REFERENCES public.profiles(id)
    ON DELETE SET NULL ON UPDATE CASCADE;

COMMENT ON COLUMN public.activity_overrides.created_by_id IS
  'Who created this row (profiles.id). NULL for rows written before plan 019 or by the service role.';
COMMENT ON COLUMN public.activity_overrides.updated_by_id IS
  'Who last changed this row (profiles.id). Equals created_by_id until the first edit.';
COMMENT ON COLUMN public.activity_overrides.via_client_id IS
  'The OAuth client_id of the connected app (AI app) that made the last change, from the signed token. NULL when the last change was made in the app.';

DROP TRIGGER IF EXISTS set_audit_actor ON public.activity_overrides;
CREATE TRIGGER set_audit_actor
  BEFORE INSERT ON public.activity_overrides
  FOR EACH ROW EXECUTE FUNCTION public.set_audit_actor();

DROP TRIGGER IF EXISTS update_audit_actor ON public.activity_overrides;
CREATE TRIGGER update_audit_actor
  BEFORE UPDATE ON public.activity_overrides
  FOR EACH ROW EXECUTE FUNCTION public.update_audit_actor();

-- Stamps the mark from the token on every write, so a change in the app (no
-- client_id) clears it. A write with no acting user at all (the service role,
-- or the ON UPDATE CASCADE when a member is promoted) keeps the previous mark,
-- the rule update_audit_actor() follows for the author. Invoker rights and only
-- the row's own column, like the actor triggers: never SECURITY DEFINER.
CREATE OR REPLACE FUNCTION public.set_via_client_id()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND auth.uid() IS NULL THEN
    NEW.via_client_id = OLD.via_client_id;
  ELSE
    NEW.via_client_id = NULLIF(auth.jwt() ->> 'client_id', '');
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.set_via_client_id() IS
  'BEFORE INSERT OR UPDATE: stamps via_client_id with the connected app''s OAuth client_id, NULL for a change made in the app.';

DROP TRIGGER IF EXISTS set_via_client_id ON public.activity_overrides;
CREATE TRIGGER set_via_client_id
  BEFORE INSERT OR UPDATE ON public.activity_overrides
  FOR EACH ROW EXECUTE FUNCTION public.set_via_client_id();
