-- Turning a member's login off keeps their tasks, except the private ones that
-- are in no list, and a child can tick a one-off task that is in a list.
--
-- "Ugasi nalog" deletes the login from auth.users, and `lists` and `tasks`
-- hung on it in two ways:
--   * `tasks.owner_id` was ON DELETE CASCADE, so every task the member had
--     added went with the login.
--   * "Who added this" and "who changed it last" named the login, not the
--     member, so deleting it changed those rows as well. For a task in a list
--     bump_parent_list_on_item_change() then stopped the whole thing: the auth
--     server works with `search_path = auth`, where there is no `lists`, and
--     has no right to write to it either.
--
-- A child in kid mode met the same function: kid_complete_task() has an empty
-- search_path, so ticking a one-off task in a list failed. Naming the schema
-- alone would only have moved the problem: the tick would leave the child's
-- hidden login on the task and the list, and the kid mode could not be turned
-- off any more.
--
-- Now the authors are members, as they are for bills and events. A login is
-- only the owner, and one that still owns something cannot be deleted.

-- ---------------------------------------------------------------------------
-- 1. A login that still owns a list or a task stays
-- ---------------------------------------------------------------------------
-- manage-family-login gives them to the admin first, and deletes the private
-- tasks that are in no list. Should it ever miss one, the login is not deleted
-- and the admin can try again. CASCADE deleted every task and told nobody.

ALTER TABLE public.lists
  DROP CONSTRAINT lists_owner_id_fkey,
  ADD CONSTRAINT lists_owner_id_fkey
    FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE RESTRICT;

ALTER TABLE public.tasks
  DROP CONSTRAINT tasks_owner_id_fkey,
  ADD CONSTRAINT tasks_owner_id_fkey
    FOREIGN KEY (owner_id) REFERENCES auth.users(id) ON DELETE RESTRICT;

COMMENT ON COLUMN public.tasks.owner_id IS
  'The login of the creator, or of the admin who turned that login off. The access guard for a listless personal task; for a task inside a list the RLS arm ignores it.';

-- ---------------------------------------------------------------------------
-- 2. The authors are members
-- ---------------------------------------------------------------------------
-- The same keys as in 20260814140000_audit_actor_columns.sql, which explains
-- them: a removed member becomes an unknown author, and a new login takes the
-- member's rows along.

ALTER TABLE public.lists
  DROP CONSTRAINT lists_updated_by_id_fkey;
ALTER TABLE public.tasks
  DROP CONSTRAINT tasks_created_by_id_fkey,
  DROP CONSTRAINT tasks_updated_by_id_fkey;

-- Ids that are no member's: the hidden login of a child who ticked a task,
-- which `kid_access` knows, and logins that are gone, of which nothing says
-- whose they were. This is not an edit, so the triggers stay out of it.
ALTER TABLE public.lists DISABLE TRIGGER USER;
ALTER TABLE public.tasks DISABLE TRIGGER USER;

UPDATE public.lists
SET updated_by_id = NULL
WHERE updated_by_id NOT IN (SELECT id FROM public.profiles);

UPDATE public.tasks
SET created_by_id = NULL
WHERE created_by_id NOT IN (SELECT id FROM public.profiles);

UPDATE public.tasks
SET updated_by_id = (SELECT profile_id FROM public.kid_access WHERE auth_user_id = tasks.updated_by_id)
WHERE updated_by_id NOT IN (SELECT id FROM public.profiles);

ALTER TABLE public.lists ENABLE TRIGGER USER;
ALTER TABLE public.tasks ENABLE TRIGGER USER;

