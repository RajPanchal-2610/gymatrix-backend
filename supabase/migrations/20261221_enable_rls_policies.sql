BEGIN;

-- =========================================================
-- 1. HELPER FUNCTIONS (SECURITY DEFINER to avoid RLS recursion)
-- =========================================================

CREATE OR REPLACE FUNCTION public.is_super_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.user_roles ur
    JOIN public.roles r ON r.id = ur.role_id
    WHERE ur.user_id = auth.uid()
      AND r.name = 'SUPER_ADMIN'
      AND COALESCE(ur.is_active, true) = true
      AND COALESCE(ur.is_deleted, false) = false
  );
$$;

CREATE OR REPLACE FUNCTION public.can_access_gym(target_gym_id bigint)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    public.is_super_admin()
    OR EXISTS (
      SELECT 1
      FROM public.gyms g
      WHERE g.id = target_gym_id
        AND g.owner_id = auth.uid()
    )
    OR EXISTS (
      SELECT 1
      FROM public.gym_staff gs
      WHERE gs.gym_id = target_gym_id
        AND gs.user_id = auth.uid()
        AND LOWER(COALESCE(gs.status, '')) = 'active'
        AND COALESCE(gs.is_deleted, false) = false
        AND COALESCE(gs.allow_login, false) = true
    );
$$;

CREATE OR REPLACE FUNCTION public.can_access_subscription(target_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    public.is_super_admin()
    OR target_user_id = auth.uid()
    OR EXISTS (
      SELECT 1
      FROM public.gyms g
      JOIN public.gym_staff gs ON gs.gym_id = g.id
      WHERE g.owner_id = target_user_id
        AND gs.user_id = auth.uid()
        AND LOWER(COALESCE(gs.status, '')) = 'active'
        AND COALESCE(gs.is_deleted, false) = false
        AND COALESCE(gs.allow_login, false) = true
    );
$$;

-- =========================================================
-- 2. USER & AUTH-ADJACENT TABLES
-- =========================================================

-- profiles
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "profiles_select" ON public.profiles;
CREATE POLICY "profiles_select" ON public.profiles FOR SELECT TO authenticated
  USING (auth.uid() = user_id OR public.is_super_admin());
DROP POLICY IF EXISTS "profiles_insert" ON public.profiles;
CREATE POLICY "profiles_insert" ON public.profiles FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id OR public.is_super_admin());
DROP POLICY IF EXISTS "profiles_update" ON public.profiles;
CREATE POLICY "profiles_update" ON public.profiles FOR UPDATE TO authenticated
  USING (auth.uid() = user_id OR public.is_super_admin())
  WITH CHECK (auth.uid() = user_id OR public.is_super_admin());

-- user_roles & roles (used by PrivateRoute.tsx)
ALTER TABLE public.user_roles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "user_roles_select" ON public.user_roles;
CREATE POLICY "user_roles_select" ON public.user_roles FOR SELECT TO authenticated
  USING (auth.uid() = user_id OR public.is_super_admin());

ALTER TABLE public.roles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "roles_select" ON public.roles;
CREATE POLICY "roles_select" ON public.roles FOR SELECT TO authenticated
  USING (true);

-- push_subscriptions
ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Users can insert their own push subscriptions" ON public.push_subscriptions;
CREATE POLICY "Users can insert their own push subscriptions" ON public.push_subscriptions
  FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can select their own push subscriptions" ON public.push_subscriptions;
CREATE POLICY "Users can select their own push subscriptions" ON public.push_subscriptions
  FOR SELECT TO authenticated USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can update their own push subscriptions" ON public.push_subscriptions;
CREATE POLICY "Users can update their own push subscriptions" ON public.push_subscriptions
  FOR UPDATE TO authenticated USING (auth.uid() = user_id);
DROP POLICY IF EXISTS "Users can delete their own push subscriptions" ON public.push_subscriptions;
CREATE POLICY "Users can delete their own push subscriptions" ON public.push_subscriptions
  FOR DELETE TO authenticated USING (auth.uid() = user_id);

-- trainer_leads
ALTER TABLE public.trainer_leads ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "trainer_leads_insert_public" ON public.trainer_leads;
CREATE POLICY "trainer_leads_insert_public" ON public.trainer_leads
  FOR INSERT TO anon, authenticated WITH CHECK (trainer_id IS NOT NULL);
DROP POLICY IF EXISTS "trainer_leads_manage_owner" ON public.trainer_leads;
CREATE POLICY "trainer_leads_manage_owner" ON public.trainer_leads
  FOR ALL TO authenticated
  USING (auth.uid() = trainer_id OR public.is_super_admin())
  WITH CHECK (auth.uid() = trainer_id OR public.is_super_admin());

