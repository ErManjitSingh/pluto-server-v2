import mongoose from 'mongoose';
import Attendance from '../models/attendance.model.js';
import Maker from '../models/maker.model.js';

const ATTENDANCE_TZ = 'Asia/Kolkata';

function isValidObjectId(id) {
  if (!id || typeof id !== 'string') return false;
  return mongoose.Types.ObjectId.isValid(id) && String(new mongoose.Types.ObjectId(id)) === id;
}

/** Local calendar date in YYYY-MM-DD (default: India). */
export function toDateString(date = new Date(), timeZone = ATTENDANCE_TZ) {
  return new Intl.DateTimeFormat('en-CA', { timeZone }).format(date);
}

export function toMonthString(dateStr) {
  return String(dateStr).slice(0, 7);
}

function clampCount(value) {
  const count = Math.floor(Number(value));
  if (!Number.isFinite(count) || count < 0) return 0;
  return Math.min(count, 999);
}

function parseDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function slotTime(row) {
  const value = row?.windowEnd || row?.windowStart || row?.submittedAt || 0;
  const time = new Date(value).getTime();
  return Number.isFinite(time) ? time : 0;
}

/** The hour already saved immediately before this one. Later hours are ignored. */
function findPreviousHourlySlot(rows, slotKey, windowStart) {
  const others = (Array.isArray(rows) ? rows : []).filter((row) => row && row.slotKey !== slotKey);
  if (!others.length) return null;
  const startMs = windowStart ? new Date(windowStart).getTime() : NaN;
  if (Number.isFinite(startMs)) {
    const earlier = others
      .filter((row) => slotTime(row) > 0 && slotTime(row) <= startMs)
      .sort((a, b) => slotTime(b) - slotTime(a));
    if (earlier.length) return earlier[0];
    if (others.some((row) => slotTime(row) > 0)) return null;
  }
  return (
    others
      .filter((row) => String(row.slotKey) < String(slotKey))
      .sort((a, b) => String(b.slotKey).localeCompare(String(a.slotKey)))[0] || null
  );
}

function parseFollowUpType(value) {
  if (value == null || value === '') return '';
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'previous' || normalized === 'new') return normalized;
  return '';
}

function parseCurrentLocation(value) {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return null;
  const latitude = value.latitude != null && value.latitude !== '' ? Number(value.latitude) : null;
  const longitude = value.longitude != null && value.longitude !== '' ? Number(value.longitude) : null;
  const accuracy = value.accuracy != null && value.accuracy !== '' ? Number(value.accuracy) : null;
  const address = value.address != null ? String(value.address).trim() : null;
  if (
    (latitude != null && Number.isNaN(latitude)) ||
    (longitude != null && Number.isNaN(longitude)) ||
    (accuracy != null && Number.isNaN(accuracy))
  ) {
    return undefined;
  }
  if (latitude == null && longitude == null && accuracy == null && !address) return null;
  return { latitude, longitude, accuracy, address: address || null };
}

async function loadMakerSnapshot(userId) {
  const maker = await Maker.findById(userId)
    .select('firstName lastName email designation teamLeaderId teamLeaderName managerId managerName')
    .lean();
  if (!maker) return null;
  const userName = [maker.firstName, maker.lastName].filter(Boolean).join(' ').trim() || null;
  return {
    userName,
    email: maker.email || null,
    designation: maker.designation || null,
    teamLeaderId: maker.teamLeaderId || null,
    teamLeaderName: maker.teamLeaderName || null,
    managerId: maker.managerId || null,
    managerName: maker.managerName || null,
  };
}

const DEACTIVATION_ABSENT_NOTE =
  'Marked absent because account deactivation stayed on for more than 3 hours during office hours (10:00 AM–6:00 PM).';

/**
 * Mark one maker absent for the India calendar date when deactivation was turned on.
 * Creates the day's row when missing. Leaves an existing absent row unchanged.
 */
function deactivationAttendanceNote(userNote) {
  const text = typeof userNote === 'string' ? userNote.trim() : '';
  return text || DEACTIVATION_ABSENT_NOTE;
}

