import express from 'express';
import {
  applyLeave,
  approveLeaveByManager,
  approveLeaveByHr,
  rejectLeave,
  getLeavesByUser,
  getLeaveById,
  getPendingLeaves,
} from '../controllers/leave.controller.js';

const router = express.Router();

/** Apply medical or casual leave */
router.post('/apply', applyLeave);

/** Pending / filtered leave queue (manager / HR) */
router.get('/pending', getPendingLeaves);

/** Person's own leave list */
router.get('/user/:userId', getLeavesByUser);

/** Single leave */
router.get('/:id', getLeaveById);

/** Manager / HR approve — both required for final approval */
router.patch('/approve-manager/:id', approveLeaveByManager);
router.patch('/approve-hr/:id', approveLeaveByHr);

/** Reject casual leave only (medical cannot be rejected) */
router.patch('/reject/:id', rejectLeave);

export default router;
