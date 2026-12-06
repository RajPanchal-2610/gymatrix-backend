import { supabaseAdmin } from '../lib/supabase';

export interface GymSubscriptionCheckResult {
  allowed: boolean;
  code?: 'GYM_NOT_FOUND' | 'GYM_INACTIVE' | 'GYM_SUBSCRIPTION_INACTIVE';
  message?: string;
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

  const { data: sub, error: subErr } = await supabaseAdmin
    .from('subscriptions')
    .select('id, status, end_date')
    .eq('user_id', gym.owner_id)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (subErr || !sub) {
    return {
      allowed: false,
      code: 'GYM_SUBSCRIPTION_INACTIVE',
      message: "Your gym's portal is currently unavailable. Please contact your gym management.",
    };
  }

  const status = (sub.status || '').toLowerCase();
  const isStatusAllowed = status === 'active' || status === 'trial';

  let isExpired = false;
  if (sub.end_date) {
    const endStr = String(sub.end_date);
    const endDate = new Date(endStr);
    if (!isNaN(endDate.getTime())) {
      // If end_date is a date-only string (YYYY-MM-DD), allow through the end of that day
      if (!endStr.includes('T')) {
        endDate.setHours(23, 59, 59, 999);
      }
      isExpired = endDate.getTime() < Date.now();
    }
  }

  if (!isStatusAllowed || isExpired) {
    return {
      allowed: false,
      code: 'GYM_SUBSCRIPTION_INACTIVE',
      message: "Your gym's portal is currently unavailable. Please contact your gym management.",
    };
  }

  return { allowed: true };
}
