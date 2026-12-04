import { Request, Response } from 'express';
import crypto from 'crypto';
import { supabaseAdmin } from '../lib/supabase';
import { AuthenticatedRequest } from '../middleware/authMiddleware';
import { AuthenticatedMemberRequest } from '../middleware/memberAuthMiddleware';

// Webhook for ZKTeco devices (or generic sync tool)
export const handleWebhook = async (req: Request, res: Response): Promise<void> => {
    try {
        const gymId = parseInt(req.params.gymId, 10);
        const { device_user_id, punch_time, punch_type, device_id } = req.body;

        if (!gymId) {
             res.status(401).json({ error: 'Unauthorized Gym ID missing' });
             return;
        }

        if (!device_user_id || !punch_time) {
             res.status(400).json({ error: 'device_user_id and punch_time are required' });
             return;
        }

        // 1. Insert into gym_attendance_logs
        const { error: logError } = await supabaseAdmin
            .from('gym_attendance_logs')
            .insert({
                gym_id: gymId,
                device_user_id,
                punch_time,
                punch_type: punch_type || 'AUTO',
                device_id: device_id || null
            });

        if (logError) {
            console.error('Error inserting raw log:', logError);
            res.status(500).json({ error: 'Failed to save raw log' });
            return;
        }

        // 2. Find the mapped user (member or staff)
        const { data: mapping, error: mappingError } = await supabaseAdmin
            .from('gym_device_mappings')
            .select('*')
            .eq('gym_id', gymId)
            .eq('device_user_id', device_user_id)
            .single();

        if (mappingError || !mapping) {
            console.warn(`No user mapped for device_user_id: ${device_user_id} in gym: ${gymId}`);
            // Return success even if not mapped, so device knows we received it
            res.status(200).json({ message: 'Log received. User not mapped.' });
            return;
        }

        // 3. Update active daily attendance
        const attendanceDate = new Date(punch_time).toISOString().split('T')[0];
        const punchTimeOnly = new Date(punch_time).toISOString().split('T')[1].split('.')[0]; // HH:MM:SS format

        if (mapping.user_type === 'member' && mapping.member_id) {
            await updateMemberDailyAttendance(gymId, mapping.member_id, attendanceDate, punchTimeOnly);
        } else if (mapping.user_type === 'staff' && mapping.staff_id) {
            await updateStaffDailyAttendance(gymId, mapping.staff_id, attendanceDate, punchTimeOnly);
        }

        res.status(200).json({ message: 'Log processed successfully' });
    } catch (error: any) {
        console.error('Webhook error:', error);
        res.status(500).json({ error: 'Internal server error while processing webhook' });
    }
};

const updateMemberDailyAttendance = async (gymId: number, memberId: number, date: string, timeString: string) => {
    // Check if record exists for today
    const { data: existing } = await supabaseAdmin
        .from('gym_member_attendance')
        .select('*')
        .eq('gym_id', gymId)
        .eq('member_id', memberId)
        .eq('attendance_date', date)
        .single();

    if (!existing) {
        // First punch of the day -> Check in
        await supabaseAdmin.from('gym_member_attendance').insert({
            gym_id: gymId,
            member_id: memberId,
            attendance_date: date,
            check_in_time: timeString,
            status: 'PRESENT'
        });
    } else {
        // Subsequent punch -> Check out (or update check out if already checked out)
        // Calculate duration if check_in_time exists
        const checkIn = new Date(`1970-01-01T${existing.check_in_time}Z`);
        const checkOut = new Date(`1970-01-01T${timeString}Z`);
        let durationStr = null;

        if (!isNaN(checkIn.getTime()) && !isNaN(checkOut.getTime())) {
            let diffMs = Math.abs(checkOut.getTime() - checkIn.getTime());
            let hours = Math.floor(diffMs / (1000 * 60 * 60));
            let minutes = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
            durationStr = `${hours}h ${minutes}m`;
        }

        await supabaseAdmin
            .from('gym_member_attendance')
            .update({
                check_out_time: timeString,
                duration: durationStr
            })
            .eq('id', existing.id);
    }
};

const updateStaffDailyAttendance = async (gymId: number, staffId: number, date: string, timeString: string) => {
    const { data: existing } = await supabaseAdmin
        .from('gym_staff_attendance')
        .select('*')
        .eq('gym_id', gymId)
        .eq('staff_id', staffId)
        .eq('attendance_date', date)
        .single();

    if (!existing) {
        // First punch -> Check in
        await supabaseAdmin.from('gym_staff_attendance').insert({
            gym_id: gymId,
            staff_id: staffId,
            attendance_date: date,
            check_in_time: timeString,
            status: 'PRESENT'
        });
    } else {
        // Check out
        const checkIn = new Date(`1970-01-01T${existing.check_in_time}Z`);
        const checkOut = new Date(`1970-01-01T${timeString}Z`);
        let durationStr = null;

        if (existing.check_in_time && !isNaN(checkIn.getTime()) && !isNaN(checkOut.getTime())) {
            let diffMs = Math.abs(checkOut.getTime() - checkIn.getTime());
            let hours = Math.floor(diffMs / (1000 * 60 * 60));
            let minutes = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
            durationStr = `${hours}h ${minutes}m`;
        }

        await supabaseAdmin
            .from('gym_staff_attendance')
            .update({
                check_out_time: timeString,
                duration: durationStr
            })
            .eq('id', existing.id);
    }
};

// GET /api/attendance/members
// Allowed for admin, owner, staff (maybe restricted by permissions)
export const getMemberAttendance = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
        const gymId = req.gymId;
        const date = req.query.date as string;
        const startDate = req.query.startDate as string;
        const endDate = req.query.endDate as string;

        if (!gymId) {
             res.status(401).json({ error: 'Unauthorized' });
             return;
        }

        let query = supabaseAdmin
            .from('gym_member_attendance')
            .select(`
                *,
                member:gym_members(id, full_name, image_url)
            `)
            .eq('gym_id', gymId)
            .order('attendance_date', { ascending: false })
            .order('check_in_time', { ascending: false });

        if (startDate && endDate) {
            query = query.gte('attendance_date', startDate).lte('attendance_date', endDate);
        } else if (date) {
            query = query.eq('attendance_date', date);
        } else {
             // Default to today if nothing provided
             query = query.eq('attendance_date', new Date().toISOString().split('T')[0]);
        }

        const { data, error } = await query;

        if (error) throw error;
        res.status(200).json(data);
    } catch (error: any) {
        console.error('Error fetching member attendance:', error);
        res.status(500).json({ error: error.message });
    }
};