ALTER TABLE public.lists
  ADD CONSTRAINT lists_updated_by_id_fkey
    FOREIGN KEY (updated_by_id) REFERENCES public.profiles(id)
    ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE public.tasks
  ADD CONSTRAINT tasks_created_by_id_fkey
    FOREIGN KEY (created_by_id) REFERENCES public.profiles(id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT tasks_updated_by_id_fkey
    FOREIGN KEY (updated_by_id) REFERENCES public.profiles(id)
    ON DELETE SET NULL ON UPDATE CASCADE;

COMMENT ON COLUMN public.lists.updated_by_id IS
  'Who last changed this list or a task in it (profiles.id). NULL when nobody knows.';
COMMENT ON COLUMN public.tasks.created_by_id IS
  'Who added this task (profiles.id). NULL when nobody knows.';
COMMENT ON COLUMN public.tasks.updated_by_id IS
  'Who last changed this task (profiles.id), a child who ticked it included. NULL when nobody knows.';

-- ---------------------------------------------------------------------------
-- 3. The triggers
-- ---------------------------------------------------------------------------
-- Each is otherwise unchanged from the migration named above it. They take the
-- author from audit_actor_id(): a child's session is a hidden login, and
-- auth.uid() would name that instead of the child. set_task_defaults() keeps
-- auth.uid(), because a child never adds a task and the login of anybody else
-- has the id of their profile.

-- 20260923085420_list_shopping_detection.sql
CREATE OR REPLACE FUNCTION public.update_list_audit_fields()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF public.is_profile_key_update(TG_RELID, to_jsonb(OLD), to_jsonb(NEW)) THEN
    RETURN NEW;
  END IF;

  -- manage-family-login gives the list to the admin when its owner's login
  -- goes. Nobody edited it.
  IF auth.uid() IS NULL AND (to_jsonb(NEW) - 'owner_id') = (to_jsonb(OLD) - 'owner_id') THEN
    RETURN NEW;
  END IF;

  IF (to_jsonb(NEW) -> 'shopping_likelihood') IS DISTINCT FROM (to_jsonb(OLD) -> 'shopping_likelihood')
     OR (to_jsonb(NEW) -> 'shopping_checked_items') IS DISTINCT FROM (to_jsonb(OLD) -> 'shopping_checked_items')
     OR (to_jsonb(NEW) -> 'aisle_suggestion_dismissed') IS DISTINCT FROM (to_jsonb(OLD) -> 'aisle_suggestion_dismissed') THEN
    IF (to_jsonb(NEW) - 'shopping_likelihood' - 'shopping_checked_items' - 'aisle_suggestion_dismissed')
       = (to_jsonb(OLD) - 'shopping_likelihood' - 'shopping_checked_items' - 'aisle_suggestion_dismissed') THEN
      RETURN NEW;
    END IF;
  END IF;

  NEW.updated_at = NOW();
  NEW.updated_by_id = COALESCE(public.audit_actor_id(), OLD.updated_by_id, NEW.updated_by_id);
  RETURN NEW;
END;
$$;

-- 20261225220508_keep_editor_after_member_removal.sql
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

  -- A task that goes to the admin was not edited either.
  IF auth.uid() IS NULL AND (to_jsonb(NEW) - 'owner_id') = (to_jsonb(OLD) - 'owner_id') THEN
    RETURN NEW;
  END IF;

  IF (NEW.category IS DISTINCT FROM OLD.category
      OR NEW.category_confidence IS DISTINCT FROM OLD.category_confidence)
     AND (to_jsonb(NEW) - 'category' - 'category_confidence')
       = (to_jsonb(OLD) - 'category' - 'category_confidence') THEN
    RETURN NEW;
  END IF;

  NEW.updated_at = NOW();
  NEW.updated_by_id = COALESCE(public.audit_actor_id(), OLD.updated_by_id, NEW.updated_by_id);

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

-- 20261225220508_keep_editor_after_member_removal.sql. It used to run with the
-- search_path of whoever wrote the task, and now has its own. An edit always
-- moves the item's updated_at. When nothing but a member or the owner changed,
-- nobody edited the item, and the list was not used.
CREATE OR REPLACE FUNCTION public.bump_parent_list_on_item_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  people CONSTANT TEXT[] := ARRAY['completed_by_person_id', 'created_by_id', 'updated_by_id', 'owner_id'];
  old_list_id UUID;
  new_list_id UUID;
BEGIN
  IF TG_OP = 'UPDATE' AND (to_jsonb(NEW) - people) = (to_jsonb(OLD) - people) THEN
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

  UPDATE public.lists
    SET updated_at = NOW(),
        updated_by_id = COALESCE(public.audit_actor_id(), updated_by_id)
    WHERE (old_list_id IS NOT NULL AND id = old_list_id)
       OR (new_list_id IS NOT NULL AND id = new_list_id);
  RETURN NULL;  -- AFTER trigger; return value ignored
END;
$$;
