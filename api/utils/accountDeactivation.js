import Maker from '../models/maker.model.js';
import { markUserAbsentForDeactivation } from '../controllers/attendance.controller.js';

/** Office window is 10:00:00 through 18:00:00 Asia/Kolkata, both ends included. */
const OFFICE_START_SECONDS = 10 * 60 * 60;
const OFFICE_END_SECONDS = 18 * 60 * 60;
export const DEACTIVATION_ABSENT_AFTER_MS = 3 * 60 * 60 * 1000;

const OPEN_RULE_STATUSES = ['pending', 'marking'];

export function parseAccountDeactivation(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return undefined;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0') return false;
  }
  return undefined;
}

function secondsOfDayIst(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const read = (type) => {
    const part = parts.find((item) => item.type === type);
    return part ? Number(part.value) : NaN;
  };
  let hour = read('hour');
  const minute = read('minute');
  const second = read('second');
  if (hour === 24) hour = 0;
  if (![hour, minute, second].every((part) => Number.isInteger(part))) return null;
  return hour * 3600 + minute * 60 + second;
}

export function isWithinOfficeHours(value) {
  const seconds = secondsOfDayIst(value);
  if (seconds == null) return false;
  return seconds >= OFFICE_START_SECONDS && seconds <= OFFICE_END_SECONDS;
}

/** True only when deactivation was turned on during office hours and stayed on for more than 3 hours. */
export function shouldMarkAbsentForDeactivation(openedAt, closedAt) {
  const opened = new Date(openedAt);
  const closed = closedAt == null ? new Date() : new Date(closedAt);
  if (Number.isNaN(opened.getTime()) || Number.isNaN(closed.getTime())) return false;
  if (!isWithinOfficeHours(opened)) return false;
  return closed.getTime() - opened.getTime() > DEACTIVATION_ABSENT_AFTER_MS;
}

export function parseDeactivationNote(value) {
  if (value == null) return '';
  if (typeof value !== 'string') return undefined;
  return value.trim();
}

export function buildDeactivationEntry(value, changedAt = new Date(), note = null) {
  const at = new Date(changedAt);
  const countsTowardAbsence = value === true && isWithinOfficeHours(at);
  const text = typeof note === 'string' ? note.trim() : '';
  return {
    value: value === true,
    changedAt: at,
    absentMarkedAt: null,
    ruleStatus: countsTowardAbsence ? 'pending' : 'skipped',
    note: value === true && text ? text : null,
  };
}

/**
 * When deactivation is turned off, mark absent if the open true window already
 * passed 3 office-hours, and tell the caller how to close that history entry.
 */
export async function planDeactivationClose(makerId, previous, closedAt) {
  if (!previous || previous.value !== true || !previous._id) return null;
  if (previous.ruleStatus === 'marked' || previous.absentMarkedAt) return null;

  if (shouldMarkAbsentForDeactivation(previous.changedAt, closedAt)) {
    const result = await markUserAbsentForDeactivation(makerId, previous.changedAt, previous.note);
    if (!result?.marked) return null;
    return {
      entryId: previous._id,
      ruleStatus: 'marked',
      absentMarkedAt: new Date(),
    };
  }

  if (previous.ruleStatus === 'skipped') return null;
  return {
    entryId: previous._id,
    ruleStatus: 'skipped',
    absentMarkedAt: null,
  };
}

function settleHistoryEntry(makerId, entryId, ruleStatus, absentMarkedAt, allowedStatuses) {
  const $set = { 'accountdeactivationHistory.$[open].ruleStatus': ruleStatus };
  if (absentMarkedAt) {
    $set['accountdeactivationHistory.$[open].absentMarkedAt'] = absentMarkedAt;
  }
  return Maker.updateOne(
    { _id: makerId },
    { $set },
    {
      arrayFilters: [
        {
          'open._id': entryId,
          'open.value': true,
          'open.ruleStatus': { $in: allowedStatuses },
        },
      ],
    }
  );
}

