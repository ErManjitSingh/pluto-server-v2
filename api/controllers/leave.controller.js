import mongoose from 'mongoose';
import Leave from '../models/leave.model.js';
import Maker from '../models/maker.model.js';
import Attendance from '../models/attendance.model.js';
import { toDateString, toMonthString } from './attendance.controller.js';

function isValidObjectId(id) {
  if (!id || typeof id !== 'string') return false;
  return mongoose.Types.ObjectId.isValid(id) && String(new mongoose.Types.ObjectId(id)) === id;
}

async function loadMakerSnapshot(userId) {
  const maker = await Maker.findById(userId)
    .select('firstName lastName email designation managerId managerName')
    .lean();
  if (!maker) return null;
  const userName = [maker.firstName, maker.lastName].filter(Boolean).join(' ').trim() || null;
  return {
    userName,
    email: maker.email || null,
    designation: maker.designation || null,
    managerId: maker.managerId || null,
    managerName: maker.managerName || null,
  };
}

async function resolveApproverName(approverId, fallbackName) {
  if (fallbackName != null && String(fallbackName).trim()) {
    return String(fallbackName).trim();
  }
  if (!approverId || !isValidObjectId(String(approverId))) return null;
  const maker = await Maker.findById(approverId).select('firstName lastName').lean();
  if (!maker) return null;
  return [maker.firstName, maker.lastName].filter(Boolean).join(' ').trim() || null;
}

/**
 * After both manager + HR approve: medical → present, casual → absent.
 */
async function applyAttendanceForApprovedLeave(leave) {
  if (!leave || leave.attendanceApplied) return leave;
  if (leave.status !== 'approved') return leave;

  const attendanceStatus = leave.leaveType === 'medical' ? 'present' : 'absent';
  const note =
    leave.leaveType === 'medical'
      ? 'Marked present — approved medical leave'
      : 'Marked absent — approved casual leave';

  const snapshot = await loadMakerSnapshot(leave.userId);
  if (!snapshot) {
    throw Object.assign(new Error('User not found for attendance update'), { statusCode: 404 });
  }

  let existing = await Attendance.findOne({ userId: leave.userId, date: leave.date });
  if (!existing) {
    try {
      await Attendance.create({
        userId: leave.userId,
        date: leave.date,
        month: leave.month || toMonthString(leave.date),
        status: attendanceStatus,
        markedAt: new Date(),
        note,
        ...snapshot,
      });
    } catch (error) {
      if (error?.code !== 11000) throw error;
      existing = await Attendance.findOne({ userId: leave.userId, date: leave.date });
    }
  }

  if (existing) {
    existing.status = attendanceStatus;
    existing.note = note;
    await existing.save();
  }

  leave.attendanceApplied = true;
  await leave.save();
  return leave;
}

/**
 * POST /apply
 * Body: { userId, leaveType: 'medical'|'casual', date?, reason?, image? }
 * Medical leave requires image (medical proof URL).
 */
