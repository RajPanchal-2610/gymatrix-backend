-- Connect WhatsApp add-on pack credits to owner subscriptions so all branches under one owner share a single combined WhatsApp credit balance.

ALTER TABLE public.subscriptions
  ADD COLUMN IF NOT EXISTS extra_whatsapp_credits integer NOT NULL DEFAULT 0;

ALTER TABLE public.gym_whatsapp_pack_purchases
  ADD COLUMN IF NOT EXISTS subscription_id integer REFERENCES public.subscriptions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS transaction_id uuid REFERENCES public.subscription_transactions(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_gym_whatsapp_pack_purchases_subscription_id
  ON public.gym_whatsapp_pack_purchases(subscription_id);

CREATE INDEX IF NOT EXISTS idx_gym_whatsapp_pack_purchases_transaction_id
  ON public.gym_whatsapp_pack_purchases(transaction_id);

-- Backfill existing per-gym addon_credits_balance into each owner's latest active (or most recent) subscription
WITH owner_credits AS (
  SELECT
    g.owner_id,
    COALESCE(SUM(w.addon_credits_balance), 0)::integer AS total_addon_credits
  FROM public.gym_whatsapp_wallets w
  JOIN public.gyms g ON g.id = w.gym_id
  WHERE g.owner_id IS NOT NULL
  GROUP BY g.owner_id
),
target_subs AS (
  SELECT DISTINCT ON (s.user_id)
    s.id AS subscription_id,
    s.user_id
  FROM public.subscriptions s
  ORDER BY
    s.user_id,
    CASE WHEN LOWER(s.status) IN ('active', 'trial') THEN 0 ELSE 1 END,
    s.created_at DESC NULLS LAST,
    s.id DESC
)
UPDATE public.subscriptions s
SET extra_whatsapp_credits = GREATEST(COALESCE(s.extra_whatsapp_credits, 0), oc.total_addon_credits)
FROM owner_credits oc
JOIN target_subs ts ON ts.user_id = oc.owner_id
WHERE s.id = ts.subscription_id
  AND oc.total_addon_credits > 0;

-- Backfill subscription_id and user_id on existing gym_whatsapp_pack_purchases
WITH target_subs AS (
  SELECT DISTINCT ON (s.user_id)
    s.id AS subscription_id,
    s.user_id
  FROM public.subscriptions s
  ORDER BY
    s.user_id,
    CASE WHEN LOWER(s.status) IN ('active', 'trial') THEN 0 ELSE 1 END,
    s.created_at DESC NULLS LAST,
    s.id DESC
)
UPDATE public.gym_whatsapp_pack_purchases p
SET
  user_id = g.owner_id,
  subscription_id = ts.subscription_id
FROM public.gyms g
LEFT JOIN target_subs ts ON ts.user_id = g.owner_id
WHERE p.gym_id = g.id
  AND p.subscription_id IS NULL;
