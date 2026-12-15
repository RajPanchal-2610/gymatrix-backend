import cron from 'node-cron';
import { supabaseAdmin } from '../lib/supabase';
import { emailService } from './emailService';
import { metaWhatsAppService } from './metaWhatsAppService';
import { webPushService } from './webPushService';

const IST_TIMEZONE = 'Asia/Kolkata';

/**
 * Returns the current date/time parts in IST (Asia/Kolkata, UTC+05:30)
 * regardless of the server's OS timezone (e.g. UTC in production).
 */
function getISTParts(date: Date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: IST_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });
  const parts = Object.fromEntries(
    formatter.formatToParts(date).map((p) => [p.type, p.value])
  );
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(hour),
    minute: Number(parts.minute),
    dateStr: `${parts.year}-${parts.month}-${parts.day}`,
    timeStr: `${hour}:${parts.minute}`
  };
}

function addDaysToDateStr(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().split('T')[0];
}

function getISTStartOfDayISO(dateStr: string): string {
  return new Date(`${dateStr}T00:00:00+05:30`).toISOString();
}

interface SubscriptionWithUser {
  id: number;
  status: string;
  end_date: string;
  user_id: string;
  plan_id: number;
  notification_sent: Record<string, string>;
  user_email: string;
  user_name: string;
  plan_name: string;
}

interface NotificationResult {
  subscriptionId: number;
  userId: string;
  email: string;
  type: string;
  success: boolean;
  error?: string;
}

export class SubscriptionScheduler {
  private isRunning = false;

  constructor() {
    console.log('🕒 Subscription scheduler initialized');
  }

  /**
   * Start the cron job - runs every minute to check each gym's preferred notification time (hour and minute)
   */
  start() {
    // Cron pattern: minute hour day-of-month month day-of-week
    // '* * * * *' means every minute
    cron.schedule('* * * * *', async () => {
      const ist = getISTParts();

      // Expiring subscriptions (global check) - run once daily at 7:00 AM IST
      if (ist.hour === 7 && ist.minute === 0) {
        await this.checkExpiringSubscriptions();
      }

      await this.checkExpiringGymMemberships(ist.timeStr);
      await this.checkOverdueGymPayments(ist.timeStr);
    });

    console.log('✅ Subscription scheduler started - checks every minute in IST (Asia/Kolkata) for matching gym preferred times (HH:mm)');
  }

  /**
   * Manually trigger the subscription check (for testing/admin)
   */
  async triggerManualCheck() {
    if (this.isRunning) {
      return { success: false, message: 'Scheduler is already running' };
    }
    await this.checkExpiringSubscriptions();
    await this.checkExpiringGymMemberships(null);
    await this.checkOverdueGymPayments(null);
    return { success: true, message: 'All notification checks completed' };
  }

