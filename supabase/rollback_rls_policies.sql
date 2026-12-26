-- Emergency Rollback Script: Disables RLS on all public tables and removes helper functions.
-- Kept outside supabase/migrations/ so migration runners do not execute it automatically.

BEGIN;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
  LOOP
    EXECUTE format('ALTER TABLE public.%I DISABLE ROW LEVEL SECURITY;', r.tablename);
  END LOOP;
END $$;

DROP FUNCTION IF EXISTS public.can_access_subscription(uuid);
DROP FUNCTION IF EXISTS public.can_access_gym(bigint);
DROP FUNCTION IF EXISTS public.is_super_admin();

COMMIT;