// GET /api/attendance/staff
export const getStaffAttendance = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
        const gymId = req.gymId;
        const date = req.query.date as string;
        const startDate = req.query.startDate as string;
        const endDate = req.query.endDate as string;
        const staffId = req.query.staffId as string;

        if (!gymId) {
             res.status(401).json({ error: 'Unauthorized' });
             return;
        }

        let query = supabaseAdmin
            .from('gym_staff_attendance')
            .select(`
                *,
                staff:gym_staff(id, full_name, email)
            `)
            .eq('gym_id', gymId)
            .order('attendance_date', { ascending: false })
            .order('check_in_time', { ascending: false });

        if (staffId) {
            query = query.eq('staff_id', staffId);
        }

        if (startDate && endDate) {
            query = query.gte('attendance_date', startDate).lte('attendance_date', endDate);
        } else if (date) {
            query = query.eq('attendance_date', date);
        } else if (!startDate && !endDate && !date && !staffId) {
             // Default to today if no date filters are provided and no staff filter
             // Wait, maybe we just don't default and just give all if staffId is provided without dates
             // Let's just default to today if NO filters are provided at all.
             // If only staffId is provided, we fetch all their history
             query = query.eq('attendance_date', new Date().toISOString().split('T')[0]);
        } else if (!startDate && !endDate && !date && staffId) {
             // No date filter needed, get all for staffId
        }

        const { data, error } = await query;

        if (error) throw error;
        res.status(200).json(data);
    } catch (error: any) {
        console.error('Error fetching staff attendance:', error);
        res.status(500).json({ error: error.message });
    }
};

// POST /api/attendance/manual-punch
export const manualPunch = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
        const gymId = req.gymId;
        const { user_type, user_id, punch_type, time } // user_type: 'member'|'staff', punch_type: 'IN'|'OUT', time: 'HH:MM:SS'
            = req.body;

        if (!gymId) {
             res.status(401).json({ error: 'Unauthorized' });
             return;
        }

        const date = new Date().toISOString().split('T')[0];
        const timeString = time || new Date().toISOString().split('T')[1].split('.')[0]; 

        if (user_type === 'member') {
            const { data: existing } = await supabaseAdmin
                .from('gym_member_attendance')
                .select('*')
                .eq('gym_id', gymId)
                .eq('member_id', user_id)
                .eq('attendance_date', date)
                .single();

            if (!existing && punch_type === 'IN') {
                 await supabaseAdmin.from('gym_member_attendance').insert({
                    gym_id: gymId, member_id: user_id, attendance_date: date, check_in_time: timeString, status: 'PRESENT'
                });
            } else if (existing && (punch_type === 'OUT' || punch_type === 'IN')) {
                 await updateMemberDailyAttendance(gymId, user_id, date, timeString);
            }
        } else if (user_type === 'staff') {
             const { data: existing } = await supabaseAdmin
                .from('gym_staff_attendance')
                .select('*')
                .eq('gym_id', gymId)
                .eq('staff_id', user_id)
                .eq('attendance_date', date)
                .single();

            if (!existing && punch_type === 'IN') {
                 await supabaseAdmin.from('gym_staff_attendance').insert({
                    gym_id: gymId, staff_id: user_id, attendance_date: date, check_in_time: timeString, status: 'PRESENT'
                });
            } else if (existing && (punch_type === 'OUT' || punch_type === 'IN')) {
                 await updateStaffDailyAttendance(gymId, user_id, date, timeString);
            }
        }
        
        res.status(200).json({ message: 'Manual punch successful' });
    } catch (error: any) {
        console.error('Manual punch error:', error);
        res.status(500).json({ error: error.message });
    }
};

// GET /api/attendance/mapping/:userType/:userId
export const getMapping = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
        const gymId = req.gymId;
        const { userType, userId } = req.params;

        if (!gymId) { res.status(401).json({ error: 'Unauthorized' }); return; }

        const { data, error } = await supabaseAdmin
            .from('gym_device_mappings')
            .select('*')
            .eq('gym_id', gymId)
            .eq('user_type', userType)
            .eq(userType === 'member' ? 'member_id' : 'staff_id', userId)
            .maybeSingle();

        if (error) throw error;
        res.status(200).json(data || { device_user_id: '' });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
};

// POST /api/attendance/mapping
export const saveMapping = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
        const gymId = req.gymId;
        const { user_type, user_id, device_user_id } = req.body;

        if (!gymId) { res.status(401).json({ error: 'Unauthorized' }); return; }

        const matchField = user_type === 'member' ? 'member_id' : 'staff_id';

        // Check for existing
        const { data: existing, error: fetchErr } = await supabaseAdmin
            .from('gym_device_mappings')
            .select('id')
            .eq('gym_id', gymId)
            .eq('user_type', user_type)
            .eq(matchField, user_id)
            .maybeSingle();

        if (fetchErr) throw fetchErr;

        if (existing) {
            // Update
            if (device_user_id) {
                const { error } = await supabaseAdmin.from('gym_device_mappings').update({ device_user_id }).eq('id', existing.id);
                if (error) throw error;
            } else {
                // Delete if empty
                const { error } = await supabaseAdmin.from('gym_device_mappings').delete().eq('id', existing.id);
                if (error) throw error;
            }
        } else if (device_user_id) {
            // Insert
            const { error } = await supabaseAdmin.from('gym_device_mappings').insert({
                gym_id: gymId,
                device_user_id,
                user_type,
                [matchField]: user_id
            });
            if (error) throw error;
        }

        res.status(200).json({ message: 'Mapping saved successfully' });
    } catch (error: any) {
        res.status(500).json({ error: error.message });
    }
};

// ==========================================
// QR & GPS GEOFENCE ATTENDANCE LOGIC
// ==========================================

function calculateHaversineDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const R = 6371000; // meters
    const toRad = (deg: number) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
        Math.sin(dLon / 2) * Math.sin(dLon / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
}