  /**
   * Main logic to check and send notifications for expiring subscriptions
   */
  private async checkExpiringSubscriptions() {
    if (this.isRunning) {
      console.log('⚠️ Scheduler is already running, skipping...');
      return;
    }

    this.isRunning = true;

    try {
      console.log('🔍 Checking for subscriptions expiring in 3 days...');

      // Calculate the date range: exactly 3 days from now
      const threeDaysFromNow = new Date();
      threeDaysFromNow.setDate(threeDaysFromNow.getDate() + 3);

      // Set to start of day for consistent comparison
      threeDaysFromNow.setHours(0, 0, 0, 0);
      const endOfThreeDaysFromNow = new Date(threeDaysFromNow);
      endOfThreeDaysFromNow.setHours(23, 59, 59, 999);

      // Query subscriptions expiring in 3 days that haven't been notified
      const { data: subscriptions, error } = await supabaseAdmin
        .from('subscriptions')
        .select(`
          id,
          status,
          end_date,
          user_id,
          plan_id,
          notification_sent
        `)
        .gte('end_date', threeDaysFromNow.toISOString())
        .lte('end_date', endOfThreeDaysFromNow.toISOString())
        .in('status', ['active', 'trial']);

      if (error) {
        console.error('❌ Error fetching subscriptions:', error);
        this.isRunning = false;
        return;
      }

      if (!subscriptions || subscriptions.length === 0) {
        console.log('✅ No subscriptions expiring in 3 days');
        this.isRunning = false;
        return;
      }

      console.log(`📧 Found ${subscriptions.length} subscription(s) expiring in 3 days`);

      // Fetch user emails separately (auth.users can't be joined directly)
      const userIds = subscriptions.map((sub: any) => sub.user_id);
      const { data: users, error: usersError } = await supabaseAdmin.auth.admin.listUsers();

      if (usersError) {
        console.error('❌ Error fetching users:', usersError);
        this.isRunning = false;
        return;
      }

      // Create a map of user_id to user data for quick lookup
      const userMap = new Map();
      users?.users?.forEach((user) => {
        userMap.set(user.id, {
          email: user.email || '',
          name: user.user_metadata?.full_name || user.user_metadata?.name || ''
        });
      });

      // Fetch plan names separately (Supabase foreign key joins can be unreliable)
      const planIds = [...new Set(subscriptions.map((sub: any) => sub.plan_id))];
      const { data: plans, error: plansError } = await supabaseAdmin
        .from('plans')
        .select('id, name')
        .in('id', planIds);

      if (plansError) {
        console.error('❌ Error fetching plans:', plansError);
      }

      // Create a map of plan_id to plan name
      const planMap = new Map();
      plans?.forEach((plan) => {
        planMap.set(plan.id, plan.name);
      });

      const results: NotificationResult[] = [];

      for (const sub of subscriptions) {
        const subscription = sub as unknown as SubscriptionWithUser;

        // Get user data from the map
        const userData = userMap.get(subscription.user_id);
        if (!userData || !userData.email) {
          console.log(`⚠️ Skipping subscription ${subscription.id} - no user email found`);
          continue;
        }

        // Override with fetched user data
        subscription.user_email = userData.email;
        subscription.user_name = userData.name;

        // Check if notification was already sent for this subscription
        const notificationKey = 'reminder_3_days';
        if (subscription.notification_sent?.[notificationKey]) {
          console.log(`⏭️ Skipping subscription ${subscription.id} - notification already sent`);
          continue;
        }

        // Extract plan name from the planMap
        const planName = planMap.get(subscription.plan_id) || 'Unknown Plan';

        // Determine notification type based on subscription status
        const isTrial = subscription.status === 'trial';
        const notificationType = isTrial ? 'trial_expiry_reminder' : 'subscription_renewal_reminder';

        // Extract user name from metadata or use email
        const userName = subscription.user_name ||
          subscription.user_email?.split('@')[0] ||
          'Valued Customer';

        // Format expiry date for display
        const expiryDate = new Date(subscription.end_date).toLocaleDateString('en-US', {
          year: 'numeric',
          month: 'long',
          day: 'numeric'
        });

        // Send email
        let emailSuccess = false;
        let errorMessage: string | undefined;

        try {
          if (isTrial) {
            emailSuccess = await emailService.sendTrialExpiryReminder(
              subscription.user_email,
              userName,
              planName,
              expiryDate
            );
          } else {
            emailSuccess = await emailService.sendSubscriptionRenewalReminder(
              subscription.user_email,
              userName,
              planName,
              expiryDate
            );
          }
        } catch (error: any) {
          errorMessage = error.message || 'Unknown error occurred';
        }

        // Log the notification attempt
        await this.logNotification({
          subscriptionId: subscription.id,
          userId: subscription.user_id,
          email: subscription.user_email,
          type: notificationType,
          success: emailSuccess,
          error: errorMessage
        });

        // Update notification_sent column if successful
        if (emailSuccess) {
          await this.markNotificationSent(subscription.id, notificationKey);
          
          // Insert in-app notification for the user
          try {
            await supabaseAdmin
              .from('notifications')
              .insert({
                user_id: subscription.user_id,
                title: isTrial ? 'Trial Expiring Soon' : 'Subscription Renewal Due',
                message: `Your Gymatrix ${planName} ${isTrial ? 'trial' : 'subscription'} will expire in 3 days on ${expiryDate}. Renew now to avoid interruption.`,
                type: 'system'
              });
            console.log(`✉️ In-app notification created for user ${subscription.user_id}`);

            // Web Push notification to user device
            webPushService.sendToUser(subscription.user_id, {
              title: isTrial ? 'Trial Expiring Soon' : 'Subscription Renewal Due',
              body: `Your Gymatrix ${planName} ${isTrial ? 'trial' : 'subscription'} will expire in 3 days on ${expiryDate}.`,
              url: '/pricing',
              tag: `sub-expiring-${subscription.id}`
            }).catch(() => {});
          } catch (notifError) {
            console.error('❌ Failed to insert in-app notification for subscription expiry:', notifError);
          }
        }

        results.push({
          subscriptionId: subscription.id,
          userId: subscription.user_id,
          email: subscription.user_email,
          type: notificationType,
          success: emailSuccess,
          error: errorMessage
        });

        console.log(
          `${emailSuccess ? '✅' : '❌'} ${notificationType} for subscription ${subscription.id} (${subscription.user_email})`
        );
      }

      // Summary
      const successCount = results.filter(r => r.success).length;
      const failCount = results.filter(r => !r.success).length;
      console.log(`\n📊 Notification Summary:`);
      console.log(`   ✅ Success: ${successCount}`);
      console.log(`   ❌ Failed: ${failCount}`);
      console.log(`   📝 Total Processed: ${results.length}`);

    } catch (error) {
      console.error('❌ Unexpected error in subscription scheduler:', error);
    } finally {
      this.isRunning = false;
    }
  }

