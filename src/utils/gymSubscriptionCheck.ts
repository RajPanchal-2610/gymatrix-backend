import { supabaseAdmin } from '../lib/supabase';

export interface GymSubscriptionCheckResult {
  allowed: boolean;
  code?: 'GYM_NOT_FOUND' | 'GYM_INACTIVE' | 'GYM_SUBSCRIPTION_INACTIVE';
  message?: string;
}

/**
 * Checks whether a subscription end_date has passed (allowing through the end of the day for date-only strings).
 */
export function isSubscriptionEndDateExpired(endDateValue?: string | null): boolean {
  if (!endDateValue) return false;
  const endStr = String(endDateValue);
  const endDate = new Date(endStr);
  if (isNaN(endDate.getTime())) return false;
  if (!endStr.includes('T')) {
    endDate.setHours(23, 59, 59, 999);
  }
  return endDate.getTime() < Date.now();
}

/**
 * Fetches the owner's latest subscription if it is active/trial and not expired.
 * Lazily marks past-due active/trial subscriptions as 'expired' in the database.
 */
export async function getActiveOwnerSubscription(ownerId: string): Promise<{
  id: number;
  status: string;
  end_date: string | null;
} | null> {
  const { data: sub, error: subErr } = await supabaseAdmin
    .from('subscriptions')
    .select('id, status, end_date')
    .eq('user_id', ownerId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (subErr || !sub) {
    return null;
  }

  const status = (sub.status || '').toLowerCase();
  const isStatusAllowed = status === 'active' || status === 'trial';
  const isExpired = isSubscriptionEndDateExpired(sub.end_date);

  if (isStatusAllowed && isExpired) {
    await supabaseAdmin
      .from('subscriptions')
      .update({ status: 'expired' })
      .eq('id', sub.id)
      .in('status', ['active', 'trial', 'Active', 'Trial']);
    return null;
  }

  if (!isStatusAllowed) {
    return null;
  }

  return sub;
}

/**
 * Verifies that a gym is active and its owner's subscription has not expired.
 */
export async function checkGymSubscriptionActive(
  gymId: number
): Promise<GymSubscriptionCheckResult> {
  const { data: gym, error: gymErr } = await supabaseAdmin
    .from('gyms')
    .select('id, owner_id, is_active')
    .eq('id', gymId)
    .maybeSingle();

  if (gymErr || !gym) {
    return {
      allowed: false,
      code: 'GYM_NOT_FOUND',
      message: 'Gym not found. Please contact your gym management.',
    };
  }

  if (gym.is_active === false) {
    return {
      allowed: false,
      code: 'GYM_INACTIVE',
      message: 'This gym portal is currently inactive. Please contact your gym management.',
    };
  }

  if (!gym.owner_id) {
    return { allowed: true };
  }

  const sub = await getActiveOwnerSubscription(gym.owner_id);
  if (!sub) {
    return {
      allowed: false,
      code: 'GYM_SUBSCRIPTION_INACTIVE',
      message: "Your gym's portal is currently unavailable. Please contact your gym management.",
    };
  }

  return { allowed: true };
}