function generateGymQrToken(gymId: number): string {
    const randomHex = crypto.randomBytes(12).toString('hex');
    return `gym_att_${gymId}_${randomHex}`;
}

function getTodayDateString(): string {
    try {
        return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    } catch {
        return new Date().toISOString().split('T')[0];
    }
}

function getNowTimeString(): string {
    try {
        return new Intl.DateTimeFormat('en-GB', {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            timeZone: 'Asia/Kolkata',
            hour12: false
        }).format(new Date());
    } catch {
        return new Date().toISOString().split('T')[1].split('.')[0];
    }
}

// GET /api/attendance/config
// Returns gym's QR attendance settings & poster info
export const getGymAttendanceConfig = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
        const gymId = req.gymId || (req.query.gymId ? parseInt(req.query.gymId as string, 10) : null);
        if (!gymId) {
            res.status(401).json({ error: 'Unauthorized: Gym ID required' });
            return;
        }

        const { data: gym, error } = await supabaseAdmin
            .from('gyms')
            .select('id, name, logo_url, notification_settings')
            .eq('id', gymId)
            .single();

        if (error || !gym) {
            res.status(404).json({ error: 'Gym not found' });
            return;
        }

        const currentSettings = gym.notification_settings || {};
        let attSettings = currentSettings.attendance_settings;

        // Auto-initialize if absent or token missing
        if (!attSettings || !attSettings.qr_token) {
            attSettings = {
                qr_token: generateGymQrToken(gymId),
                latitude: attSettings?.latitude ?? null,
                longitude: attSettings?.longitude ?? null,
                radius_meters: attSettings?.radius_meters || 100,
                geofence_enabled: attSettings?.geofence_enabled ?? false,
                updated_at: new Date().toISOString()
            };

            await supabaseAdmin.from('gyms').update({
                notification_settings: {
                    ...currentSettings,
                    attendance_settings: attSettings
                }
            }).eq('id', gymId);
        }

        res.status(200).json({
            gym_id: gym.id,
            gym_name: gym.name,
            gym_logo: gym.logo_url,
            ...attSettings
        });
    } catch (error: any) {
        console.error('Error fetching gym attendance config:', error);
        res.status(500).json({ error: error.message || 'Failed to fetch attendance configuration' });
    }
};

// PUT /api/attendance/config
// Updates GPS Geofence parameters
export const updateGymAttendanceConfig = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
        const gymId = req.gymId || (req.body.gymId ? parseInt(req.body.gymId, 10) : null);
        if (!gymId) {
            res.status(401).json({ error: 'Unauthorized: Gym ID required' });
            return;
        }

        const hasQrPermission =
            req.permissions?.includes('*') ||
            req.permissions?.includes('manage_attendance_qr') ||
            req.permissions?.includes('manage_attendance') ||
            req.permissions?.includes('edit_gym_settings');

        if (!hasQrPermission) {
            res.status(403).json({ error: 'You do not have permission to update QR attendance settings' });
            return;
        }

        const { latitude, longitude, radius_meters, geofence_enabled } = req.body;

        const { data: gym, error } = await supabaseAdmin
            .from('gyms')
            .select('id, name, logo_url, notification_settings')
            .eq('id', gymId)
            .single();

        if (error || !gym) {
            res.status(404).json({ error: 'Gym not found' });
            return;
        }

        const currentSettings = gym.notification_settings || {};
        const existingAtt = currentSettings.attendance_settings || {};

        const updatedAtt = {
            ...existingAtt,
            qr_token: existingAtt.qr_token || generateGymQrToken(gymId),
            latitude: latitude !== undefined && latitude !== null && latitude !== '' ? parseFloat(latitude) : null,
            longitude: longitude !== undefined && longitude !== null && longitude !== '' ? parseFloat(longitude) : null,
            radius_meters: Math.max(10, Math.min(2000, parseInt(radius_meters || '100', 10))),
            geofence_enabled: !!geofence_enabled,
            updated_at: new Date().toISOString()
        };

        const { error: updErr } = await supabaseAdmin.from('gyms').update({
            notification_settings: {
                ...currentSettings,
                attendance_settings: updatedAtt
            }
        }).eq('id', gymId);

        if (updErr) throw updErr;

        res.status(200).json({
            message: 'Attendance settings updated successfully',
            config: {
                gym_id: gym.id,
                gym_name: gym.name,
                gym_logo: gym.logo_url,
                ...updatedAtt
            }
        });
    } catch (error: any) {
        console.error('Error updating gym attendance config:', error);
        res.status(500).json({ error: error.message || 'Failed to update attendance configuration' });
    }
};

// POST /api/attendance/config/regenerate-token
// Regenerates QR token so old printed QR is immediately invalidated
export const regenerateAttendanceToken = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
        const gymId = req.gymId || (req.body.gymId ? parseInt(req.body.gymId, 10) : null);
        if (!gymId) {
            res.status(401).json({ error: 'Unauthorized: Gym ID required' });
            return;
        }

        const hasQrPermission =
            req.permissions?.includes('*') ||
            req.permissions?.includes('manage_attendance_qr') ||
            req.permissions?.includes('manage_attendance') ||
            req.permissions?.includes('edit_gym_settings');

        if (!hasQrPermission) {
            res.status(403).json({ error: 'You do not have permission to regenerate the attendance QR token' });
            return;
        }

        const { data: gym, error } = await supabaseAdmin
            .from('gyms')
            .select('id, name, logo_url, notification_settings')
            .eq('id', gymId)
            .single();

        if (error || !gym) {
            res.status(404).json({ error: 'Gym not found' });
            return;
        }

        const currentSettings = gym.notification_settings || {};
        const existingAtt = currentSettings.attendance_settings || {};
        const newToken = generateGymQrToken(gymId);

        const updatedAtt = {
            ...existingAtt,
            qr_token: newToken,
            updated_at: new Date().toISOString()
        };

        const { error: updErr } = await supabaseAdmin.from('gyms').update({
            notification_settings: {
                ...currentSettings,
                attendance_settings: updatedAtt
            }
        }).eq('id', gymId);

        if (updErr) throw updErr;

        res.status(200).json({
            message: 'New Attendance QR token generated successfully',
            config: {
                gym_id: gym.id,
                gym_name: gym.name,
                gym_logo: gym.logo_url,
                ...updatedAtt
            }
        });
    } catch (error: any) {
        console.error('Error regenerating QR token:', error);
        res.status(500).json({ error: error.message || 'Failed to regenerate QR token' });
    }
};