  /**
   * Log notification attempt in notification_logs table
   */
  private async logNotification(result: NotificationResult) {
    try {
      const { error } = await supabaseAdmin
        .from('notification_logs')
        .insert({
          user_id: result.userId,
          subscription_id: result.subscriptionId,
          notification_type: result.type,
          email_address: result.email,
          status: result.success ? 'sent' : 'failed',
          metadata: result.error ? { error: result.error } : {}
        });

      if (error) {
        console.error('❌ Error logging notification:', error);
      }
    } catch (error) {
      console.error('❌ Failed to log notification:', error);
    }
  }

  /**
   * Mark notification as sent in subscription record
   */
  private async markNotificationSent(subscriptionId: number, notificationKey: string) {
    try {
      const timestamp = new Date().toISOString();

      const { error } = await supabaseAdmin
        .from('subscriptions')
        .update({
          notification_sent: {
            [notificationKey]: timestamp
          }
        })
        .eq('id', subscriptionId);

      if (error) {
        console.error(`❌ Error updating notification_sent for subscription ${subscriptionId}:`, error);
      }
    } catch (error) {
      console.error('❌ Failed to mark notification as sent:', error);
    }
  }

  /**
   * Check for gym members whose active memberships match any configured notification day offset
   */
  async checkExpiringGymMemberships(currentTime?: string | number | null) {
    try {
      const isTopHourOrManual = currentTime === null || currentTime === undefined || (typeof currentTime === 'string' && currentTime.endsWith(':00'));
      if (isTopHourOrManual) {
        console.log(`🔍 Checking for gym member membership expiry notifications (time: ${currentTime ?? 'all'})...`);
      }

      // 1. Fetch all gyms with their notification_settings
      const { data: gymsList, error: gymsError } = await supabaseAdmin
        .from('gyms')
        .select('id, name, notification_settings');

      if (gymsError) {
        console.error('❌ Error fetching gyms:', gymsError);
        return;
      }

      if (!gymsList || gymsList.length === 0) {
        if (isTopHourOrManual) console.log('✅ No gyms found');
        return;
      }

      const defaultSettings = {
        membership_expiry: { preferred_time: '07:00', before_days: [3], on_day: true, after_days: [] },
        overdue_payment: { preferred_time: '07:00', reminder_interval_days: 7, max_reminders: 0 }
      };

      for (const gym of gymsList) {
        const settings = gym.notification_settings || defaultSettings;
        const expiryConfig = settings.membership_expiry || defaultSettings.membership_expiry;

        if (currentTime !== undefined && currentTime !== null) {
          const preferredTimeStr = expiryConfig.preferred_time || '07:00';
          if (typeof currentTime === 'string') {
            const [pHour, pMin] = preferredTimeStr.split(':').map((s: string) => parseInt(s.trim(), 10) || 0);
            const normalizedPreferred = `${String(pHour).padStart(2, '0')}:${String(pMin).padStart(2, '0')}`;
            if (normalizedPreferred !== currentTime) {
              continue;
            }
          } else {
            const preferredHour = parseInt(preferredTimeStr.split(':')[0], 10);
            if (preferredHour !== currentTime) {
              continue;
            }
          }
        }

        // Fetch WhatsApp wallet settings for this gym
        const { data: wallet } = await supabaseAdmin
          .from('gym_whatsapp_wallets')
          .select('is_automated_enabled, send_expiry_alert, expiry_reminder_days, expiry_followup_interval')
          .eq('gym_id', gym.id)
          .maybeSingle();

        // Collect all day offsets to check for this gym
        // before_days: positive offsets into the future (e.g., 3 = 3 days from now)
        // on_day: offset 0 (today)
        // after_days: negative offsets into the past (e.g., 3 = 3 days ago)
        const dayChecks: { offset: number; label: string }[] = [];

        if (wallet && Array.isArray(wallet.expiry_reminder_days) && wallet.expiry_reminder_days.length > 0) {
          for (const d of wallet.expiry_reminder_days) {
            if (d === 0) {
              dayChecks.push({ offset: 0, label: 'today' });
            } else if (d > 0) {
              dayChecks.push({ offset: d, label: `in ${d} day${d === 1 ? '' : 's'}` });
            }
          }
        } else {
          if (expiryConfig.before_days && Array.isArray(expiryConfig.before_days)) {
            for (const d of expiryConfig.before_days) {
              if (d === 0) {
                dayChecks.push({ offset: 0, label: 'today' });
              } else if (d > 0) {
                dayChecks.push({ offset: d, label: `in ${d} day${d === 1 ? '' : 's'}` });
              }
            }
          }
          if (expiryConfig.on_day && !dayChecks.some((c) => c.offset === 0)) {
            dayChecks.push({ offset: 0, label: 'today' });
          }
        }

        // Follow-up intervals after expiry if unrenewed (Option B: strict multiples of intervalDays, e.g. 7, 14, 21, 28... days after expiry)
        const expiryFollowup = wallet?.expiry_followup_interval !== undefined
          ? wallet.expiry_followup_interval
          : (expiryConfig.followup_interval !== undefined ? expiryConfig.followup_interval : 7);
        if (expiryFollowup > 0) {
          for (const multiplier of [1, 2, 3, 4, 5, 6, 7, 8]) {
            const pastDays = expiryFollowup * multiplier;
            dayChecks.push({ offset: -pastDays, label: `${pastDays} day${pastDays === 1 ? '' : 's'} ago` });
          }
        } else if (expiryConfig.after_days && Array.isArray(expiryConfig.after_days)) {
          for (const d of expiryConfig.after_days) {
            dayChecks.push({ offset: -d, label: `${d} day${d === 1 ? '' : 's'} ago` });
          }
        }

        if (dayChecks.length === 0) continue;

        const todayIST = getISTParts().dateStr;

        for (const check of dayChecks) {
          const targetDateStr = addDaysToDateStr(todayIST, check.offset);

          // Query membership history for this gym matching this IST date
          const { data: histories, error: histError } = await supabaseAdmin
            .from('gym_membership_history')
            .select(`
              id,
              gym_id,
              member_id,
              plan_id,
              end_date,
              renewed_at,
              gym_members (
                full_name,
                phone,
                assigned_staff_id,
                gym_staff (
                  user_id
                )
              ),
              gym_membership_plans (
                name
              )
            `)
            .eq('gym_id', gym.id)
            .is('renewed_at', null)
            .gte('end_date', targetDateStr)
            .lte('end_date', `${targetDateStr}T23:59:59.999Z`);

          if (histError) {
            console.error(`❌ Error fetching memberships for gym ${gym.id}, offset ${check.offset}:`, histError);
            continue;
          }

          if (!histories || histories.length === 0) continue;

          // 7-day dedup window
          const sevenDaysAgo = new Date();
          sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

          for (const history of histories) {
            const member = history.gym_members as any;
            const plan = history.gym_membership_plans as any;
            const memberName = member?.full_name || 'A member';
            const planName = plan?.name || 'membership plan';

            const staffUserId = member?.gym_staff?.user_id || null;
            const targetGymId = staffUserId ? null : history.gym_id;
            const targetUserId = staffUserId || null;

            // Check for duplicate with same offset label
            let dupQuery = supabaseAdmin
              .from('notifications')
              .select('id')
              .eq('type', 'membership_expiring')
              .like('message', `%${memberName}%`)
              .like('message', `%${check.offset === 0 ? 'expires today' : check.offset > 0 ? `expire in ${check.offset} day` : `expired ${Math.abs(check.offset)} day`}%`)
              .gte('created_at', sevenDaysAgo.toISOString());

            if (targetGymId) {
              dupQuery = dupQuery.eq('gym_id', targetGymId);
            } else {
              dupQuery = dupQuery.eq('user_id', targetUserId);
            }

            const { data: existing } = await dupQuery;

            if (existing && existing.length > 0) {
              console.log(`⏭️ Skipping ${memberName} (gym ${history.gym_id}, offset ${check.offset}) - already notified`);
              continue;
            }

            const expiryDate = new Date(history.end_date).toLocaleDateString('en-US', {
              year: 'numeric',
              month: 'long',
              day: 'numeric'
            });

            // Build message based on offset
            let message: string;
            let title: string;
            if (check.offset > 0) {
              message = `${memberName}'s membership '${planName}' will expire in ${check.offset} day${check.offset === 1 ? '' : 's'} on ${expiryDate}.`;
              title = 'Member Membership Expiring';
            } else if (check.offset === 0) {
              message = `${memberName}'s membership '${planName}' expires today (${expiryDate}).`;
              title = 'Member Membership Expires Today';
            } else {
              const daysAgo = Math.abs(check.offset);
              message = `${memberName}'s membership '${planName}' expired ${daysAgo} day${daysAgo === 1 ? '' : 's'} ago on ${expiryDate} and has not been renewed.`;
              title = 'Member Membership Expired';
            }

            const { error: insertError } = await supabaseAdmin
              .from('notifications')
              .insert({
                gym_id: targetGymId,
                user_id: targetUserId,
                title,
                message,
                type: 'membership_expiring'
              });

            if (insertError) {
              console.error(`❌ Failed to create expiring notification for ${memberName}:`, insertError);
            } else {
              console.log(`✉️ [Gym ${history.gym_id}] ${title}: ${memberName} (offset: ${check.offset}, targetUser: ${targetUserId})`);

              // Automated Web Push Notification to Gym Dashboard Devices
              if (targetGymId) {
                webPushService.sendToGym(targetGymId, {
                  title,
                  body: message,
                  url: '/members',
                  tag: `membership-${history.member_id}-${check.offset}`
                }).catch(() => {});
              } else if (targetUserId) {
                webPushService.sendToUser(targetUserId, {
                  title,
                  body: message,
                  url: '/members',
                  tag: `membership-${history.member_id}-${check.offset}`
                }).catch(() => {});
              }

              // Automated WhatsApp Alert via Meta Cloud API
              if (member?.phone) {
                metaWhatsAppService.sendMembershipExpiryAlert({
                  gymId: history.gym_id,
                  gymName: (gym as any)?.name || 'Gymatrix',
                  memberName,
                  memberPhone: member.phone,
                  planName,
                  expiryDate
                }).catch((waErr) => console.error(`WhatsApp expiry notification error for ${memberName}:`, waErr));
              }
            }
          }
        }
      }
    } catch (error) {
      console.error('❌ Unexpected error in checkExpiringGymMemberships:', error);
    }
  }