-- =========================================================
-- 3. CATALOG & PUBLIC TABLES
-- =========================================================

ALTER TABLE public.plans ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "plans_select" ON public.plans;
CREATE POLICY "plans_select" ON public.plans FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS "plans_admin" ON public.plans;
CREATE POLICY "plans_admin" ON public.plans FOR ALL TO authenticated
  USING (public.is_super_admin()) WITH CHECK (public.is_super_admin());

ALTER TABLE public.plan_prices ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "plan_prices_select" ON public.plan_prices;
CREATE POLICY "plan_prices_select" ON public.plan_prices FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS "plan_prices_admin" ON public.plan_prices;
CREATE POLICY "plan_prices_admin" ON public.plan_prices FOR ALL TO authenticated
  USING (public.is_super_admin()) WITH CHECK (public.is_super_admin());

ALTER TABLE public.plan_features ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "plan_features_select" ON public.plan_features;
CREATE POLICY "plan_features_select" ON public.plan_features FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS "plan_features_admin" ON public.plan_features;
CREATE POLICY "plan_features_admin" ON public.plan_features FOR ALL TO authenticated
  USING (public.is_super_admin()) WITH CHECK (public.is_super_admin());

ALTER TABLE public.features ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "features_select" ON public.features;
CREATE POLICY "features_select" ON public.features FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS "features_admin" ON public.features;
CREATE POLICY "features_admin" ON public.features FOR ALL TO authenticated
  USING (public.is_super_admin()) WITH CHECK (public.is_super_admin());

ALTER TABLE public.coupons ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "coupons_select" ON public.coupons;
CREATE POLICY "coupons_select" ON public.coupons FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS "coupons_admin" ON public.coupons;
CREATE POLICY "coupons_admin" ON public.coupons FOR ALL TO authenticated
  USING (public.is_super_admin()) WITH CHECK (public.is_super_admin());

ALTER TABLE public.contact_messages ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "contact_messages_insert" ON public.contact_messages;
CREATE POLICY "contact_messages_insert" ON public.contact_messages
  FOR INSERT TO anon, authenticated WITH CHECK (true);
DROP POLICY IF EXISTS "contact_messages_admin" ON public.contact_messages;
CREATE POLICY "contact_messages_admin" ON public.contact_messages
  FOR SELECT TO authenticated USING (public.is_super_admin());

-- =========================================================
-- 4. SUBSCRIPTIONS (Owner + Staff read; Super Admin/Backend write)
-- =========================================================

ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "subscriptions_select" ON public.subscriptions;
CREATE POLICY "subscriptions_select" ON public.subscriptions FOR SELECT TO authenticated
  USING (public.can_access_subscription(user_id));
DROP POLICY IF EXISTS "subscriptions_admin" ON public.subscriptions;
CREATE POLICY "subscriptions_admin" ON public.subscriptions FOR ALL TO authenticated
  USING (public.is_super_admin()) WITH CHECK (public.is_super_admin());

ALTER TABLE public.subscription_addons ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "subscription_addons_select" ON public.subscription_addons;
CREATE POLICY "subscription_addons_select" ON public.subscription_addons FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.subscriptions s
    WHERE s.id = subscription_id AND public.can_access_subscription(s.user_id)
  ));
DROP POLICY IF EXISTS "subscription_addons_admin" ON public.subscription_addons;
CREATE POLICY "subscription_addons_admin" ON public.subscription_addons FOR ALL TO authenticated
  USING (public.is_super_admin()) WITH CHECK (public.is_super_admin());

ALTER TABLE public.subscription_features ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "subscription_features_select" ON public.subscription_features;
CREATE POLICY "subscription_features_select" ON public.subscription_features FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.subscriptions s
    WHERE s.id = subscription_id AND public.can_access_subscription(s.user_id)
  ));
DROP POLICY IF EXISTS "subscription_features_admin" ON public.subscription_features;
CREATE POLICY "subscription_features_admin" ON public.subscription_features FOR ALL TO authenticated
  USING (public.is_super_admin()) WITH CHECK (public.is_super_admin());

-- =========================================================
-- 5. GYMS & GYM-SCOPED TABLES
-- =========================================================

ALTER TABLE public.gyms ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "gyms_select" ON public.gyms;
CREATE POLICY "gyms_select" ON public.gyms FOR SELECT TO authenticated
  USING (owner_id = auth.uid() OR public.can_access_gym(id));
DROP POLICY IF EXISTS "gyms_insert" ON public.gyms;
CREATE POLICY "gyms_insert" ON public.gyms FOR INSERT TO authenticated
  WITH CHECK (owner_id = auth.uid() OR public.is_super_admin());
