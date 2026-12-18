import express from 'express';
import {
  registerMember,
  loginMember,
  switchMemberGym,
  getMemberMe,
  getMemberDashboardData,
  changeMemberPassword,
  submitPaymentReference,
} from '../controllers/memberAuthController';
import { authenticateMember } from '../middleware/memberAuthMiddleware';

const router = express.Router();

// Public auth endpoints
router.post('/register', registerMember);
router.post('/login', loginMember);

// Protected member portal endpoints
router.post('/switch-gym', authenticateMember, switchMemberGym);
router.get('/me', authenticateMember, getMemberMe);
router.get('/dashboard', authenticateMember, getMemberDashboardData);
router.post('/change-password', authenticateMember, changeMemberPassword);
router.post('/submit-payment-reference', authenticateMember, submitPaymentReference);

export default router;
