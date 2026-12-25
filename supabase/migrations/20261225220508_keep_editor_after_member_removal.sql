-- Removing a member, or giving them a login, is not an edit of their rows.
--
-- A row names a member through a foreign key to `profiles`, and the key follows
-- the profile: SET NULL when the member is removed, CASCADE when
-- manage-family-login moves the profile to the id of a new login. Both reach
-- the row as an UPDATE, which the triggers took for an edit by whoever was
-- signed in:
--   * Every row the member had added or changed, or that was theirs, said that
--     the admin who removed them had changed it just then. A termin that an AI
--     app had moved lost `via_client_id`.
--   * With nobody signed in, the trigger put the old id back. In a row that
--     named the member as its author and its last editor, as does every row
--     they added that nobody else changed since, that broke the key. So the
--     removal, or the new login, failed.
--
-- Now such an UPDATE changes the column it came for and nothing else. After a
-- removal that column is NULL, the unknown author that the app already shows
-- for rows older than the column (20260814140000_audit_actor_columns.sql).
--
-- Rows that already name the wrong editor stay as they are. For most of them
-- `audit_log` still knows who made the last change. `lists`, and the authors of
-- `tasks`, point at auth.users and not at `profiles`, so removing a member never
-- reached them.

-- ---------------------------------------------------------------------------
-- 1. Is this UPDATE the key's own?
-- ---------------------------------------------------------------------------
-- For BEFORE UPDATE triggers: pass TG_RELID and both rows. The key's UPDATE
-- changes a column that points at `profiles`, and the id it takes out has no
-- profile any more. An edit meets such an id only in a row where the flaw above
-- has left one, and does not pass for the key's even there:
--   * A statement that somebody sent runs the row's triggers at depth 1. The
--     key's runs them at depth 2, from inside its own trigger on `profiles`.
--   * A signed-in member does not see all of `profiles`, so there a missing
--     profile proves nothing. The key works as the owner of the table, who does.
--
-- Depth alone would not do: an edit that a trigger passes on, as from an
-- expense to its tip, is at depth 2 as well, and is stamped.

CREATE FUNCTION public.is_profile_key_update(table_id OID, old_row JSONB, new_row JSONB)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
BEGIN
  IF pg_trigger_depth() < 2 OR row_security_active('public.profiles') THEN
    RETURN FALSE;
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM pg_constraint fk
    JOIN pg_attribute col ON col.attrelid = fk.conrelid AND col.attnum = ANY (fk.conkey)
    WHERE fk.conrelid = table_id
      AND fk.confrelid = 'public.profiles'::regclass
      AND old_row ->> col.attname <> COALESCE(new_row ->> col.attname, '')
      AND NOT EXISTS (
        SELECT 1 FROM public.profiles WHERE id = (old_row ->> col.attname)::UUID)
  );
END;
$$;

COMMENT ON FUNCTION public.is_profile_key_update(OID, JSONB, JSONB) IS
  'For BEFORE UPDATE triggers: true when the UPDATE is a foreign key following a profile that was removed or moved to another id. That is nobody''s edit, so it is not stamped as one.';

-- ---------------------------------------------------------------------------
-- 2. The triggers that stamp an edit
-- ---------------------------------------------------------------------------
-- Each is otherwise unchanged from the migration named above it. Whoever
-- redefines one later keeps the first check in it, without which
-- supabase/tests/member_removal_verification.sql fails.

-- 20260130000000_initial_schema.sql
CREATE OR REPLACE FUNCTION public.update_updated_at_column()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF public.is_profile_key_update(TG_RELID, to_jsonb(OLD), to_jsonb(NEW)) THEN
    RETURN NEW;
  END IF;

  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

-- 20260814140000_audit_actor_columns.sql
CREATE OR REPLACE FUNCTION public.update_audit_actor()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF public.is_profile_key_update(TG_RELID, to_jsonb(OLD), to_jsonb(NEW)) THEN
    RETURN NEW;
  END IF;

  -- The COALESCE chain keeps a known author when the UPDATE comes from a
  -- connection with no uid (pg_cron re-anchoring a recurring payment, an edge
  -- function on the service role). Overwriting a real name with NULL there
  -- would lose information the row already had.
  NEW.updated_by_id = COALESCE(public.audit_actor_id(), OLD.updated_by_id, NEW.updated_by_id);
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.update_audit_actor() IS
  'BEFORE UPDATE: re-stamps updated_by_id, keeping the previous author when there is no acting user. Not when a foreign key follows a removed member (is_profile_key_update).';

-- 20261220134827_connected_app_writes.sql
CREATE OR REPLACE FUNCTION public.set_via_client_id()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND (auth.uid() IS NULL
          OR public.is_profile_key_update(TG_RELID, to_jsonb(OLD), to_jsonb(NEW))) THEN
    NEW.via_client_id = OLD.via_client_id;
  ELSE
    NEW.via_client_id = NULLIF(auth.jwt() ->> 'client_id', '');
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.set_via_client_id() IS
  'BEFORE INSERT OR UPDATE: stamps via_client_id with the connected app''s OAuth client_id, NULL for a change made in the app. Not when a foreign key follows a removed member (is_profile_key_update).';