// GET /api/attendance/member-today
// Fetches member's attendance state for today
export const getMemberTodayAttendance = async (req: AuthenticatedMemberRequest, res: Response): Promise<void> => {
    try {
        const member = req.member;
        if (!member) {
            res.status(401).json({ error: 'Member authentication required' });
            return;
        }

        const todayStr = getTodayDateString();

        const { data: record, error } = await supabaseAdmin
            .from('gym_member_attendance')
            .select('*')
            .eq('gym_id', member.gym_id)
            .eq('member_id', member.id)
            .eq('attendance_date', todayStr)
            .maybeSingle();

        if (error) throw error;

        res.status(200).json({
            today: todayStr,
            record: record || null
        });
    } catch (error: any) {
        console.error('Error fetching today member attendance:', error);
        res.status(500).json({ error: error.message || 'Failed to fetch today attendance' });
    }
};

// POST /api/attendance/member-checkin
// Validates scanned QR token + GPS geofence + active membership, then checks in or out
export const memberQrCheckIn = async (req: AuthenticatedMemberRequest, res: Response): Promise<void> => {
    try {
        const member = req.member;
        if (!member) {
            res.status(401).json({ error: 'Member authentication required' });
            return;
        }

        let { qr_token, latitude, longitude } = req.body;
        if (!qr_token || typeof qr_token !== 'string') {
            res.status(400).json({ error: 'QR token is required' });
            return;
        }

        // Clean token if wrapped
        qr_token = qr_token.trim();
        if (qr_token.startsWith('gymatrix:attendance:')) {
            qr_token = qr_token.replace('gymatrix:attendance:', '').trim();
        } else if (qr_token.startsWith('{') && qr_token.endsWith('}')) {
            try {
                const parsed = JSON.parse(qr_token);
                qr_token = parsed.qr_token || parsed.token || qr_token;
            } catch {
                // Keep raw string
            }
        }

        // 1. Fetch Gym & Attendance Configuration
        const { data: gym, error: gymErr } = await supabaseAdmin
            .from('gyms')
            .select('id, name, notification_settings')
            .eq('id', member.gym_id)
            .single();

        if (gymErr || !gym) {
            res.status(404).json({ error: 'Gym not found' });
            return;
        }

        const attSettings = gym.notification_settings?.attendance_settings;
        if (!attSettings || !attSettings.qr_token) {
            res.status(400).json({
                error: 'Attendance QR has not been configured by the gym management yet.'
            });
            return;
        }

        // 2. Validate QR Token
        if (attSettings.qr_token !== qr_token) {
            res.status(400).json({
                error: 'Invalid or outdated Gym QR code. Please scan the official attendance QR poster displayed at your gym entrance.'
            });
            return;
        }

        // 3. Verify GPS Geofence (Option A)
        if (attSettings.geofence_enabled && attSettings.latitude != null && attSettings.longitude != null) {
            const memberLat = latitude !== undefined && latitude !== null ? parseFloat(latitude) : NaN;
            const memberLon = longitude !== undefined && longitude !== null ? parseFloat(longitude) : NaN;

            if (isNaN(memberLat) || isNaN(memberLon)) {
                res.status(400).json({
                    error: 'GPS location verification is required by your gym. Please allow browser location access and ensure device GPS is turned on.'
                });
                return;
            }

            const distance = calculateHaversineDistance(
                memberLat,
                memberLon,
                attSettings.latitude,
                attSettings.longitude
            );

            const allowedRadius = attSettings.radius_meters || 100;

            if (distance > allowedRadius) {
                const distanceM = Math.round(distance);
                res.status(400).json({
                    error: `Check-in rejected: You appear to be ${distanceM}m away from the gym premises (maximum allowed radius: ${allowedRadius}m). You must be physically at the gym to scan attendance.`,
                    distance_meters: distanceM,
                    allowed_radius: allowedRadius
                });
                return;
            }
        }

        // 4. Validate Membership Validity
        const { data: memberData, error: memberErr } = await supabaseAdmin
            .from('gym_members')
            .select('id, full_name, status, expiry_date, is_deleted')
            .eq('id', member.id)
            .single();

        if (memberErr || !memberData || memberData.is_deleted) {
            res.status(403).json({ error: 'Member record not found or has been disabled.' });
            return;
        }

        if (memberData.status && ['inactive', 'suspended', 'cancelled'].includes(memberData.status.toLowerCase())) {
            res.status(403).json({
                error: `Your membership is currently ${memberData.status}. Please visit the front desk to reactivate your membership.`
            });
            return;
        }

        const todayStr = getTodayDateString();
        const timeStr = getNowTimeString();

        // 5. Check today's attendance record
        const { data: existing, error: existingErr } = await supabaseAdmin
            .from('gym_member_attendance')
            .select('*')
            .eq('gym_id', member.gym_id)
            .eq('member_id', member.id)
            .eq('attendance_date', todayStr)
            .maybeSingle();

        if (existingErr) throw existingErr;

        if (!existing) {
            // First punch -> Check in
            const { data: newRecord, error: insErr } = await supabaseAdmin
                .from('gym_member_attendance')
                .insert({
                    gym_id: member.gym_id,
                    member_id: member.id,
                    attendance_date: todayStr,
                    check_in_time: timeStr,
                    status: 'PRESENT'
                })
                .select()
                .single();

            if (insErr) throw insErr;

            res.status(200).json({
                action: 'CHECK_IN',
                message: `Welcome, ${memberData.full_name || 'Member'}! Checked in at ${timeStr}.`,
                record: newRecord
            });
            return;
        }

        if (!existing.check_out_time) {
            // Second punch -> Check out
            const checkInParts = (existing.check_in_time || '00:00:00').split(':');
            const timeParts = timeStr.split(':');
            const inMins = parseInt(checkInParts[0], 10) * 60 + parseInt(checkInParts[1] || '0', 10);
            const nowMins = parseInt(timeParts[0], 10) * 60 + parseInt(timeParts[1] || '0', 10);
            const diffMins = Math.max(0, nowMins - inMins);
            const hrs = Math.floor(diffMins / 60);
            const mins = diffMins % 60;
            const durationStr = `${hrs}h ${mins}m`;

            const { data: updatedRecord, error: updErr } = await supabaseAdmin
                .from('gym_member_attendance')
                .update({
                    check_out_time: timeStr,
                    duration: durationStr,
                    updated_at: new Date().toISOString()
                })
                .eq('id', existing.id)
                .select()
                .single();

            if (updErr) throw updErr;

            res.status(200).json({
                action: 'CHECK_OUT',
                message: `Workout completed! Checked out at ${timeStr}. Duration: ${durationStr}.`,
                record: updatedRecord
            });
            return;
        }

        // Already checked out earlier today
        res.status(200).json({
            action: 'ALREADY_COMPLETED',
            message: `You have already completed your session today (Checked in: ${existing.check_in_time}, Checked out: ${existing.check_out_time} • ${existing.duration || ''}).`,
            record: existing
        });
    } catch (error: any) {
        console.error('Member QR check-in error:', error);
        res.status(500).json({ error: error.message || 'Failed to process QR check-in' });
    }
};