DROP POLICY IF EXISTS "gyms_update" ON public.gyms;
CREATE POLICY "gyms_update" ON public.gyms FOR UPDATE TO authenticated
  USING (owner_id = auth.uid() OR public.is_super_admin())
  WITH CHECK (owner_id = auth.uid() OR public.is_super_admin());
DROP POLICY IF EXISTS "gyms_delete" ON public.gyms;
CREATE POLICY "gyms_delete" ON public.gyms FOR DELETE TO authenticated
  USING (owner_id = auth.uid() OR public.is_super_admin());

-- Tables with gym_id column
DO $$
DECLARE
  tbl text;
  gym_tables text[] := ARRAY[
    'gym_members',
    'gym_membership_plans',
    'gym_membership_history',
    'gym_membership_payments',
    'gym_payment_transactions',
    'gym_pt_history',
    'gym_roles',
    'gym_staff',
    'gym_staff_attendance',
    'gym_staff_payroll',
    'gym_device_mappings',
    'gym_tournaments',
    'gym_whatsapp_wallets',
    'gym_workout_plans',
    'gym_diet_plans',
    'gym_inventory_categories',
    'gym_inventory_items',
    'gym_inventory_maintenance',
    'gym_inventory_purchases',
    'gym_inventory_stock',
    'gym_inventory_transactions',
    'gym_inventory_vendors'
  ];
BEGIN
  FOREACH tbl IN ARRAY gym_tables LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS "gym_scoped_access" ON public.%I;', tbl);
    EXECUTE format(
      'CREATE POLICY "gym_scoped_access" ON public.%I FOR ALL TO authenticated USING (public.can_access_gym(gym_id)) WITH CHECK (public.can_access_gym(gym_id));',
      tbl
    );
  END LOOP;
END $$;

-- notifications (user_id OR gym_id)
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "notifications_access" ON public.notifications;
CREATE POLICY "notifications_access" ON public.notifications FOR ALL TO authenticated
  USING (
    auth.uid() = user_id
    OR (gym_id IS NOT NULL AND public.can_access_gym(gym_id))
    OR public.is_super_admin()
  )
  WITH CHECK (
    auth.uid() = user_id
    OR (gym_id IS NOT NULL AND public.can_access_gym(gym_id))
    OR public.is_super_admin()
  );

-- Child plan item tables (no gym_id column; check via parent plan)
ALTER TABLE public.gym_workout_plan_items ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "gym_workout_plan_items_access" ON public.gym_workout_plan_items;
CREATE POLICY "gym_workout_plan_items_access" ON public.gym_workout_plan_items FOR ALL TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.gym_workout_plans p
    WHERE p.id = workout_plan_id AND public.can_access_gym(p.gym_id)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.gym_workout_plans p
    WHERE p.id = workout_plan_id AND public.can_access_gym(p.gym_id)
  ));

ALTER TABLE public.gym_diet_plan_items ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "gym_diet_plan_items_access" ON public.gym_diet_plan_items;
CREATE POLICY "gym_diet_plan_items_access" ON public.gym_diet_plan_items FOR ALL TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.gym_diet_plans p
    WHERE p.id = diet_plan_id AND public.can_access_gym(p.gym_id)
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM public.gym_diet_plans p
    WHERE p.id = diet_plan_id AND public.can_access_gym(p.gym_id)
  ));

-- =========================================================
-- 6. BACKEND-ONLY TABLES (RLS enabled, no public policies)
-- =========================================================

DO $$
DECLARE
  tbl text;
  backend_tables text[] := ARRAY[
    'coupon_usage',
    'extension_pricing',
    'global_tournament_media',
    'global_tournament_participants',
    'global_tournament_session_logs',
    'global_tournament_sessions',
    'global_tournaments',
    'gym_attendance_logs',
    'gym_join_requests',
    'gym_member_attendance',
    'gym_role_permissions',
    'gym_staff_attendance_requests',
    'gym_tournament_attempts',
    'gym_tournament_matches',
    'gym_tournament_participants',
    'gym_whatsapp_integrations',
    'gym_whatsapp_pack_purchases',
    'notification_logs',
    'permissions',
    'personal_workout_logs',
    'subscription_transactions',
    'system_settings',
    'tournament_categories',
    'tournament_category_formats',
    'tournament_formats',
    'whatsapp_addon_packs',
    'whatsapp_logs'
  ];
BEGIN
  FOREACH tbl IN ARRAY backend_tables LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
  END LOOP;
END $$;

COMMIT;