-- 20260814120000_task_occurrence_actor.sql
CREATE OR REPLACE FUNCTION public.set_task_occurrence_actor()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND public.is_profile_key_update(TG_RELID, to_jsonb(OLD), to_jsonb(NEW)) THEN
    RETURN NEW;
  END IF;

  IF EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid()) THEN
    NEW.acted_by_person_id = auth.uid();
  ELSE
    NEW.acted_by_person_id = public.kid_profile_id();
  END IF;
  NEW.acted_at = NOW();
  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.set_task_occurrence_actor() IS
  'Stamps acted_by_person_id / acted_at on every write, but not when a foreign key follows a removed member (is_profile_key_update). SECURITY DEFINER to read profiles past RLS; falls back to kid_profile_id() because a child has no profiles row.';

-- 20260923081240_task_category.sql
CREATE OR REPLACE FUNCTION public.update_task_audit_fields()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  parent_scope TEXT;
BEGIN
  IF public.is_profile_key_update(TG_RELID, to_jsonb(OLD), to_jsonb(NEW)) THEN
    RETURN NEW;
  END IF;

  IF (NEW.category IS DISTINCT FROM OLD.category
      OR NEW.category_confidence IS DISTINCT FROM OLD.category_confidence)
     AND (to_jsonb(NEW) - 'category' - 'category_confidence')
       = (to_jsonb(OLD) - 'category' - 'category_confidence') THEN
    RETURN NEW;
  END IF;

  NEW.updated_at = NOW();
  NEW.updated_by_id = COALESCE(auth.uid(), OLD.updated_by_id, NEW.updated_by_id);

  IF NEW.name IS DISTINCT FROM OLD.name THEN
    NEW.category = NULL;
    NEW.category_confidence = NULL;
  END IF;

  IF NEW.list_id IS DISTINCT FROM OLD.list_id THEN
    IF NEW.list_id IS NOT NULL THEN
      SELECT l.scope INTO parent_scope FROM lists l WHERE l.id = NEW.list_id;
      IF parent_scope IS NOT NULL THEN
        NEW.scope = parent_scope;
      END IF;
    ELSIF NEW.owner_id IS NULL THEN
      NEW.owner_id = COALESCE(auth.uid(), OLD.created_by_id);
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. The triggers that pass an edit on to another row
-- ---------------------------------------------------------------------------
-- These run AFTER the UPDATE, and Postgres waits with them until the key is
-- done: at depth 1, as the signed-in member. is_profile_key_update() cannot
-- tell them anything, so each sees by itself that there is nothing to pass on.

-- 20260923081240_task_category.sql. An edit always moves the item's updated_at.
-- When nothing but the member who ticked it changed, nobody edited the item,
-- and the list was not used.
CREATE OR REPLACE FUNCTION public.bump_parent_list_on_item_change()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  old_list_id UUID;
  new_list_id UUID;
BEGIN
  IF TG_OP = 'UPDATE'
     AND (to_jsonb(NEW) - 'completed_by_person_id') = (to_jsonb(OLD) - 'completed_by_person_id') THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE'
     AND (NEW.category IS DISTINCT FROM OLD.category
          OR NEW.category_confidence IS DISTINCT FROM OLD.category_confidence)
     AND (to_jsonb(NEW) - 'category' - 'category_confidence')
       = (to_jsonb(OLD) - 'category' - 'category_confidence') THEN
    RETURN NULL;
  END IF;

  IF TG_OP <> 'INSERT' THEN
    old_list_id := OLD.list_id;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    new_list_id := NEW.list_id;
  END IF;

  -- A listless task has no parent to promote.
  IF old_list_id IS NULL AND new_list_id IS NULL THEN
    RETURN NULL;
  END IF;

  UPDATE lists
    SET updated_at = NOW(),
        updated_by_id = COALESCE(auth.uid(), updated_by_id)
    WHERE (old_list_id IS NOT NULL AND id = old_list_id)
       OR (new_list_id IS NOT NULL AND id = new_list_id);
  RETURN NULL;  -- AFTER trigger; return value ignored
END;
$$;

-- 20261026123105_expense_extras.sql. An extra that already agrees with its
-- expense is left alone. The key takes the member out of both at once, so by
-- now they agree.
CREATE OR REPLACE FUNCTION public.expense_extra_follow_parent()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  UPDATE public.expenses
  SET
    spent_on = NEW.spent_on,
    category_id = NEW.category_id,
    person_id = NEW.person_id,
    activity_id = NEW.activity_id,
    event_id = NEW.event_id,
    birthday_id = NEW.birthday_id
  WHERE parent_expense_id = NEW.id
    AND (spent_on, category_id, person_id, activity_id, event_id, birthday_id)
      IS DISTINCT FROM
      (NEW.spent_on, NEW.category_id, NEW.person_id, NEW.activity_id, NEW.event_id, NEW.birthday_id);
  RETURN NEW;
END;
$$;