// GET /api/attendance/staff-today
// Fetches staff member's attendance state for today
export const getStaffTodayAttendance = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
        const staffId = req.staffId;
        const gymId = req.gymId;

        if (!gymId || !staffId) {
            res.status(401).json({ error: 'Unauthorized: Staff account required' });
            return;
        }

        const todayStr = getTodayDateString();

        const { data: record, error } = await supabaseAdmin
            .from('gym_staff_attendance')
            .select('*')
            .eq('gym_id', gymId)
            .eq('staff_id', staffId)
            .eq('attendance_date', todayStr)
            .maybeSingle();

        if (error) throw error;

        res.status(200).json({
            today: todayStr,
            record: record || null
        });
    } catch (error: any) {
        res.status(500).json({ error: error.message || 'Failed to fetch today staff attendance' });
    }
};

// POST /api/attendance/staff-checkin
// Validates scanned QR token + GPS geofence + active staff, then logs clock-in or clock-out
export const staffQrCheckIn = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
        const staffId = req.staffId;
        const gymId = req.gymId;

        if (!gymId || !staffId) {
            res.status(401).json({ error: 'Unauthorized: Valid staff account required' });
            return;
        }

        let { qr_token, latitude, longitude } = req.body;
        if (!qr_token || typeof qr_token !== 'string') {
            res.status(400).json({ error: 'QR token is required' });
            return;
        }

        qr_token = qr_token.trim();
        if (qr_token.startsWith('gymatrix:attendance:')) {
            qr_token = qr_token.replace('gymatrix:attendance:', '').trim();
        } else if (qr_token.startsWith('{') && qr_token.endsWith('}')) {
            try {
                const parsed = JSON.parse(qr_token);
                qr_token = parsed.qr_token || parsed.token || qr_token;
            } catch {}
        }

        // 1. Fetch Gym & Attendance Configuration
        const { data: gym, error: gymErr } = await supabaseAdmin
            .from('gyms')
            .select('id, name, notification_settings')
            .eq('id', gymId)
            .single();

        if (gymErr || !gym) {
            res.status(404).json({ error: 'Gym not found' });
            return;
        }

        const attSettings = gym.notification_settings?.attendance_settings;
        if (!attSettings || !attSettings.qr_token) {
            res.status(400).json({
                error: 'Attendance QR has not been configured by the gym management yet.'
            });
            return;
        }

        if (attSettings.qr_token !== qr_token) {
            res.status(400).json({
                error: 'Invalid or outdated Gym QR code. Please scan the official attendance QR poster displayed at your gym entrance.'
            });
            return;
        }

        // 2. Geofence check
        if (attSettings.geofence_enabled && attSettings.latitude != null && attSettings.longitude != null) {
            const lat = latitude !== undefined && latitude !== null ? parseFloat(latitude) : NaN;
            const lon = longitude !== undefined && longitude !== null ? parseFloat(longitude) : NaN;

            if (isNaN(lat) || isNaN(lon)) {
                res.status(400).json({
                    error: 'GPS location verification is required by your gym. Please allow browser location access and ensure device GPS is turned on.'
                });
                return;
            }

            const distance = calculateHaversineDistance(lat, lon, attSettings.latitude, attSettings.longitude);
            const allowedRadius = attSettings.radius_meters || 100;

            if (distance > allowedRadius) {
                const distM = Math.round(distance);
                res.status(400).json({
                    error: `Clock-in rejected: You appear to be ${distM}m away from the gym premises (maximum allowed radius: ${allowedRadius}m). You must be physically at the gym to scan attendance.`,
                    distance_meters: distM,
                    allowed_radius: allowedRadius
                });
                return;
            }
        }

        // 3. Verify Staff status
        const { data: staffData, error: staffErr } = await supabaseAdmin
            .from('gym_staff')
            .select('id, full_name, status, is_deleted')
            .eq('id', staffId)
            .single();

        if (staffErr || !staffData || staffData.is_deleted || staffData.status === 'inactive') {
            res.status(403).json({ error: 'Staff account is inactive or disabled. Please contact the gym owner.' });
            return;
        }

        const todayStr = getTodayDateString();
        const timeStr = getNowTimeString();

        // 4. Check today's staff attendance record
        const { data: existing, error: existingErr } = await supabaseAdmin
            .from('gym_staff_attendance')
            .select('*')
            .eq('gym_id', gymId)
            .eq('staff_id', staffId)
            .eq('attendance_date', todayStr)
            .maybeSingle();

        if (existingErr) throw existingErr;

        if (!existing) {
            // First punch -> Clock in
            const { data: newRecord, error: insErr } = await supabaseAdmin
                .from('gym_staff_attendance')
                .insert({
                    gym_id: gymId,
                    staff_id: staffId,
                    attendance_date: todayStr,
                    check_in_time: timeStr,
                    status: 'PRESENT'
                })
                .select()
                .single();

            if (insErr) throw insErr;

            res.status(200).json({
                action: 'CHECK_IN',
                message: `Welcome, ${staffData.full_name || 'Trainer'}! Clocked in successfully at ${timeStr}.`,
                record: newRecord
            });
            return;
        }

        if (!existing.check_out_time) {
            // Second punch -> Clock out
            const checkInParts = (existing.check_in_time || '00:00:00').split(':');
            const timeParts = timeStr.split(':');
            const inMins = parseInt(checkInParts[0], 10) * 60 + parseInt(checkInParts[1] || '0', 10);
            const nowMins = parseInt(timeParts[0], 10) * 60 + parseInt(timeParts[1] || '0', 10);
            const diffMins = Math.max(0, nowMins - inMins);
            const hrs = Math.floor(diffMins / 60);
            const mins = diffMins % 60;
            const durationStr = `${hrs}h ${mins}m`;

            const { data: updatedRecord, error: updErr } = await supabaseAdmin
                .from('gym_staff_attendance')
                .update({
                    check_out_time: timeStr,
                    duration: durationStr,
                    updated_at: new Date().toISOString()
                })
                .eq('id', existing.id)
                .select()
                .single();

            if (updErr) throw updErr;

            res.status(200).json({
                action: 'CHECK_OUT',
                message: `Shift completed! Clocked out at ${timeStr}. Work duration: ${durationStr}.`,
                record: updatedRecord
            });
            return;
        }

        // Already clocked out
        res.status(200).json({
            action: 'ALREADY_COMPLETED',
            message: `You have already completed your shift today (Clocked in: ${existing.check_in_time}, Clocked out: ${existing.check_out_time} • ${existing.duration || ''}).`,
            record: existing
        });
    } catch (error: any) {
        console.error('Staff QR check-in error:', error);
        res.status(500).json({ error: error.message || 'Failed to process staff QR check-in' });
    }
};

