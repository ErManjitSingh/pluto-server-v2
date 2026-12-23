import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import AppUser from '../models/appUser.model.js';
import { errorHandler } from '../utils/error.js';

const APP_USER_TOKEN_TYPE = 'appUser';
const APP_USER_TOKEN_EXPIRES_IN = '30d';

/** Separate from the CRM JWT secret so CRM tokens and app-user tokens cannot be swapped. */
function appUserJwtSecret() {
  if (process.env.APP_USER_JWT_SECRET) return process.env.APP_USER_JWT_SECRET;
  const base = process.env.JWT_SECRET || 'your-secret-key';
  return crypto.createHmac('sha256', base).update('pluto-app-user-jwt').digest('hex');
}

export function signAppUserToken(appUser) {
  return jwt.sign(
    {
      id: String(appUser._id),
      mobile: appUser.mobile,
      type: APP_USER_TOKEN_TYPE
    },
    appUserJwtSecret(),
    { expiresIn: APP_USER_TOKEN_EXPIRES_IN }
  );
}

function readBearerToken(req) {
  const header = req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  const [scheme, value] = header.split(' ');
  if (scheme && scheme.toLowerCase() === 'bearer' && value) return value.trim();
  return null;
}

export const verifyAppUser = async (req, res, next) => {
  try {
    const token = readBearerToken(req);
    if (!token) {
      return next(errorHandler(401, 'Unauthorized - Login token required'));
    }

    let decoded;
    try {
      decoded = jwt.verify(token, appUserJwtSecret());
    } catch {
      return next(errorHandler(401, 'Unauthorized - Invalid or expired login token'));
    }

    if (
      !decoded ||
      decoded.type !== APP_USER_TOKEN_TYPE ||
      !decoded.id ||
      !mongoose.Types.ObjectId.isValid(decoded.id)
    ) {
      return next(errorHandler(401, 'Unauthorized - Invalid or expired login token'));
    }

    const appUser = await AppUser.findById(decoded.id);
    if (!appUser) {
      return next(errorHandler(401, 'Unauthorized - App user not found'));
    }

    req.appUser = appUser;
    next();
  } catch (error) {
    next(error);
  }
};
