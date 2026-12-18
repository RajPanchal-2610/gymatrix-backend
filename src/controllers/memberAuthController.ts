import { Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { supabaseAdmin } from '../lib/supabase';
import { AuthenticatedMemberRequest } from '../middleware/memberAuthMiddleware';
import { checkGymSubscriptionActive } from '../utils/gymSubscriptionCheck';
import { JWT_SECRET } from '../lib/jwt';

// Helper to normalize phone numbers (extract last 10 digits)
const extract10Digits = (phone: string): string => {
  const digits = (phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
};

const formatMemberSessionPayload = (member: any) => {
  const gymInfo = Array.isArray(member.gyms) ? member.gyms[0] : member.gyms;
  const planInfo = Array.isArray(member.gym_membership_plans)
    ? member.gym_membership_plans[0]
    : member.gym_membership_plans;

  return {
    id: member.id,
    full_name: member.full_name,
    phone: member.phone,
    email: member.email,
    image_url: member.image_url,
    gym_id: member.gym_id,
    gym_name: gymInfo?.name || 'Gymatrix Gym',
    gym_logo: gymInfo?.logo_url || null,
    status: member.status,
    expiry_date: member.expiry_date,
    plan_name: planInfo?.name || 'No Active Plan',
    upi_settings: gymInfo?.notification_settings?.upi_settings || null,
  };
};

const signMemberToken = (member: any) =>
  jwt.sign(
    {
      id: member.id,
      gym_id: member.gym_id,
      phone: member.phone,
      role: 'MEMBER',
    },
    JWT_SECRET,
    { expiresIn: '30d' }
  );

const getAvailableGymsForPhone = async (phone: string) => {
  const last10 = extract10Digits(phone);
  if (last10.length < 10) return [];

  const { data: rows, error } = await supabaseAdmin
    .from('gym_members')
    .select('id, gym_id, status, gyms ( id, name, logo_url, is_active )')
    .eq('is_deleted', false)
    .ilike('phone', `%${last10}%`);

  if (error || !rows) return [];

  const seenGymIds = new Set<number>();
  const gymsList: Array<{
    member_id: number;
    gym_id: number;
    gym_name: string;
    gym_logo: string | null;
    member_status: string;
  }> = [];

  for (const row of rows) {
    const gymInfo = Array.isArray(row.gyms) ? row.gyms[0] : row.gyms;
    if (!gymInfo || gymInfo.is_active === false || seenGymIds.has(row.gym_id)) {
      continue;
    }
    seenGymIds.add(row.gym_id);
    gymsList.push({
      member_id: row.id,
      gym_id: row.gym_id,
      gym_name: gymInfo.name || 'Gymatrix Gym',
      gym_logo: gymInfo.logo_url || null,
      member_status: row.status,
    });
  }

  return gymsList;
};

// 1. REGISTER MEMBER (Phone + Password)
export const registerMember = async (req: Request, res: Response) => {
  try {
    const { phone, password, fullName, email, gymId } = req.body;

    if (!phone || !password) {
      return res.status(400).json({ error: 'Phone number and password are required' });
    }

    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters long' });
    }

    const last10 = extract10Digits(phone);
    if (last10.length < 10) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number' });
    }

    // Check if a member record with this phone already exists in gym_members
    const { data: existingMembers, error: searchErr } = await supabaseAdmin
      .from('gym_members')
      .select('id, gym_id, full_name, phone, email, password_hash, status, expiry_date')
      .eq('is_deleted', false)
      .ilike('phone', `%${last10}%`);

    if (searchErr) throw searchErr;

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);
    let memberRecord: any = null;

    if (existingMembers && existingMembers.length > 0) {
      // Pick the first existing member record
      const existing = existingMembers[0];

      if (existing.password_hash) {
        return res.status(400).json({
          error: 'An account is already registered with this mobile number. Please log in.',
        });
      }

      const gymCheck = await checkGymSubscriptionActive(existing.gym_id);
      if (!gymCheck.allowed) {
        return res.status(403).json({
          error: gymCheck.message,
          code: gymCheck.code || 'GYM_SUBSCRIPTION_INACTIVE',
        });
      }

      // Member was pre-added by gym staff, now activating their password
      const { data: updatedMember, error: updateErr } = await supabaseAdmin
        .from('gym_members')
        .update({
          password_hash: passwordHash,
          full_name: fullName || existing.full_name,
          email: email || existing.email,
          last_login: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .eq('id', existing.id)
        .select('id, gym_id, full_name, phone, email, status, expiry_date')
        .single();

      if (updateErr) throw updateErr;
      memberRecord = updatedMember;
    } else {
      // New self-registering member
      let targetGymId = gymId;
      if (!targetGymId) {
        // Fallback to first available gym
        const { data: defaultGym } = await supabaseAdmin
          .from('gyms')
          .select('id')
          .limit(1)
          .maybeSingle();
        targetGymId = defaultGym?.id || 1;
      }

      const gymCheck = await checkGymSubscriptionActive(targetGymId);
      if (!gymCheck.allowed) {
        return res.status(403).json({
          error: gymCheck.message,
          code: gymCheck.code || 'GYM_SUBSCRIPTION_INACTIVE',
        });
      }

      const { data: newMember, error: insertErr } = await supabaseAdmin
        .from('gym_members')
        .insert({
          gym_id: targetGymId,
          full_name: fullName || 'Gym Member',
          phone: phone.trim(),
          email: email?.trim() || null,
          password_hash: passwordHash,
          join_date: new Date().toISOString().split('T')[0],
          status: 'active',
          is_active: true,
          is_deleted: false,
          last_login: new Date().toISOString(),
        })
        .select('id, gym_id, full_name, phone, email, status, expiry_date')
        .single();

      if (insertErr) throw insertErr;
      memberRecord = newMember;
    }

    // Get gym details
    const { data: gymData } = await supabaseAdmin
      .from('gyms')
      .select('id, name, logo_url')
      .eq('id', memberRecord.gym_id)
      .maybeSingle();

    // Sign JWT token valid for 30 days
    const token = jwt.sign(
      {
        id: memberRecord.id,
        gym_id: memberRecord.gym_id,
        phone: memberRecord.phone,
        role: 'MEMBER',
      },
      JWT_SECRET,
      { expiresIn: '30d' }
    );

    return res.status(201).json({
      message: 'Account registered successfully',
      token,
      member: {
        id: memberRecord.id,
        full_name: memberRecord.full_name,
        phone: memberRecord.phone,
        email: memberRecord.email,
        gym_id: memberRecord.gym_id,
        gym_name: gymData?.name || 'Gymatrix Gym',
        gym_logo: gymData?.logo_url || null,
        status: memberRecord.status,
        expiry_date: memberRecord.expiry_date,
      },
    });
  } catch (error: any) {
    console.error('Member register error:', error);
    res.status(500).json({ error: error.message || 'Registration failed' });
  }
};

// 2. LOGIN MEMBER (Phone + Password)
export const loginMember = async (req: Request, res: Response) => {
  try {
    const { phone, password } = req.body;

    if (!phone || !password) {
      return res.status(400).json({ error: 'Mobile number and password are required' });
    }

    const last10 = extract10Digits(phone);
    if (last10.length < 10) {
      return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number' });
    }

    // Find member by matching the last 10 digits of phone
    const { data: members, error: searchErr } = await supabaseAdmin
      .from('gym_members')
      .select(`
        id, 
        gym_id, 
        full_name, 
        phone, 
        email, 
        password_hash, 
        status, 
        expiry_date,
        image_url,
        gym_membership_plans (
          id, 
          name, 
          price
        ),
        gyms (
          id, 
          name, 
          logo_url,
          notification_settings
        )
      `)
      .eq('is_deleted', false)
      .ilike('phone', `%${last10}%`);

    if (searchErr) throw searchErr;

    if (!members || members.length === 0) {
      return res.status(404).json({
        error: 'No member found with this mobile number. Please register first or contact your gym.',
      });
    }

    const membersWithPassword = members.filter((m: any) => !!m.password_hash);
    if (membersWithPassword.length === 0) {
      return res.status(400).json({
        error: "You haven't set a password yet. Please click 'Register / Set Password' to activate your account.",
        needsRegistration: true,
      });
    }

    // Match password against any gym membership row with that phone number
    const passwordMatches: any[] = [];
    for (const candidate of membersWithPassword) {
      const valid = await bcrypt.compare(password, candidate.password_hash);
      if (valid) {
        passwordMatches.push(candidate);
      }
    }

    if (passwordMatches.length === 0) {
      return res.status(401).json({ error: 'Incorrect password. Please try again.' });
    }

    // Prefer a matching gym whose subscription is active
    let member: any = null;
    let lastBlockedCheck: any = null;
    for (const candidate of passwordMatches) {
      const gymCheck = await checkGymSubscriptionActive(candidate.gym_id);
      if (gymCheck.allowed) {
        member = candidate;
        break;
      }
      lastBlockedCheck = gymCheck;
    }

    if (!member) {
      return res.status(403).json({
        error: lastBlockedCheck?.message || 'Gym subscription is inactive.',
        code: lastBlockedCheck?.code || 'GYM_SUBSCRIPTION_INACTIVE',
      });
    }

    // Update last_login timestamp asynchronously
    await supabaseAdmin
      .from('gym_members')
      .update({ last_login: new Date().toISOString() })
      .eq('id', member.id);

    const token = signMemberToken(member);
    const availableGyms = await getAvailableGymsForPhone(member.phone);

    return res.json({
      message: 'Login successful',
      token,
      member: formatMemberSessionPayload(member),
      available_gyms: availableGyms,
    });
  } catch (error: any) {
    console.error('Member login error:', error);
    res.status(500).json({ error: error.message || 'Login failed' });
  }
};

// 2b. SWITCH ACTIVE GYM FOR LOGGED-IN MEMBER
export const switchMemberGym = async (req: AuthenticatedMemberRequest, res: Response) => {
  try {
    const memberPhone = req.member?.phone;
    const targetGymId = Number(req.body?.gymId);

    if (!memberPhone || !targetGymId || isNaN(targetGymId)) {
      return res.status(400).json({ error: 'Valid gymId is required' });
    }

    const last10 = extract10Digits(memberPhone);
    const { data: candidates, error: searchErr } = await supabaseAdmin
      .from('gym_members')
      .select(`
        id,
        gym_id,
        full_name,
        phone,
        email,
        status,
        expiry_date,
        image_url,
        gym_membership_plans (
          id,
          name,
          price
        ),
        gyms (
          id,
          name,
          logo_url,
          notification_settings
        )
      `)
      .eq('gym_id', targetGymId)
      .eq('is_deleted', false)
      .ilike('phone', `%${last10}%`)
      .limit(1);

    if (searchErr) throw searchErr;
    const targetMember = candidates?.[0];

    if (!targetMember) {
      return res.status(404).json({ error: 'Membership not found for this gym' });
    }

    const gymCheck = await checkGymSubscriptionActive(targetMember.gym_id);
    if (!gymCheck.allowed) {
      return res.status(403).json({
        error: gymCheck.message,
        code: gymCheck.code || 'GYM_SUBSCRIPTION_INACTIVE',
      });
    }

    const token = signMemberToken(targetMember);
    const availableGyms = await getAvailableGymsForPhone(targetMember.phone);

    return res.json({
      message: 'Switched gym successfully',
      token,
      member: formatMemberSessionPayload(targetMember),
      available_gyms: availableGyms,
    });
  } catch (error: any) {
    console.error('Switch member gym error:', error);
    res.status(500).json({ error: error.message || 'Failed to switch gym' });
  }
};

// 3. GET CURRENT LOGGED-IN MEMBER PROFILE
export const getMemberMe = async (req: AuthenticatedMemberRequest, res: Response) => {
  try {
    const memberId = req.member?.id;

    const { data: member, error } = await supabaseAdmin
      .from('gym_members')
      .select(`
        id,
        gym_id,
        full_name,
        phone,
        email,
        join_date,
        expiry_date,
        status,
        image_url,
        gender,
        pt_fee,
        assigned_staff_id,
        gym_membership_plans (
          id,
          name,
          price,
          duration_value,
          duration_unit
        ),
        gyms (
          id,
          name,
          logo_url,
          notification_settings
        ),
        gym_staff (
          id,
          full_name,
          phone
        )
      `)
      .eq('id', memberId)
      .single();

    if (error || !member) {
      return res.status(404).json({ error: 'Member not found' });
    }

    res.json(member);
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to fetch member profile' });
  }
};

// 4. GET MEMBER DASHBOARD FULL DATA BUNDLE
export const getMemberDashboardData = async (req: AuthenticatedMemberRequest, res: Response) => {
  try {
    const memberId = req.member?.id;
    const gymId = req.member?.gym_id;

    // 1. Fetch Member Details
    const { data: member } = await supabaseAdmin
      .from('gym_members')
      .select(`
        *,
        gym_membership_plans (id, name, price, duration_value, duration_unit),
        gyms (id, name, logo_url, notification_settings),
        gym_staff (id, full_name, phone)
      `)
      .eq('id', memberId)
      .single();

    if (!member) {
      return res.status(404).json({ error: 'Member not found' });
    }

    // 2. Fetch Attendance (last 30 days)
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const { data: attendance, error: attErr } = await supabaseAdmin
      .from('gym_member_attendance')
      .select('id, attendance_date, check_in_time, check_out_time, duration, status')
      .eq('member_id', memberId)
      .gte('attendance_date', thirtyDaysAgo.toISOString().split('T')[0])
      .order('attendance_date', { ascending: false })
      .order('check_in_time', { ascending: false });

    if (attErr) {
      console.error('Error fetching member attendance:', attErr);
    }

    const formattedAttendance = (attendance || []).map((a: any) => ({
      ...a,
      date: a.attendance_date,
    }));

    // 3. Fetch Payment Receipts & Invoices
    const { data: payments, error: paymentsErr } = await supabaseAdmin
      .from('gym_membership_payments')
      .select(`
        id,
        total_amount,
        paid_amount,
        due_amount,
        payment_status,
        billing_date,
        created_at,
        remarks,
        gym_membership_history (
          id,
          start_date,
          end_date,
          plan_id,
          gym_membership_plans (
            id,
            name
          )
        ),
        gym_payment_transactions (
          id,
          payment_mode,
          amount,
          paid_at,
          transaction_reference
        )
      `)
      .eq('member_id', memberId)
      .eq('is_deleted', false)
      .order('created_at', { ascending: false });

    if (paymentsErr) {
      console.error('Error fetching member payments:', paymentsErr);
    }

    // 4. Fetch Active Workout Plan
    const { data: workoutPlans, error: wpErr } = await supabaseAdmin
      .from('gym_workout_plans')
      .select(`
        id,
        title,
        notes,
        status,
        start_date,
        end_date,
        gym_staff (id, full_name),
        gym_workout_plan_items (
          id,
          day_of_week,
          exercise_name,
          muscle_group,
          sets,
          reps,
          weight,
          duration,
          rest_period,
          notes,
          sort_order
        )
      `)
      .eq('member_id', memberId)
      .eq('is_deleted', false)
      .order('created_at', { ascending: false })
      .limit(1);

    if (wpErr) console.error('Error fetching member workout plans:', wpErr);

    let activeWorkoutPlan: any = null;
    if (workoutPlans && workoutPlans.length > 0) {
      const wp = workoutPlans[0];
      activeWorkoutPlan = {
        ...wp,
        name: wp.title,
        description: wp.notes,
        gym_workout_plan_items: (wp.gym_workout_plan_items || []).sort(
          (a: any, b: any) => (a.day_of_week - b.day_of_week) || ((a.sort_order || 0) - (b.sort_order || 0))
        ),
      };
    }

    // 5. Fetch Active Diet Plan
    const { data: dietPlans, error: dpErr } = await supabaseAdmin
      .from('gym_diet_plans')
      .select(`
        id,
        title,
        notes,
        status,
        start_date,
        end_date,
        gym_staff (id, full_name),
        gym_diet_plan_items (
          id,
          day_of_week,
          meal_type,
          food_item,
          quantity,
          calories,
          protein,
          carbs,
          fat,
          notes,
          sort_order
        )
      `)
      .eq('member_id', memberId)
      .eq('is_deleted', false)
      .order('created_at', { ascending: false })
      .limit(1);

    if (dpErr) console.error('Error fetching member diet plans:', dpErr);

    let activeDietPlan: any = null;
    if (dietPlans && dietPlans.length > 0) {
      const dp = dietPlans[0];
      const items = dp.gym_diet_plan_items || [];
      const totalCalories = items.reduce((sum: number, it: any) => sum + (Number(it.calories) || 0), 0);
      const totalProtein = items.reduce((sum: number, it: any) => sum + (Number(it.protein) || 0), 0);
      const totalCarbs = items.reduce((sum: number, it: any) => sum + (Number(it.carbs) || 0), 0);
      const totalFat = items.reduce((sum: number, it: any) => sum + (Number(it.fat) || 0), 0);

      activeDietPlan = {
        ...dp,
        name: dp.title,
        daily_calorie_target: totalCalories,
        totalProtein,
        totalCarbs,
        totalFat,
        gym_diet_plan_items: items.sort(
          (a: any, b: any) => (a.day_of_week - b.day_of_week) || ((a.sort_order || 0) - (b.sort_order || 0))
        ),
      };
    }

    // Calculate days remaining
    let daysRemaining = 0;
    if (member.expiry_date) {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      const expDate = new Date(member.expiry_date);
      expDate.setHours(0, 0, 0, 0);
      const diffTime = expDate.getTime() - today.getTime();
      daysRemaining = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    }

    const availableGyms = await getAvailableGymsForPhone(member.phone);

    res.json({
      member,
      daysRemaining,
      attendance: formattedAttendance,
      payments: payments || [],
      workoutPlan: activeWorkoutPlan,
      dietPlan: activeDietPlan,
      availableGyms,
    });
  } catch (error: any) {
    console.error('Member dashboard error:', error);
    res.status(500).json({ error: error.message || 'Failed to fetch dashboard data' });
  }
};

// 5. CHANGE MEMBER PASSWORD
export const changeMemberPassword = async (req: AuthenticatedMemberRequest, res: Response) => {
  try {
    const memberId = req.member?.id;
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Current password and new password are required' });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters long' });
    }

    const { data: member, error } = await supabaseAdmin
      .from('gym_members')
      .select('id, password_hash')
      .eq('id', memberId)
      .single();

    if (error || !member) {
      return res.status(404).json({ error: 'Member not found' });
    }

    // Verify current password
    if (member.password_hash) {
      const isValid = await bcrypt.compare(currentPassword, member.password_hash);
      if (!isValid) {
        return res.status(401).json({ error: 'Current password is incorrect' });
      }
    }

    // Hash and update new password
    const salt = await bcrypt.genSalt(10);
    const newHash = await bcrypt.hash(newPassword, salt);

    await supabaseAdmin
      .from('gym_members')
      .update({ password_hash: newHash, updated_at: new Date().toISOString() })
      .eq('id', memberId);

    res.json({ message: 'Password updated successfully' });
  } catch (error: any) {
    res.status(500).json({ error: error.message || 'Failed to change password' });
  }
};

