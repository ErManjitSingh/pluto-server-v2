import bcrypt from 'bcryptjs';
import AppUser from '../models/appUser.model.js';

/** Leads converted before 1 December 2026 (IST) do not get an app user. */
export const APP_USER_CONVERSION_CUTOFF = new Date('2026-12-01T00:00:00+05:30');

const BCRYPT_ROUNDS = 10;

let backfillStarted = false;

/**
 * Normalize a mobile number to exactly 10 digits.
 * Handles +91 98765 43210, 919876543210, 09876543210, 98765-43210, 98765 43210.
 * Returns null when fewer than 10 digits are present.
 */
export function normalizeAppMobile(mobile) {
  if (mobile == null) return null;
  const digits = String(mobile).replace(/\D/g, '');
  if (digits.length < 10) return null;
  const last10 = digits.slice(-10);
  return /^\d{10}$/.test(last10) ? last10 : null;
}

/** Current reward money of the app user with this mobile, or 0 when there is none. */
export async function getRewardMoneyForMobile(rawMobile) {
  const mobile = normalizeAppMobile(rawMobile);
  if (!mobile) return 0;
  const appUser = await AppUser.findOne({ mobile }).select('rewardMoney').lean();
  return appUser?.rewardMoney || 0;
}

export function isConvertedFlag(value) {
  return value === true || value === 'true';
}

export async function hashAppPassword(password) {
  return bcrypt.hash(String(password), BCRYPT_ROUNDS);
}

export async function compareAppPassword(password, passwordHash) {
  if (password == null || !passwordHash) return false;
  return bcrypt.compare(String(password), passwordHash);
}

/**
 * True when this converted lead is eligible for an app user.
 * convertedDate is the conversion time. When it is missing, updatedAt is used.
 */
export function isEligibleConvertedLead(lead, { newlyConverted = false } = {}) {
  if (!lead || !isConvertedFlag(lead.converted)) return false;

  if (lead.convertedDate) {
    const convertedAt = new Date(lead.convertedDate);
    if (!Number.isNaN(convertedAt.getTime())) {
      return convertedAt >= APP_USER_CONVERSION_CUTOFF;
    }
  }

  if (newlyConverted) {
    return new Date() >= APP_USER_CONVERSION_CUTOFF;
  }

  const fallback = lead.updatedAt ? new Date(lead.updatedAt) : null;
  return Boolean(fallback && !Number.isNaN(fallback.getTime()) && fallback >= APP_USER_CONVERSION_CUTOFF);
}

/**
 * Create the app user for a converted lead.
 * Never throws: a failure here must not fail lead conversion.
 * Existing app users are left unchanged.
 */
export async function ensureAppUserForLead(lead, { newlyConverted = false } = {}) {
  try {
    if (!isEligibleConvertedLead(lead, { newlyConverted })) {
      return { status: 'skipped', reason: 'not_eligible' };
    }

    const mobile = normalizeAppMobile(lead.mobile);
    if (!mobile) {
      return { status: 'skipped', reason: 'invalid_mobile' };
    }

    const existing = await AppUser.findOne({ mobile }).select('_id').lean();
    if (existing) {
      return { status: 'exists', appUserId: existing._id };
    }

    const passwordHash = await hashAppPassword(mobile);
    try {
      const appUser = await AppUser.create({
        mobile,
        passwordHash,
        name: lead.name != null ? String(lead.name).trim() : '',
        bio: '',
        title: '',
        profilePhotoUrl: ''
      });
      return { status: 'created', appUserId: appUser._id };
    } catch (error) {
      if (error && error.code === 11000) {
        return { status: 'exists' };
      }
      throw error;
    }
  } catch (error) {
    console.error('App user sync failed:', error?.message || error);
    return { status: 'error' };
  }
}

export function decemberConvertedLeadFilter() {
  return {
    converted: true,
    $or: [
      { convertedDate: { $gte: APP_USER_CONVERSION_CUTOFF } },
      {
        $and: [
          { $or: [{ convertedDate: null }, { convertedDate: { $exists: false } }] },
          { updatedAt: { $gte: APP_USER_CONVERSION_CUTOFF } }
        ]
      }
    ]
  };
}

/** Create app users for leads converted from December 2026 onward. Idempotent. */
export async function backfillAppUsersFromConvertedLeads() {
  const { default: Lead } = await import('../models/lead.model.js');
  const summary = { scanned: 0, created: 0, existing: 0, invalidMobile: 0, errors: 0 };

  await AppUser.init();

  const cursor = Lead.find(decemberConvertedLeadFilter())
    .select('mobile name converted convertedDate updatedAt')
    .sort({ convertedDate: 1, updatedAt: 1 })
    .lean()
    .cursor();

  for await (const lead of cursor) {
    summary.scanned += 1;
    const result = await ensureAppUserForLead(lead);
    if (result.status === 'created') summary.created += 1;
    else if (result.status === 'exists') summary.existing += 1;
    else if (result.reason === 'invalid_mobile') summary.invalidMobile += 1;
    else if (result.status === 'error') summary.errors += 1;
  }

  return summary;
}

export function startAppUserBackfill() {
  if (backfillStarted) return;
  backfillStarted = true;
  setImmediate(() => {
    backfillAppUsersFromConvertedLeads()
      .then((summary) => {
        console.log(
          `App users backfill (converted from Dec 2026): scanned ${summary.scanned}, created ${summary.created}, existing ${summary.existing}, invalid mobile ${summary.invalidMobile}, errors ${summary.errors}`
        );
      })
      .catch((error) => {
        console.error('App users backfill failed:', error?.message || error);
      });
  });
}