export const applyLeave = async (req, res, next) => {
  try {
    const userId = req.body.userId != null ? String(req.body.userId) : '';
    const leaveType = String(req.body.leaveType || '').trim().toLowerCase();
    const date = req.body.date ? String(req.body.date).trim() : toDateString();
    const reason = req.body.reason != null ? String(req.body.reason).trim() : null;
    const image = req.body.image != null ? String(req.body.image).trim() : '';

    if (!isValidObjectId(userId)) {
      return res.status(400).json({ success: false, message: 'Valid userId is required' });
    }
    if (!['medical', 'casual'].includes(leaveType)) {
      return res.status(400).json({ success: false, message: 'leaveType must be medical or casual' });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ success: false, message: 'date must be YYYY-MM-DD' });
    }
    if (reason && reason.length > 2000) {
      return res.status(400).json({ success: false, message: 'reason must be 2000 characters or less' });
    }
    if (leaveType === 'medical' && !image) {
      return res.status(400).json({
        success: false,
        message: 'Medical leave requires an image (prescription / medical proof)',
      });
    }

    const snapshot = await loadMakerSnapshot(userId);
    if (!snapshot) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const month = toMonthString(date);

    if (leaveType === 'medical') {
      const existingMedical = await Leave.findOne({
        userId,
        month,
        leaveType: 'medical',
        status: { $in: ['pending', 'approved'] },
      }).lean();
      if (existingMedical) {
        return res.status(409).json({
          success: false,
          message: 'Only 1 medical leave is allowed per month',
          data: existingMedical,
        });
      }
    }

    const duplicate = await Leave.findOne({
      userId,
      date,
      leaveType,
      status: { $in: ['pending', 'approved'] },
    }).lean();
    if (duplicate) {
      return res.status(409).json({
        success: false,
        message: 'Leave already applied for this date and type',
        data: duplicate,
      });
    }

    const leave = await Leave.create({
      userId,
      leaveType,
      date,
      month,
      reason: reason || null,
      image: image || null,
      status: 'pending',
      ...snapshot,
    });

    return res.status(201).json({
      success: true,
      message: 'Leave applied successfully',
      data: leave,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PATCH /approve-manager/:id
 * Body: { approvedBy, approvedByName?, note? }
 */
export const approveLeaveByManager = async (req, res, next) => {
  try {
    const { id } = req.params;
    const approvedBy = req.body.approvedBy != null ? String(req.body.approvedBy) : '';
    const note = req.body.note != null ? String(req.body.note).trim() : null;

    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid leave id' });
    }
    if (!isValidObjectId(approvedBy)) {
      return res.status(400).json({ success: false, message: 'Valid approvedBy is required' });
    }

    const leave = await Leave.findById(id);
    if (!leave) {
      return res.status(404).json({ success: false, message: 'Leave not found' });
    }
    if (leave.status === 'rejected') {
      return res.status(400).json({ success: false, message: 'Leave was already rejected' });
    }
    if (leave.status === 'approved') {
      return res.status(200).json({ success: true, message: 'Leave already fully approved', data: leave });
    }
    if (leave.managerApproval?.status === 'approved') {
      return res.status(200).json({ success: true, message: 'Manager already approved', data: leave });
    }

    const approvedByName = await resolveApproverName(approvedBy, req.body.approvedByName);
    leave.managerApproval = {
      status: 'approved',
      approvedBy,
      approvedByName,
      actedAt: new Date(),
      note: note || null,
    };

    if (leave.hrApproval?.status === 'approved') {
      leave.status = 'approved';
      await leave.save();
      await applyAttendanceForApprovedLeave(leave);
    } else {
      await leave.save();
    }

    return res.status(200).json({
      success: true,
      message:
        leave.status === 'approved'
          ? 'Leave fully approved — attendance updated'
          : 'Manager approved — waiting for HR',
      data: leave,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PATCH /approve-hr/:id
 * Body: { approvedBy, approvedByName?, note? }
 */
export const approveLeaveByHr = async (req, res, next) => {
  try {
    const { id } = req.params;
    const approvedBy = req.body.approvedBy != null ? String(req.body.approvedBy) : '';
    const note = req.body.note != null ? String(req.body.note).trim() : null;

    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid leave id' });
    }
    if (!isValidObjectId(approvedBy)) {
      return res.status(400).json({ success: false, message: 'Valid approvedBy is required' });
    }

    const leave = await Leave.findById(id);
    if (!leave) {
      return res.status(404).json({ success: false, message: 'Leave not found' });
    }
    if (leave.status === 'rejected') {
      return res.status(400).json({ success: false, message: 'Leave was already rejected' });
    }
    if (leave.status === 'approved') {
      return res.status(200).json({ success: true, message: 'Leave already fully approved', data: leave });
    }
    if (leave.hrApproval?.status === 'approved') {
      return res.status(200).json({ success: true, message: 'HR already approved', data: leave });
    }

    const approvedByName = await resolveApproverName(approvedBy, req.body.approvedByName);
    leave.hrApproval = {
      status: 'approved',
      approvedBy,
      approvedByName,
      actedAt: new Date(),
      note: note || null,
    };

    if (leave.managerApproval?.status === 'approved') {
      leave.status = 'approved';
      await leave.save();
      await applyAttendanceForApprovedLeave(leave);
    } else {
      await leave.save();
    }

    return res.status(200).json({
      success: true,
      message:
        leave.status === 'approved'
          ? 'Leave fully approved — attendance updated'
          : 'HR approved — waiting for manager',
      data: leave,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PATCH /reject/:id
 * Casual only. Medical cannot be rejected.
 * Body: { rejectedBy, rejectedByName?, role: 'manager'|'hr', reason? }
 */
export const rejectLeave = async (req, res, next) => {
  try {
    const { id } = req.params;
    const rejectedBy = req.body.rejectedBy != null ? String(req.body.rejectedBy) : '';
    const role = String(req.body.role || '').trim().toLowerCase();
    const reason = req.body.reason != null ? String(req.body.reason).trim() : null;

    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid leave id' });
    }
    if (!isValidObjectId(rejectedBy)) {
      return res.status(400).json({ success: false, message: 'Valid rejectedBy is required' });
    }
    if (!['manager', 'hr'].includes(role)) {
      return res.status(400).json({ success: false, message: "role must be 'manager' or 'hr'" });
    }

    const leave = await Leave.findById(id);
    if (!leave) {
      return res.status(404).json({ success: false, message: 'Leave not found' });
    }

    if (leave.leaveType === 'medical') {
      return res.status(400).json({
        success: false,
        message: 'Medical leave cannot be rejected',
      });
    }

    if (leave.status === 'approved') {
      return res.status(400).json({ success: false, message: 'Approved leave cannot be rejected' });
    }
    if (leave.status === 'rejected') {
      return res.status(200).json({ success: true, message: 'Leave already rejected', data: leave });
    }

    const rejectedByName = await resolveApproverName(rejectedBy, req.body.rejectedByName);
    const rejection = {
      status: 'rejected',
      approvedBy: rejectedBy,
      approvedByName: rejectedByName,
      actedAt: new Date(),
      note: reason || null,
    };

    if (role === 'manager') leave.managerApproval = rejection;
    else leave.hrApproval = rejection;

    leave.status = 'rejected';
    leave.rejectionReason = reason || null;
    await leave.save();

    return res.status(200).json({
      success: true,
      message: 'Casual leave rejected',
      data: leave,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /user/:userId — person's own leave list
 * Query: ?month=YYYY-MM&status=&leaveType=
 */
export const getLeavesByUser = async (req, res, next) => {
  try {
    const { userId } = req.params;
    if (!isValidObjectId(userId)) {
      return res.status(400).json({ success: false, message: 'Invalid userId' });
    }

    const filter = { userId };
    if (req.query.month) filter.month = String(req.query.month).trim();
    if (req.query.status) filter.status = String(req.query.status).trim();
    if (req.query.leaveType) filter.leaveType = String(req.query.leaveType).trim().toLowerCase();
    if (req.query.date) filter.date = String(req.query.date).trim();

    const records = await Leave.find(filter).sort({ date: -1, createdAt: -1 }).lean();

    return res.status(200).json({
      success: true,
      userId,
      total: records.length,
      data: records,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /:id
 */
export const getLeaveById = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid leave id' });
    }

    const leave = await Leave.findById(id).lean();
    if (!leave) {
      return res.status(404).json({ success: false, message: 'Leave not found' });
    }

    return res.status(200).json({ success: true, data: leave });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /pending — pending leaves for manager/HR queues
 * Query: ?managerId=&status=pending
 */
export const getPendingLeaves = async (req, res, next) => {
  try {
    const filter = {};
    if (req.query.status) filter.status = String(req.query.status).trim();
    else filter.status = 'pending';
    if (req.query.managerId) filter.managerId = String(req.query.managerId);
    if (req.query.leaveType) filter.leaveType = String(req.query.leaveType).trim().toLowerCase();
    if (req.query.month) filter.month = String(req.query.month).trim();

    const records = await Leave.find(filter).sort({ createdAt: -1 }).lean();

    return res.status(200).json({
      success: true,
      total: records.length,
      data: records,
    });
  } catch (error) {
    next(error);
  }
};