export async function markUserAbsentForDeactivation(userId, openedAt, userNote = null) {
  const date = toDateString(new Date(openedAt));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { marked: false, reason: 'invalid_date' };
  }

  const snapshot = await loadMakerSnapshot(userId);
  if (!snapshot) return { marked: false, reason: 'user_not_found' };
  const note = deactivationAttendanceNote(userNote);

  let existing = await Attendance.findOne({ userId, date });
  if (!existing) {
    try {
      await Attendance.create({
        userId,
        date,
        month: toMonthString(date),
        status: 'absent',
        markedAt: new Date(),
        note,
        ...snapshot,
      });
      return { marked: true, created: true, date };
    } catch (error) {
      if (error?.code !== 11000) throw error;
      existing = await Attendance.findOne({ userId, date });
    }
  }

  if (!existing) return { marked: false, reason: 'not_found' };
  if (existing.status === 'absent') return { marked: true, alreadyAbsent: true, date };

  existing.status = 'absent';
  if (!existing.note) existing.note = note;
  await existing.save();
  return { marked: true, updated: true, date };
}

/**
 * POST /mark — Mark attendance for today (or a given date).
 * Body: { userId, date?, status?, note?, image?, currentLocation? }
 */
export const markAttendance = async (req, res, next) => {
  try {
    const { userId, status = 'present', note, image, currentLocation } = req.body;
    const date = req.body.date ? String(req.body.date).trim() : toDateString();

    if (!userId || !isValidObjectId(String(userId))) {
      return res.status(400).json({ success: false, message: 'Valid userId is required' });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ success: false, message: 'date must be YYYY-MM-DD' });
    }
    if (!['present', 'absent', 'half-day', 'late'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status' });
    }

    const parsedLocation = parseCurrentLocation(currentLocation);
    if (currentLocation !== undefined && parsedLocation === undefined) {
      return res.status(400).json({
        success: false,
        message: 'currentLocation latitude, longitude, and accuracy must be numbers',
      });
    }

    const existing = await Attendance.findOne({ userId, date }).lean();
    if (existing) {
      return res.status(409).json({
        success: false,
        message: 'Attendance already marked for this date',
        data: existing,
        alreadyMarked: true,
      });
    }

    const snapshot = await loadMakerSnapshot(userId);
    if (!snapshot) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const doc = await Attendance.create({
      userId,
      date,
      month: toMonthString(date),
      status,
      markedAt: new Date(),
      note: note != null ? String(note).trim() : null,
      image: image != null ? String(image).trim() : null,
      currentLocation: parsedLocation,
      ...snapshot,
    });

    return res.status(201).json({
      success: true,
      message: 'Attendance marked successfully',
      data: doc,
      alreadyMarked: false,
    });
  } catch (error) {
    if (error?.code === 11000) {
      const existing = await Attendance.findOne({
        userId: req.body.userId,
        date: req.body.date ? String(req.body.date).trim() : toDateString(),
      }).lean();
      return res.status(409).json({
        success: false,
        message: 'Attendance already marked for this date',
        data: existing,
        alreadyMarked: true,
      });
    }
    next(error);
  }
};

/**
 * POST /logout — Stamp logout time and logout photo on the day's attendance.
 * Body: { userId, date?, logoutImage, logoutLocation? }
 */