// ==========================================
// STAFF ATTENDANCE REGULARIZATION & REQUESTS
// ==========================================

function computeAttendanceDuration(checkIn?: string | null, checkOut?: string | null): string | null {
    if (!checkIn || !checkOut) return null;
    const [inH, inM] = checkIn.split(':').map(Number);
    const [outH, outM] = checkOut.split(':').map(Number);
    if (isNaN(inH) || isNaN(inM) || isNaN(outH) || isNaN(outM)) return null;
    let diffMins = (outH * 60 + outM) - (inH * 60 + inM);
    if (diffMins < 0) diffMins += 24 * 60; // shift crossing midnight
    const hrs = Math.floor(diffMins / 60);
    const mins = diffMins % 60;
    return `${hrs}h ${mins}m`;
}

// POST /api/attendance/staff-requests (Staff creates Add/Edit/Delete punch request)
export const createStaffAttendanceRequest = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
        const gymId = req.gymId;
        if (!gymId) {
            res.status(401).json({ error: 'Unauthorized: Gym context missing' });
            return;
        }

        // Identify staff record
        let staffId = req.staffId;
        if (!staffId && req.user?.id) {
            const { data: staffRec } = await supabaseAdmin
                .from('gym_staff')
                .select('id')
                .eq('user_id', req.user.id)
                .eq('gym_id', gymId)
                .eq('is_deleted', false)
                .maybeSingle();
            staffId = staffRec?.id;
        }

        if (!staffId) {
            res.status(403).json({ error: 'No active staff profile linked to your user account' });
            return;
        }

        let {
            request_type, // 'ADD' | 'EDIT' | 'DELETE' (Optional, auto-detected if omitted)
            attendance_id,
            attendance_date,
            check_in_time,
            check_out_time,
            reason
        } = req.body;

        if (!attendance_date) {
            res.status(400).json({ error: 'Attendance date is required' });
            return;
        }

        if (!reason || !reason.trim()) {
            res.status(400).json({ error: 'A valid reason explaining the request is required' });
            return;
        }

        // Auto-detect or validate request_type
        let resolvedAttendanceId = attendance_id || null;
        const { data: existingAtt } = await supabaseAdmin
            .from('gym_staff_attendance')
            .select('id, check_in_time, check_out_time')
            .eq('gym_id', gymId)
            .eq('staff_id', staffId)
            .eq('attendance_date', attendance_date)
            .maybeSingle();

        if (existingAtt) {
            resolvedAttendanceId = existingAtt.id;
        }

        if (!request_type || !['ADD', 'EDIT', 'DELETE'].includes(request_type)) {
            if (!existingAtt) {
                request_type = 'ADD';
            } else {
                const hadIn = Boolean(existingAtt.check_in_time);
                const hadOut = Boolean(existingAtt.check_out_time);
                const hasIn = Boolean(check_in_time);
                const hasOut = Boolean(check_out_time);

                // If adding missing check-out without modifying check-in
                if (hasOut && !hadOut && (!hasIn || check_in_time.slice(0, 5) === existingAtt.check_in_time?.slice(0, 5))) {
                    request_type = 'ADD';
                } else if (hasIn && !hadIn && (!hasOut || check_out_time.slice(0, 5) === existingAtt.check_out_time?.slice(0, 5))) {
                    // If adding missing check-in without modifying check-out
                    request_type = 'ADD';
                } else if (!hadIn && !hadOut) {
                    request_type = 'ADD';
                } else {
                    request_type = 'EDIT';
                }
            }
        }

        if (request_type !== 'DELETE' && !check_in_time && !check_out_time) {
            res.status(400).json({ error: 'At least check-in or check-out time must be provided' });
            return;
        }

        // Check if an identical PENDING request already exists for this date and staff
        const { data: pendingReq } = await supabaseAdmin
            .from('gym_staff_attendance_requests')
            .select('id')
            .eq('gym_id', gymId)
            .eq('staff_id', staffId)
            .eq('attendance_date', attendance_date)
            .eq('status', 'PENDING')
            .maybeSingle();

        if (pendingReq) {
            res.status(400).json({
                error: `You already have a pending correction request for ${attendance_date}. Please wait for management to review it.`
            });
            return;
        }

        const { data: newRequest, error: insertErr } = await supabaseAdmin
            .from('gym_staff_attendance_requests')
            .insert({
                gym_id: gymId,
                staff_id: staffId,
                attendance_id: resolvedAttendanceId,
                request_type,
                attendance_date,
                check_in_time: check_in_time || null,
                check_out_time: check_out_time || null,
                previous_check_in_time: existingAtt?.check_in_time || null,
                previous_check_out_time: existingAtt?.check_out_time || null,
                reason: reason.trim(),
                status: 'PENDING'
            })
            .select()
            .single();

        if (insertErr) throw insertErr;

        res.status(201).json({
            message: `Your ${request_type} attendance request for ${attendance_date} has been submitted for management approval.`,
            request: newRequest
        });
    } catch (error: any) {
        console.error('Error creating staff attendance request:', error);
        res.status(500).json({ error: error.message || 'Failed to submit attendance request' });
    }
};