// 6. SUBMIT UPI PAYMENT REFERENCE (UTR) FOR VERIFICATION
export const submitPaymentReference = async (req: AuthenticatedMemberRequest, res: Response) => {
  try {
    const memberId = req.member?.id;
    const gymId = req.member?.gym_id;
    const memberName = req.member?.full_name || 'Member';
    const { invoiceId, utrNumber, amount } = req.body;

    if (!utrNumber || !utrNumber.trim()) {
      return res.status(400).json({ error: 'Please enter a valid UPI transaction reference (UTR) number.' });
    }

    const cleanUtr = utrNumber.trim();

    // Find the invoice to associate
    let targetInvoiceId = invoiceId;
    if (!targetInvoiceId) {
      const { data: latestPayment } = await supabaseAdmin
        .from('gym_membership_payments')
        .select('id, due_amount')
        .eq('member_id', memberId)
        .eq('is_deleted', false)
        .neq('payment_status', 'paid')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      targetInvoiceId = latestPayment?.id;
    }

    if (targetInvoiceId) {
      // Record transaction with mode 'UPI (Pending Verification)'
      const { error: txnErr } = await supabaseAdmin
        .from('gym_payment_transactions')
        .insert({
          membership_payment_id: targetInvoiceId,
          gym_id: gymId,
          payment_mode: 'UPI (Pending Verification)',
          amount: Number(amount) || 0,
          transaction_reference: cleanUtr,
          paid_at: new Date().toISOString()
        });

      if (txnErr) {
        console.error('Error recording payment transaction:', txnErr);
      }
    }

    // Insert system notification for the gym
    try {
      await supabaseAdmin
        .from('notifications')
        .insert({
          gym_id: gymId,
          title: 'UPI Payment Verification Requested',
          message: `${memberName} (#${memberId}) submitted UPI payment of ₹${Number(amount || 0).toLocaleString()} (UTR: ${cleanUtr}). Please verify and approve it in Payments.`,
          type: 'payment'
        });
    } catch (notifErr) {
      console.warn('Non-blocking notification error:', notifErr);
    }

    return res.json({
      success: true,
      message: 'Payment reference submitted successfully! The gym management will verify and confirm your invoice.'
    });
  } catch (error: any) {
    console.error('Submit payment reference error:', error);
    return res.status(500).json({ error: error.message || 'Failed to submit payment reference' });
  }
};