export const logoutAttendance = async (req, res, next) => {
  try {
    const { userId, logoutLocation } = req.body;
    const date = req.body.date ? String(req.body.date).trim() : toDateString();
    const logoutImage = req.body.logoutImage != null ? String(req.body.logoutImage).trim() : '';

    if (!userId || !isValidObjectId(String(userId))) {
      return res.status(400).json({ success: false, message: 'Valid userId is required' });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ success: false, message: 'date must be YYYY-MM-DD' });
    }
    if (!logoutImage) {
      return res.status(400).json({ success: false, message: 'Logout photo is required' });
    }

    const parsedLocation = parseCurrentLocation(logoutLocation);
    if (logoutLocation !== undefined && parsedLocation === undefined) {
      return res.status(400).json({
        success: false,
        message: 'logoutLocation latitude, longitude, and accuracy must be numbers',
      });
    }

    const existing = await Attendance.findOne({ userId, date });
    if (!existing) {
      return res.status(404).json({
        success: false,
        message: 'Mark attendance before logout',
        marked: false,
      });
    }

    existing.logoutAt = new Date();
    existing.logoutImage = logoutImage;
    if (parsedLocation) existing.logoutLocation = parsedLocation;
    await existing.save();

    return res.status(200).json({
      success: true,
      message: 'Logout time saved',
      loggedOut: true,
      data: existing,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /follow-up — Save one hourly follow-up on that day's attendance row.
 * Body: { userId, dateKey, slotKey, windowStart, windowEnd, afterOffice, followups, prospects, pipeline, details, submittedAt, followUpType }
 * followUpType is required once an earlier hour exists: "previous" (same follow-up) or "new".
 */
export const saveHourlyFollowUp = async (req, res, next) => {
  try {
    const userId = req.body.userId != null ? String(req.body.userId) : '';
    const date = String(req.body.dateKey || req.body.date || '').trim() || toDateString();
    const slotKey = req.body.slotKey != null ? String(req.body.slotKey).trim() : '';
    const details = req.body.details != null ? String(req.body.details).trim() : '';

    if (!isValidObjectId(userId)) {
      return res.status(400).json({ success: false, message: 'Valid userId is required' });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ success: false, message: 'dateKey must be YYYY-MM-DD' });
    }
    if (!slotKey || !slotKey.startsWith(date)) {
      return res.status(400).json({ success: false, message: 'slotKey must belong to this date' });
    }
    if (!details) {
      return res.status(400).json({ success: false, message: 'details is required' });
    }
    if (details.length > 2000) {
      return res.status(400).json({ success: false, message: 'details must be 2000 characters or less' });
    }

    const attendance = await Attendance.findOne({ userId, date });
    if (!attendance) {
      return res.status(404).json({
        success: false,
        message: "Mark today's attendance before saving this hour",
        marked: false,
      });
    }

    if (!Array.isArray(attendance.hourlyFollowUps)) attendance.hourlyFollowUps = [];
    const index = attendance.hourlyFollowUps.findIndex((row) => row.slotKey === slotKey);
    const windowStart = parseDate(req.body.windowStart);
    const previousSlot = findPreviousHourlySlot(attendance.hourlyFollowUps, slotKey, windowStart);
    let followUpType = parseFollowUpType(req.body.followUpType);

    if (previousSlot) {
      if (!followUpType && index >= 0) {
        followUpType = parseFollowUpType(attendance.hourlyFollowUps[index]?.followUpType);
      }
      if (!followUpType) {
        return res.status(400).json({
          success: false,
          needsConfirmation: true,
          message: 'Is this your previous follow-up or a new one?',
          previousSlot: {
            slotKey: previousSlot.slotKey,
            windowStart: previousSlot.windowStart,
            windowEnd: previousSlot.windowEnd,
            followups: previousSlot.followups,
            prospects: previousSlot.prospects,
            pipeline: previousSlot.pipeline,
          },
        });
      }
    } else if (followUpType === 'previous') {
      return res.status(400).json({
        success: false,
        message: 'There is no previous follow-up for this day. Mark this hour as a new one.',
      });
    } else {
      followUpType = 'new';
    }

    const entry = {
      slotKey,
      windowStart,
      windowEnd: parseDate(req.body.windowEnd),
      afterOffice: Boolean(req.body.afterOffice),
      followups: clampCount(req.body.followups),
      prospects: clampCount(req.body.prospects),
      pipeline: clampCount(req.body.pipeline),
      followUpType,
      previousSlotKey: followUpType === 'previous' ? previousSlot.slotKey : null,
      details,
      submittedAt: parseDate(req.body.submittedAt) || new Date(),
    };
    if (index >= 0) attendance.hourlyFollowUps.set(index, entry);
    else attendance.hourlyFollowUps.push(entry);
    await attendance.save();

    return res.status(index >= 0 ? 200 : 201).json({
      success: true,
      message: index >= 0 ? 'Hourly follow-up updated' : 'Hourly follow-up saved',
      data: attendance,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /today/:userId — Check whether user marked attendance today (for CRM button state).
 */
export const getTodayAttendance = async (req, res, next) => {
  try {
    const { userId } = req.params;
    if (!isValidObjectId(userId)) {
      return res.status(400).json({ success: false, message: 'Invalid userId' });
    }

    const date = req.query.date ? String(req.query.date).trim() : toDateString();
    const record = await Attendance.findOne({ userId, date }).lean();

    return res.status(200).json({
      success: true,
      date,
      marked: Boolean(record),
      loggedOut: Boolean(record?.logoutAt),
      data: record,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /user/:userId — Day-wise or month-wise records for one user.
 * Query: ?month=2026-06 or ?date=2026-06-17
 */
export const getAttendanceByUser = async (req, res, next) => {
  try {
    const { userId } = req.params;
    if (!isValidObjectId(userId)) {
      return res.status(400).json({ success: false, message: 'Invalid userId' });
    }

    const filter = { userId };
    if (req.query.month) filter.month = String(req.query.month).trim();
    if (req.query.date) filter.date = String(req.query.date).trim();

    const records = await Attendance.find(filter).sort({ date: -1 }).lean();

    const summary = {
      total: records.length,
      present: records.filter((r) => r.status === 'present').length,
      absent: records.filter((r) => r.status === 'absent').length,
      halfDay: records.filter((r) => r.status === 'half-day').length,
      late: records.filter((r) => r.status === 'late').length,
    };

    return res.status(200).json({
      success: true,
      userId,
      month: req.query.month || null,
      date: req.query.date || null,
      summary,
      data: records,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /user/:userId/month/:month — Calendar-style month view for one user.
 */
export const getAttendanceByUserMonth = async (req, res, next) => {
  try {
    const { userId, month } = req.params;
    if (!isValidObjectId(userId)) {
      return res.status(400).json({ success: false, message: 'Invalid userId' });
    }
    if (!/^\d{4}-\d{2}$/.test(month)) {
      return res.status(400).json({ success: false, message: 'month must be YYYY-MM' });
    }

    const records = await Attendance.find({ userId, month }).sort({ date: 1 }).lean();
    const byDate = {};
    for (const row of records) {
      byDate[row.date] = row;
    }

    return res.status(200).json({
      success: true,
      userId,
      month,
      totalMarkedDays: records.length,
      byDate,
      data: records,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /month/:month — All users' attendance for a month (admin / HR view).
 */
export const getAttendanceByMonth = async (req, res, next) => {
  try {
    const { month } = req.params;
    if (!/^\d{4}-\d{2}$/.test(month)) {
      return res.status(400).json({ success: false, message: 'month must be YYYY-MM' });
    }

    const filter = { month };
    if (req.query.teamLeaderId) filter.teamLeaderId = String(req.query.teamLeaderId);
    if (req.query.managerId) filter.managerId = String(req.query.managerId);
    if (req.query.status) filter.status = String(req.query.status);

    const records = await Attendance.find(filter).sort({ date: -1, userName: 1 }).lean();

    return res.status(200).json({
      success: true,
      month,
      total: records.length,
      data: records,
    });
  } catch (error) {
    next(error);
  }
};

/** GET /team-leader/:teamLeaderId/month/:month */
export const getAttendanceByTeamLeader = async (req, res, next) => {
  try {
    const { teamLeaderId, month } = req.params;
    if (!/^\d{4}-\d{2}$/.test(month)) {
      return res.status(400).json({ success: false, message: 'month must be YYYY-MM' });
    }

    const records = await Attendance.find({ teamLeaderId, month })
      .sort({ date: -1, userName: 1 })
      .lean();

    const byUser = {};
    for (const row of records) {
      const key = String(row.userId);
      if (!byUser[key]) {
        byUser[key] = { userId: row.userId, userName: row.userName, days: [] };
      }
      byUser[key].days.push(row);
    }

    return res.status(200).json({
      success: true,
      teamLeaderId,
      month,
      totalRecords: records.length,
      users: Object.values(byUser),
      data: records,
    });
  } catch (error) {
    next(error);
  }
};

/** GET /manager/:managerId/month/:month */
export const getAttendanceByManager = async (req, res, next) => {
  try {
    const { managerId, month } = req.params;
    if (!/^\d{4}-\d{2}$/.test(month)) {
      return res.status(400).json({ success: false, message: 'month must be YYYY-MM' });
    }

    const records = await Attendance.find({ managerId, month })
      .sort({ date: -1, userName: 1 })
      .lean();

    const byUser = {};
    for (const row of records) {
      const key = String(row.userId);
      if (!byUser[key]) {
        byUser[key] = { userId: row.userId, userName: row.userName, days: [] };
      }
      byUser[key].days.push(row);
    }

    return res.status(200).json({
      success: true,
      managerId,
      month,
      totalRecords: records.length,
      users: Object.values(byUser),
      data: records,
    });
  } catch (error) {
    next(error);
  }
};

/** PUT /update/:id — Edit a day's attendance (login time, status, logout, location, etc.). */
export const updateAttendance = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid attendance id' });
    }

    const setFields = {};
    const {
      status,
      note,
      image,
      currentLocation,
      markedAt,
      logoutAt,
      logoutImage,
      logoutLocation,
      userName,
      email,
      designation,
      teamLeaderId,
      teamLeaderName,
      managerId,
      managerName,
      date,
      month,
    } = req.body;

    if (status !== undefined) {
      if (!['present', 'absent', 'half-day', 'late'].includes(status)) {
        return res.status(400).json({ success: false, message: 'Invalid status' });
      }
      setFields.status = status;
    }
    if (note !== undefined) setFields.note = note != null ? String(note).trim() : null;
    if (image !== undefined) setFields.image = image != null ? String(image).trim() : null;
    if (logoutImage !== undefined) {
      setFields.logoutImage = logoutImage != null ? String(logoutImage).trim() : null;
    }
    if (userName !== undefined) setFields.userName = userName != null ? String(userName).trim() : null;
    if (email !== undefined) setFields.email = email != null ? String(email).trim() : null;
    if (designation !== undefined) {
      setFields.designation = designation != null ? String(designation).trim() : null;
    }
    if (teamLeaderId !== undefined) {
      setFields.teamLeaderId = teamLeaderId != null ? String(teamLeaderId) : null;
    }
    if (teamLeaderName !== undefined) {
      setFields.teamLeaderName = teamLeaderName != null ? String(teamLeaderName).trim() : null;
    }
    if (managerId !== undefined) setFields.managerId = managerId != null ? String(managerId) : null;
    if (managerName !== undefined) {
      setFields.managerName = managerName != null ? String(managerName).trim() : null;
    }

    if (date !== undefined) {
      const nextDate = String(date).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
        return res.status(400).json({ success: false, message: 'date must be YYYY-MM-DD' });
      }
      setFields.date = nextDate;
      setFields.month = toMonthString(nextDate);
    } else if (month !== undefined) {
      const nextMonth = String(month).trim();
      if (!/^\d{4}-\d{2}$/.test(nextMonth)) {
        return res.status(400).json({ success: false, message: 'month must be YYYY-MM' });
      }
      setFields.month = nextMonth;
    }

    if (markedAt !== undefined) {
      if (markedAt === null || markedAt === '') {
        setFields.markedAt = null;
      } else {
        const parsed = parseDate(markedAt);
        if (!parsed) {
          return res.status(400).json({ success: false, message: 'markedAt must be a valid date/time' });
        }
        setFields.markedAt = parsed;
      }
    }

    if (logoutAt !== undefined) {
      if (logoutAt === null || logoutAt === '') {
        setFields.logoutAt = null;
      } else {
        const parsed = parseDate(logoutAt);
        if (!parsed) {
          return res.status(400).json({ success: false, message: 'logoutAt must be a valid date/time' });
        }
        setFields.logoutAt = parsed;
      }
    }

    if (currentLocation !== undefined) {
      const parsedLocation = parseCurrentLocation(currentLocation);
      if (parsedLocation === undefined) {
        return res.status(400).json({
          success: false,
          message: 'currentLocation latitude, longitude, and accuracy must be numbers',
        });
      }
      setFields.currentLocation = parsedLocation;
    }

    if (logoutLocation !== undefined) {
      const parsedLocation = parseCurrentLocation(logoutLocation);
      if (parsedLocation === undefined) {
        return res.status(400).json({
          success: false,
          message: 'logoutLocation latitude, longitude, and accuracy must be numbers',
        });
      }
      setFields.logoutLocation = parsedLocation;
    }

    if (Object.keys(setFields).length === 0) {
      return res.status(400).json({ success: false, message: 'Nothing to update' });
    }

    const updated = await Attendance.findByIdAndUpdate(id, { $set: setFields }, { new: true, runValidators: true });
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Attendance record not found' });
    }

    return res.status(200).json({ success: true, message: 'Attendance updated', data: updated });
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({
        success: false,
        message: 'Attendance already exists for this user and date',
      });
    }
    next(error);
  }
};

/** DELETE /delete/:id */
export const deleteAttendance = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid attendance id' });
    }

    const deleted = await Attendance.findByIdAndDelete(id);
    if (!deleted) {
      return res.status(404).json({ success: false, message: 'Attendance record not found' });
    }

    return res.status(200).json({ success: true, message: 'Attendance deleted' });
  } catch (error) {
    next(error);
  }
};