// GET /api/attendance/staff-requests/my (Staff views their own requests)
export const getMyStaffAttendanceRequests = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
        const gymId = req.gymId;
        let staffId = req.staffId;

        if (!staffId && req.user?.id && gymId) {
            const { data: staffRec } = await supabaseAdmin
                .from('gym_staff')
                .select('id')
                .eq('user_id', req.user.id)
                .eq('gym_id', gymId)
                .eq('is_deleted', false)
                .maybeSingle();
            staffId = staffRec?.id;
        }

        if (!staffId || !gymId) {
            res.status(200).json([]);
            return;
        }

        const { data, error } = await supabaseAdmin
            .from('gym_staff_attendance_requests')
            .select('*')
            .eq('gym_id', gymId)
            .eq('staff_id', staffId)
            .order('created_at', { ascending: false });

        if (error) throw error;

        // Attach corresponding existing attendance for comparison
        const requestsWithExisting = await Promise.all((data || []).map(async (reqItem: any) => {
            let existing = null;
            if (reqItem.attendance_id) {
                const { data: att } = await supabaseAdmin
                    .from('gym_staff_attendance')
                    .select('id, attendance_date, check_in_time, check_out_time, duration, status')
                    .eq('id', reqItem.attendance_id)
                    .maybeSingle();
                existing = att;
            }
            if (!existing) {
                const { data: att } = await supabaseAdmin
                    .from('gym_staff_attendance')
                    .select('id, attendance_date, check_in_time, check_out_time, duration, status')
                    .eq('gym_id', gymId)
                    .eq('staff_id', reqItem.staff_id)
                    .eq('attendance_date', reqItem.attendance_date)
                    .maybeSingle();
                existing = att;
            }
            return {
                ...reqItem,
                existing_attendance: existing
            };
        }));

        res.status(200).json(requestsWithExisting);
    } catch (error: any) {
        console.error('Error fetching my staff attendance requests:', error);
        res.status(500).json({ error: error.message || 'Failed to fetch attendance requests' });
    }
};

// GET /api/attendance/staff-requests (Management views all requests for this gym)
export const getAllStaffAttendanceRequests = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
        const gymId = req.gymId;
        if (!gymId) {
            res.status(401).json({ error: 'Unauthorized' });
            return;
        }

        const hasManagePermission =
            req.permissions?.includes('*') ||
            req.permissions?.includes('view_punch_requests') ||
            req.permissions?.includes('review_punch_requests') ||
            req.permissions?.includes('mark_attendance') ||
            req.permissions?.includes('view_staff_attendance') ||
            req.permissions?.includes('manage_staff_attendance') ||
            req.permissions?.includes('edit_staff');

        if (!hasManagePermission) {
            res.status(403).json({ error: 'You do not have permission to view staff attendance requests' });
            return;
        }

        const statusFilter = req.query.status as string;

        let query = supabaseAdmin
            .from('gym_staff_attendance_requests')
            .select(`
                *,
                staff:gym_staff (
                    id,
                    full_name,
                    email,
                    phone,
                    role_id,
                    gym_roles (
                        name
                    )
                )
            `)
            .eq('gym_id', gymId)
            .order('created_at', { ascending: false });

        if (statusFilter && statusFilter.toUpperCase() !== 'ALL') {
            query = query.eq('status', statusFilter.toUpperCase());
        }

        const { data, error } = await query;
        if (error) throw error;

        // Attach corresponding existing attendance for comparison so owner sees what is changed
        const requestsWithExisting = await Promise.all((data || []).map(async (reqItem: any) => {
            let existing = null;
            if (reqItem.attendance_id) {
                const { data: att } = await supabaseAdmin
                    .from('gym_staff_attendance')
                    .select('id, attendance_date, check_in_time, check_out_time, duration, status')
                    .eq('id', reqItem.attendance_id)
                    .maybeSingle();
                existing = att;
            }
            if (!existing) {
                const { data: att } = await supabaseAdmin
                    .from('gym_staff_attendance')
                    .select('id, attendance_date, check_in_time, check_out_time, duration, status')
                    .eq('gym_id', gymId)
                    .eq('staff_id', reqItem.staff_id)
                    .eq('attendance_date', reqItem.attendance_date)
                    .maybeSingle();
                existing = att;
            }
            return {
                ...reqItem,
                existing_attendance: existing
            };
        }));

        res.status(200).json(requestsWithExisting);
    } catch (error: any) {
        console.error('Error fetching all staff attendance requests:', error);
        res.status(500).json({ error: error.message || 'Failed to load staff requests' });
    }
};