async function claimOpenWindow(makerId, entryId, cutoff) {
  const claimed = await Maker.updateOne(
    { _id: makerId, accountdeactivation: true },
    { $set: { 'accountdeactivationHistory.$[open].ruleStatus': 'marking' } },
    {
      arrayFilters: [
        {
          'open._id': entryId,
          'open.value': true,
          'open.ruleStatus': 'pending',
          'open.changedAt': { $lt: cutoff },
        },
      ],
    }
  );
  if (claimed.modifiedCount === 1) return true;

  const existing = await Maker.exists({
    _id: makerId,
    accountdeactivation: true,
    accountdeactivationHistory: {
      $elemMatch: {
        _id: entryId,
        value: true,
        ruleStatus: 'marking',
        changedAt: { $lt: cutoff },
      },
    },
  });
  return Boolean(existing);
}

async function markOpenWindow(makerId, entry) {
  const result = await markUserAbsentForDeactivation(makerId, entry.changedAt, entry.note);
  if (!result?.marked) {
    await Maker.updateOne(
      { _id: makerId, accountdeactivation: true },
      { $set: { 'accountdeactivationHistory.$[open].ruleStatus': 'pending' } },
      {
        arrayFilters: [
          {
            'open._id': entry._id,
            'open.ruleStatus': 'marking',
            'open.absentMarkedAt': null,
          },
        ],
      }
    );
    return false;
  }

  await settleHistoryEntry(makerId, entry._id, 'marked', new Date(), OPEN_RULE_STATUSES);
  return result.created === true || result.updated === true;
}

/**
 * Every minute: if deactivation is still on more than 3 hours after an
 * in-office true, mark that date absent. Also finishes a window that was
 * closed while the server was down.
 */
export async function applyPendingDeactivationAbsences() {
  if (applyPendingDeactivationAbsences.running) return { skipped: true };
  applyPendingDeactivationAbsences.running = true;
  try {
    const cutoff = new Date(Date.now() - DEACTIVATION_ABSENT_AFTER_MS);
    const makers = await Maker.find({
      accountdeactivationHistory: {
        $elemMatch: { value: true, ruleStatus: { $in: OPEN_RULE_STATUSES } },
      },
    }).select('accountdeactivation accountdeactivationHistory');

    let marked = 0;

    for (const maker of makers) {
      const history = maker.accountdeactivationHistory || [];
      for (let index = 0; index < history.length; index += 1) {
        const entry = history[index];
        if (!entry || entry.value !== true) continue;
        if (entry.ruleStatus === 'marked' || entry.ruleStatus === 'skipped') continue;

        try {
          const next = history[index + 1] || null;
          if (!next) {
            if (maker.accountdeactivation !== true) {
              await settleHistoryEntry(maker._id, entry._id, 'skipped', null, OPEN_RULE_STATUSES);
              continue;
            }
            if (!isWithinOfficeHours(entry.changedAt)) {
              await settleHistoryEntry(maker._id, entry._id, 'skipped', null, OPEN_RULE_STATUSES);
              continue;
            }
            if (!(new Date(entry.changedAt) < cutoff)) continue;
            const claimed = await claimOpenWindow(maker._id, entry._id, cutoff);
            if (!claimed) continue;
            const didMark = await markOpenWindow(maker._id, entry);
            if (didMark) marked += 1;
            continue;
          }

          if (shouldMarkAbsentForDeactivation(entry.changedAt, next.changedAt)) {
            const result = await markUserAbsentForDeactivation(maker._id, entry.changedAt, entry.note);
            await settleHistoryEntry(maker._id, entry._id, 'marked', new Date(), OPEN_RULE_STATUSES);
            if (result?.created === true || result?.updated === true) marked += 1;
          } else {
            await settleHistoryEntry(maker._id, entry._id, 'skipped', null, OPEN_RULE_STATUSES);
          }
        } catch (error) {
          console.error(`❌ Account deactivation absence failed for maker ${maker._id}:`, error);
        }
      }
    }

    if (marked > 0) {
      console.log(`✅ Account deactivation: marked ${marked} attendance record(s) absent`);
    }
    return { marked };
  } finally {
    applyPendingDeactivationAbsences.running = false;
  }
}