  /**
   * Check for gym members who have unpaid or partial membership payments in the past (overdue)
   * Uses per-gym reminder_interval_days and max_reminders settings
   */
  async checkOverdueGymPayments(currentTime?: string | number | null) {
    try {
      const isTopHourOrManual = currentTime === null || currentTime === undefined || (typeof currentTime === 'string' && currentTime.endsWith(':00'));
      if (isTopHourOrManual) {
        console.log(`🔍 Checking for overdue member payments (time: ${currentTime ?? 'all'})...`);
      }

      const today = new Date();
      today.setHours(23, 59, 59, 999);

      // 1. Fetch all gyms with their notification_settings
      const { data: gymsList, error: gymsError } = await supabaseAdmin
        .from('gyms')
        .select('id, name, notification_settings');

      if (gymsError) {
        console.error('❌ Error fetching gyms for overdue check:', gymsError);
        return;
      }

      if (!gymsList || gymsList.length === 0) return;

      const defaultOverdue = { reminder_interval_days: 7, max_reminders: 0 };

      for (const gym of gymsList) {
        const settings = gym.notification_settings || {};
        const overdueConfig = settings.overdue_payment || defaultOverdue;

        if (currentTime !== undefined && currentTime !== null) {
          const preferredTimeStr = overdueConfig.preferred_time || '07:00';
          if (typeof currentTime === 'string') {
            const [pHour, pMin] = preferredTimeStr.split(':').map((s: string) => parseInt(s.trim(), 10) || 0);
            const normalizedPreferred = `${String(pHour).padStart(2, '0')}:${String(pMin).padStart(2, '0')}`;
            if (normalizedPreferred !== currentTime) {
              continue;
            }
          } else {
            const preferredHour = parseInt(preferredTimeStr.split(':')[0], 10);
            if (preferredHour !== currentTime) {
              continue;
            }
          }
        }

        // Fetch WhatsApp wallet settings for this gym
        const { data: wallet } = await supabaseAdmin
          .from('gym_whatsapp_wallets')
          .select('is_automated_enabled, send_payment_reminder, payment_reminder_days, payment_followup_interval')
          .eq('gym_id', gym.id)
          .maybeSingle();

        const todayIST = getISTParts().dateStr;
        const todayStartISO = getISTStartOfDayISO(todayIST);

        // 1. Check Upcoming & Due Today Payment Reminders
        const advanceDays = Array.isArray(wallet?.payment_reminder_days) && wallet.payment_reminder_days.length > 0
          ? wallet.payment_reminder_days
          : (Array.isArray(overdueConfig?.before_days) && overdueConfig.before_days.length > 0
              ? overdueConfig.before_days
              : [1, 0]);
        for (const d of advanceDays) {
          const targetDateStr = addDaysToDateStr(todayIST, d);

          const { data: upcomingPayments } = await supabaseAdmin
            .from('gym_membership_payments')
            .select(`
              id,
              gym_id,
              member_id,
              due_amount,
              payment_status,
              billing_date,
              remarks,
              gym_members (
                full_name,
                phone,
                assigned_staff_id,
                gym_staff (
                  user_id
                )
              ),
              gym_membership_history (
                plan_id,
                gym_membership_plans (
                  name
                )
              )
            `)
            .eq('gym_id', gym.id)
            .in('payment_status', ['unpaid', 'partial'])
            .gt('due_amount', 0)
            .eq('billing_date', targetDateStr);

          if (!upcomingPayments || upcomingPayments.length === 0) continue;

          for (const payment of upcomingPayments) {
            const member = payment.gym_members as any;
            const historyObj = payment.gym_membership_history as any;
            const plan = historyObj?.gym_membership_plans as any;
            const memberName = member?.full_name || 'A member';
            const planName = plan?.name || 'membership plan';

            const isPtPayment = payment.remarks === 'Personal Training Fee';
            const staffUserId = isPtPayment ? (member?.gym_staff?.user_id || null) : null;
            const targetGymId = staffUserId ? null : payment.gym_id;
            const targetUserId = staffUserId || null;

            let dupQuery = supabaseAdmin
              .from('notifications')
              .select('id')
              .eq('type', 'payment_reminder')
              .like('message', `%${memberName}%`)
              .gte('created_at', todayStartISO);

            if (targetGymId) {
              dupQuery = dupQuery.eq('gym_id', targetGymId);
            } else {
              dupQuery = dupQuery.eq('user_id', targetUserId);
            }

            const { data: existing } = await dupQuery;
            if (existing && existing.length > 0) continue;

            const billingDateStr = new Date(payment.billing_date).toLocaleDateString('en-US', {
              year: 'numeric',
              month: 'long',
              day: 'numeric'
            });

            const title = d === 0 ? 'Payment Due Today' : 'Upcoming Payment Reminder';
            const message = isPtPayment
              ? (d === 0
                  ? `${memberName} has a Personal Training Fee of ₹${payment.due_amount} due today (${billingDateStr}).`
                  : `${memberName} has an upcoming Personal Training Fee of ₹${payment.due_amount} due in ${d} day${d === 1 ? '' : 's'} on ${billingDateStr}.`)
              : (d === 0
                  ? `${memberName} has a payment of ₹${payment.due_amount} for '${planName}' due today (${billingDateStr}).`
                  : `${memberName} has an upcoming payment of ₹${payment.due_amount} for '${planName}' due in ${d} day${d === 1 ? '' : 's'} on ${billingDateStr}.`);

            await supabaseAdmin.from('notifications').insert({
              gym_id: targetGymId,
              user_id: targetUserId,
              title,
              message,
              type: 'payment_reminder'
            });

            // Web Push notification to gym devices
            if (targetGymId) {
              webPushService.sendToGym(targetGymId, {
                title,
                body: message,
                url: '/payments',
                tag: `payment-reminder-${payment.id}`
              }).catch(() => {});
            } else if (targetUserId) {
              webPushService.sendToUser(targetUserId, {
                title,
                body: message,
                url: '/payments',
                tag: `payment-reminder-${payment.id}`
              }).catch(() => {});
            }

            if (member?.phone) {
              metaWhatsAppService.sendPaymentReminder({
                gymId: gym.id,
                gymName: (gym as any)?.name || 'Gymatrix',
                memberName,
                memberPhone: member.phone,
                planName: isPtPayment ? 'Personal Training' : planName,
                dueAmount: payment.due_amount,
                dueDate: billingDateStr
              }).catch((waErr) => console.error(`WhatsApp upcoming payment reminder error for ${memberName}:`, waErr));
            }
          }
        }

        // 2. Check Overdue Follow-ups
        const intervalDays = wallet?.payment_followup_interval !== undefined ? wallet.payment_followup_interval : (overdueConfig.reminder_interval_days || 7);
        if (intervalDays === 0) {
          // None - no follow-up reminders after due date
          continue;
        }

        const maxReminders = overdueConfig.max_reminders || 0;

        // Query unpaid or partial payments billed in the past for this gym
        const { data: payments, error: paymentError } = await supabaseAdmin
          .from('gym_membership_payments')
          .select(`
            id,
            gym_id,
            member_id,
            due_amount,
            payment_status,
            billing_date,
            remarks,
            gym_members (
              full_name,
              phone,
              assigned_staff_id,
              gym_staff (
                user_id
              )
            ),
            gym_membership_history (
              plan_id,
              gym_membership_plans (
                name
              )
            )
          `)
          .eq('gym_id', gym.id)
          .in('payment_status', ['unpaid', 'partial'])
          .gt('due_amount', 0)
          .lt('billing_date', todayIST);

        if (paymentError) {
          console.error(`❌ Error fetching overdue payments for gym ${gym.id}:`, paymentError);
          continue;
        }

        if (!payments || payments.length === 0) continue;

        for (const payment of payments) {
          const [ty, tm, td] = todayIST.split('-').map(Number);
          const [by, bm, bd] = String(payment.billing_date).split('T')[0].split('-').map(Number);
          const diffDays = Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(by, bm - 1, bd)) / (1000 * 60 * 60 * 24));

          // Option B (Strict): Only trigger on exact multiples of intervalDays after due date
          // e.g., for intervalDays = 7, trigger only on days 7, 14, 21, 28... after due date (never on day 1..6)
          if (diffDays <= 0 || diffDays < intervalDays || diffDays % intervalDays !== 0) {
            continue;
          }

          const member = payment.gym_members as any;
          const historyObj = payment.gym_membership_history as any;
          const plan = historyObj?.gym_membership_plans as any;
          const memberName = member?.full_name || 'A member';
          const planName = plan?.name || 'membership plan';

          const isPtPayment = payment.remarks === 'Personal Training Fee';
          const staffUserId = isPtPayment ? (member?.gym_staff?.user_id || null) : null;
          const targetGymId = staffUserId ? null : payment.gym_id;
          const targetUserId = staffUserId || null;

          // Check if an overdue notification was already sent today for this member
          let dupQuery = supabaseAdmin
            .from('notifications')
            .select('id')
            .eq('type', 'overdue_payment')
            .like('message', `%${memberName}%`)
            .gte('created_at', todayStartISO);

          if (targetGymId) {
            dupQuery = dupQuery.eq('gym_id', targetGymId);
          } else {
            dupQuery = dupQuery.eq('user_id', targetUserId);
          }

          const { data: existing, error: existingError } = await dupQuery;

          if (existingError) {
            console.error('❌ Error checking existing overdue notifications:', existingError);
            continue;
          }

          if (existing && existing.length > 0) {
            // Already notified today on this milestone day
            continue;
          }

          // If max_reminders is set, check total overdue notifications ever sent
          if (maxReminders > 0) {
            let countQuery = supabaseAdmin
              .from('notifications')
              .select('id')
              .eq('type', 'overdue_payment')
              .like('message', `%${memberName}%`);

            if (targetGymId) {
              countQuery = countQuery.eq('gym_id', targetGymId);
            } else {
              countQuery = countQuery.eq('user_id', targetUserId);
            }

            const { data: allNotifs } = await countQuery;

            if (allNotifs && allNotifs.length >= maxReminders) {
              console.log(`⏭️ Skipping ${memberName} (gym ${payment.gym_id}) - max reminders (${maxReminders}) reached`);
              continue;
            }
          }

          const billingDateStr = new Date(payment.billing_date).toLocaleDateString('en-US', {
            year: 'numeric',
            month: 'long',
            day: 'numeric'
          });

          const { error: insertError } = await supabaseAdmin
            .from('notifications')
            .insert({
              gym_id: targetGymId,
              user_id: targetUserId,
              title: isPtPayment ? 'PT Fee Overdue Alert' : 'Overdue Payment Alert',
              message: isPtPayment
                ? `${memberName} has an overdue Personal Training Fee of ₹${payment.due_amount}, due on ${billingDateStr}.`
                : `${memberName} has an overdue payment of ₹${payment.due_amount} for '${planName}', due on ${billingDateStr}.`,
              type: 'overdue_payment'
            });

          if (insertError) {
            console.error(`❌ Failed to create overdue notification for ${memberName}:`, insertError);
          } else {
            console.log(`✉️ [Gym ${gym.id}] Overdue payment notification: ${memberName} (₹${payment.due_amount})`);

            // Web Push notification to gym devices
            if (targetGymId) {
              webPushService.sendToGym(targetGymId, {
                title: isPtPayment ? 'PT Fee Overdue Alert' : 'Overdue Payment Alert',
                body: isPtPayment
                  ? `${memberName} has an overdue Personal Training Fee of ₹${payment.due_amount}, due on ${billingDateStr}.`
                  : `${memberName} has an overdue payment of ₹${payment.due_amount} for '${planName}', due on ${billingDateStr}.`,
                url: '/payments',
                tag: `payment-overdue-${payment.id}`
              }).catch(() => {});
            } else if (targetUserId) {
              webPushService.sendToUser(targetUserId, {
                title: isPtPayment ? 'PT Fee Overdue Alert' : 'Overdue Payment Alert',
                body: isPtPayment
                  ? `${memberName} has an overdue Personal Training Fee of ₹${payment.due_amount}, due on ${billingDateStr}.`
                  : `${memberName} has an overdue payment of ₹${payment.due_amount} for '${planName}', due on ${billingDateStr}.`,
                url: '/payments',
                tag: `payment-overdue-${payment.id}`
              }).catch(() => {});
            }

            // Automated WhatsApp Payment Reminder via Meta Cloud API
            if (member?.phone) {
              metaWhatsAppService.sendPaymentReminder({
                gymId: gym.id,
                gymName: (gym as any)?.name || 'Gymatrix',
                memberName,
                memberPhone: member.phone,
                planName: isPtPayment ? 'Personal Training' : planName,
                dueAmount: payment.due_amount,
                dueDate: billingDateStr
              }).catch((waErr) => console.error(`WhatsApp payment reminder error for ${memberName}:`, waErr));
            }
          }
        }
      }
    } catch (error) {
      console.error('❌ Unexpected error in checkOverdueGymPayments:', error);
    }
  }
}


export const subscriptionScheduler = new SubscriptionScheduler();