// PATCH /api/attendance/staff-requests/:id/review (Owner/Manager Approves or Rejects)
export const reviewStaffAttendanceRequest = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
    try {
        const gymId = req.gymId;
        const requestId = req.params.id;
        const { action, reviewer_note } = req.body; // action: 'APPROVE' | 'REJECT'

        if (!gymId) {
            res.status(401).json({ error: 'Unauthorized' });
            return;
        }

        const hasApprovePermission =
            req.permissions?.includes('*') ||
            req.permissions?.includes('review_punch_requests') ||
            req.permissions?.includes('manage_staff_attendance') ||
            req.permissions?.includes('mark_attendance') ||
            req.permissions?.includes('edit_staff');

        if (!hasApprovePermission) {
            res.status(403).json({ error: 'You do not have permission to approve/reject attendance requests' });
            return;
        }

        if (!action || !['APPROVE', 'REJECT'].includes(action.toUpperCase())) {
            res.status(400).json({ error: "Invalid action. Must be 'APPROVE' or 'REJECT'." });
            return;
        }

        // Fetch the request
        const { data: request, error: fetchErr } = await supabaseAdmin
            .from('gym_staff_attendance_requests')
            .select('*')
            .eq('id', requestId)
            .eq('gym_id', gymId)
            .single();

        if (fetchErr || !request) {
            res.status(404).json({ error: 'Attendance request not found' });
            return;
        }

        if (request.status !== 'PENDING') {
            res.status(400).json({ error: `This request has already been ${request.status.toLowerCase()}.` });
            return;
        }

        const newStatus = action.toUpperCase() === 'APPROVE' ? 'APPROVED' : 'REJECTED';
        let snapshotPrevIn = request.previous_check_in_time ?? null;
        let snapshotPrevOut = request.previous_check_out_time ?? null;

        // If APPROVED, apply modifications to `gym_staff_attendance`
        if (newStatus === 'APPROVED') {
            if (request.request_type === 'ADD') {
                // Check if existing record exists for that date
                const { data: existingAtt } = await supabaseAdmin
                    .from('gym_staff_attendance')
                    .select('id, check_in_time, check_out_time')
                    .eq('gym_id', gymId)
                    .eq('staff_id', request.staff_id)
                    .eq('attendance_date', request.attendance_date)
                    .maybeSingle();

                if (existingAtt) {
                    if (snapshotPrevIn === null && snapshotPrevOut === null) {
                        snapshotPrevIn = existingAtt.check_in_time || null;
                        snapshotPrevOut = existingAtt.check_out_time || null;
                    }
                    const finalIn = request.check_in_time ? request.check_in_time : existingAtt.check_in_time;
                    const finalOut = request.check_out_time ? request.check_out_time : existingAtt.check_out_time;
                    const durationStr = computeAttendanceDuration(finalIn, finalOut);

                    await supabaseAdmin
                        .from('gym_staff_attendance')
                        .update({
                            check_in_time: finalIn,
                            check_out_time: finalOut,
                            duration: durationStr,
                            status: 'PRESENT',
                            updated_at: new Date().toISOString()
                        })
                        .eq('id', existingAtt.id);
                } else {
                    const durationStr = computeAttendanceDuration(request.check_in_time, request.check_out_time);
                    await supabaseAdmin
                        .from('gym_staff_attendance')
                        .insert({
                            gym_id: gymId,
                            staff_id: request.staff_id,
                            attendance_date: request.attendance_date,
                            check_in_time: request.check_in_time || null,
                            check_out_time: request.check_out_time || null,
                            duration: durationStr,
                            status: 'PRESENT'
                        });
                }
            } else if (request.request_type === 'EDIT') {
                let targetId = request.attendance_id;
                let existingRecord: { id: number; check_in_time: string | null; check_out_time: string | null } | null = null;

                if (targetId) {
                    const { data: found } = await supabaseAdmin
                        .from('gym_staff_attendance')
                        .select('id, check_in_time, check_out_time')
                        .eq('id', targetId)
                        .maybeSingle();
                    existingRecord = found;
                } else {
                    const { data: found } = await supabaseAdmin
                        .from('gym_staff_attendance')
                        .select('id, check_in_time, check_out_time')
                        .eq('gym_id', gymId)
                        .eq('staff_id', request.staff_id)
                        .eq('attendance_date', request.attendance_date)
                        .maybeSingle();
                    existingRecord = found;
                    targetId = found?.id;
                }

                if (targetId && existingRecord) {
                    if (snapshotPrevIn === null && snapshotPrevOut === null) {
                        snapshotPrevIn = existingRecord.check_in_time || null;
                        snapshotPrevOut = existingRecord.check_out_time || null;
                    }
                    // Only overwrite the punch that was actually requested; preserve the other punch!
                    const finalIn = request.check_in_time ? request.check_in_time : existingRecord.check_in_time;
                    const finalOut = request.check_out_time ? request.check_out_time : existingRecord.check_out_time;
                    const durationStr = computeAttendanceDuration(finalIn, finalOut);

                    await supabaseAdmin
                        .from('gym_staff_attendance')
                        .update({
                            check_in_time: finalIn,
                            check_out_time: finalOut,
                            duration: durationStr,
                            status: 'PRESENT',
                            updated_at: new Date().toISOString()
                        })
                        .eq('id', targetId);
                } else {
                    const durationStr = computeAttendanceDuration(request.check_in_time, request.check_out_time);
                    // Fallback to insert if record wasn't found
                    await supabaseAdmin
                        .from('gym_staff_attendance')
                        .insert({
                            gym_id: gymId,
                            staff_id: request.staff_id,
                            attendance_date: request.attendance_date,
                            check_in_time: request.check_in_time || null,
                            check_out_time: request.check_out_time || null,
                            duration: durationStr,
                            status: 'PRESENT'
                        });
                }
            } else if (request.request_type === 'DELETE') {
                if (request.attendance_id) {
                    await supabaseAdmin
                        .from('gym_staff_attendance')
                        .delete()
                        .eq('id', request.attendance_id);
                } else {
                    await supabaseAdmin
                        .from('gym_staff_attendance')
                        .delete()
                        .eq('gym_id', gymId)
                        .eq('staff_id', request.staff_id)
                        .eq('attendance_date', request.attendance_date);
                }
            }
        }

        // Update the request status
        const { data: updatedReq, error: updErr } = await supabaseAdmin
            .from('gym_staff_attendance_requests')
            .update({
                status: newStatus,
                previous_check_in_time: snapshotPrevIn,
                previous_check_out_time: snapshotPrevOut,
                reviewer_id: req.user?.id || null,
                reviewer_note: reviewer_note ? reviewer_note.trim() : null,
                reviewed_at: new Date().toISOString(),
                updated_at: new Date().toISOString()
            })
            .eq('id', requestId)
            .select(`
                *,
                staff:gym_staff (
                    id,
                    full_name,
                    email
                )
            `)
            .single();

        if (updErr) throw updErr;

        res.status(200).json({
            message: `Attendance request has been ${newStatus.toLowerCase()} successfully.`,
            request: updatedReq
        });
    } catch (error: any) {
        console.error('Error reviewing staff attendance request:', error);
        res.status(500).json({ error: error.message || 'Failed to review attendance request' });
    }
};
