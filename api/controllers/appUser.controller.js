import AppUser from '../models/appUser.model.js';
import { errorHandler } from '../utils/error.js';
import { signAppUserToken } from '../middleware/verifyAppUser.js';
import {
  normalizeAppMobile,
  hashAppPassword,
  compareAppPassword
} from '../services/appUser.service.js';

const PROFILE_FIELDS = ['name', 'bio', 'title', 'profilePhotoUrl'];
const MIN_PASSWORD_LENGTH = 6;

function profilePayload(appUser) {
  return {
    _id: appUser._id,
    mobile: appUser.mobile,
    name: appUser.name || '',
    bio: appUser.bio || '',
    title: appUser.title || '',
    profilePhotoUrl: appUser.profilePhotoUrl || '',
    rewardMoney: appUser.rewardMoney || 0
  };
}

async function passwordMatches(appUser, password) {
  if (password == null || password === '') return false;
  const entered = String(password);
  if (await compareAppPassword(entered, appUser.passwordHash)) return true;

  // The initial password is the 10-digit mobile, so accept the same mobile typed with +91 or spaces.
  const normalizedEntered = normalizeAppMobile(entered);
  if (normalizedEntered && normalizedEntered === appUser.mobile && normalizedEntered !== entered) {
    return compareAppPassword(normalizedEntered, appUser.passwordHash);
  }
  return false;
}

// POST /api/app-users/login
export const loginAppUser = async (req, res, next) => {
  try {
    const mobile = normalizeAppMobile(req.body?.mobile);
    const password = req.body?.password;

    if (!mobile || password == null || password === '') {
      return next(errorHandler(400, 'Mobile and password are required'));
    }

    const appUser = await AppUser.findOne({ mobile }).select('+passwordHash');
    if (!appUser || !(await passwordMatches(appUser, password))) {
      return next(errorHandler(401, 'Invalid mobile or password'));
    }

    const token = signAppUserToken(appUser);
    res.status(200).json({
      message: 'Login successful',
      token,
      user: profilePayload(appUser)
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/app-users/set-password
export const setAppUserPassword = async (req, res, next) => {
  try {
    const currentPassword = req.body?.currentPassword ?? req.body?.oldPassword;
    const newPassword = req.body?.newPassword;

    if (currentPassword == null || currentPassword === '') {
      return next(errorHandler(400, 'currentPassword is required'));
    }
    if (newPassword == null || typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH) {
      return next(errorHandler(400, `newPassword must be at least ${MIN_PASSWORD_LENGTH} characters`));
    }

    const appUser = await AppUser.findById(req.appUser._id).select('+passwordHash');
    if (!appUser) {
      return next(errorHandler(401, 'Unauthorized - App user not found'));
    }

    if (!(await passwordMatches(appUser, currentPassword))) {
      return next(errorHandler(400, 'Current password is incorrect'));
    }

    appUser.passwordHash = await hashAppPassword(newPassword);
    await appUser.save();

    res.status(200).json({ message: 'Password updated successfully' });
  } catch (error) {
    next(error);
  }
};

// GET /api/profile/me
export const getMyProfile = async (req, res, next) => {
  try {
    res.status(200).json(profilePayload(req.appUser));
  } catch (error) {
    next(error);
  }
};

// PATCH /api/profile/me
export const updateMyProfile = async (req, res, next) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const updates = {};

    for (const field of PROFILE_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
      const value = body[field];
      if (value == null) {
        updates[field] = '';
        continue;
      }
      if (typeof value !== 'string') {
        return next(errorHandler(400, `${field} must be a string`));
      }
      updates[field] = value.trim();
    }

    if (Object.prototype.hasOwnProperty.call(updates, 'name') && !updates.name) {
      return next(errorHandler(400, 'name cannot be empty'));
    }

    if (Object.prototype.hasOwnProperty.call(updates, 'profilePhotoUrl') && updates.profilePhotoUrl) {
      try {
        const url = new URL(updates.profilePhotoUrl);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
          return next(errorHandler(400, 'profilePhotoUrl must be a valid http or https URL'));
        }
      } catch {
        return next(errorHandler(400, 'profilePhotoUrl must be a valid http or https URL'));
      }
    }

    if (Object.keys(updates).length === 0) {
      return res.status(200).json(profilePayload(req.appUser));
    }

    const updated = await AppUser.findByIdAndUpdate(
      req.appUser._id,
      { $set: updates },
      { new: true, runValidators: true }
    );
    if (!updated) {
      return next(errorHandler(404, 'App user not found'));
    }

    res.status(200).json(profilePayload(updated));
  } catch (error) {
    next(error);
  }
};
