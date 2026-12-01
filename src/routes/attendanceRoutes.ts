import { Router } from 'express';
import {
    handleWebhook,
    getMemberAttendance,
    getStaffAttendance,
    manualPunch,
    getMapping,
    saveMapping,
    getGymAttendanceConfig,
    updateGymAttendanceConfig,
    regenerateAttendanceToken,
    memberQrCheckIn,
    getMemberTodayAttendance,
    staffQrCheckIn,
    getStaffTodayAttendance,
    createStaffAttendanceRequest,
    getMyStaffAttendanceRequests,
    getAllStaffAttendanceRequests,
    reviewStaffAttendanceRequest
} from '../controllers/attendanceController';
import { authenticate } from '../middleware/authMiddleware';
import { authenticateMember } from '../middleware/memberAuthMiddleware';

const router = Router();

// Used by external devices/systems. Still requires to identify the gym via API key or similar.
// Webhook for ZKTeco. Devices will send POST to /webhook/:gymId
// No authenticate middleware because devices don't have user tokens.
router.post('/webhook/:gymId', handleWebhook);

// Member QR Attendance endpoints (uses member JWT session)
router.post('/member-checkin', authenticateMember, memberQrCheckIn);
router.get('/member-today', authenticateMember, getMemberTodayAttendance);

// Protected routes for gym owner / staff dashboard
router.use(authenticate);

// Staff / Trainer QR Attendance endpoints
router.post('/staff-checkin', staffQrCheckIn);
router.get('/staff-today', getStaffTodayAttendance);

// Staff Attendance Regularization & Punch Requests
router.post('/staff-requests', createStaffAttendanceRequest);
router.get('/staff-requests/my', getMyStaffAttendanceRequests);
router.get('/staff-requests', getAllStaffAttendanceRequests);
router.patch('/staff-requests/:id/review', reviewStaffAttendanceRequest);

// Gym QR Attendance Configuration & Poster
router.get('/config', getGymAttendanceConfig);
router.put('/config', updateGymAttendanceConfig);
router.post('/config/regenerate-token', regenerateAttendanceToken);

router.get('/members', getMemberAttendance);
router.get('/staff', getStaffAttendance);
router.post('/manual-punch', manualPunch);
router.get('/mapping/:userType/:userId', getMapping);
router.post('/mapping', saveMapping);

export default router;
