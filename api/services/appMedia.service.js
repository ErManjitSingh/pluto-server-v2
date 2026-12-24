import { errorHandler } from '../utils/error.js';
import { deleteFirebaseObject } from '../config/firebase.js';

const FIREBASE_HOSTS = new Set([
  'firebasestorage.googleapis.com',
  'storage.googleapis.com',
  'storage.cloud.google.com'
]);

function firebaseObjectPath(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;

  const host = url.hostname.toLowerCase();
  const path = url.pathname;

  // https://firebasestorage.googleapis.com/v0/b/<bucket>/o/<encoded object path>
  if (host === 'firebasestorage.googleapis.com') {
    const match = path.match(/^\/v0\/b\/[^/]+\/o\/(.+)$/);
    if (!match) return null;
    try {
      return decodeURIComponent(match[1]);
    } catch {
      return null;
    }
  }

  // https://<bucket>.firebasestorage.app/<object path>
  if (host.endsWith('.firebasestorage.app')) {
    try {
      return decodeURIComponent(path.replace(/^\/+/, ''));
    } catch {
      return null;
    }
  }

  // https://storage.googleapis.com/<bucket>/<object path>
  if (FIREBASE_HOSTS.has(host)) {
    const parts = path.replace(/^\/+/, '').split('/');
    if (parts.length < 2) return null;
    try {
      return decodeURIComponent(parts.slice(1).join('/'));
    } catch {
      return null;
    }
  }

  return null;
}

function requireFirebaseUrl(value, folder, appUserId, field) {
  if (typeof value !== 'string' || !value.trim()) {
    throw errorHandler(400, `${field} is required`);
  }
  const objectPath = firebaseObjectPath(value);
  if (!objectPath) {
    throw errorHandler(400, `${field} must be a Firebase Storage download URL`);
  }
  const prefix = `${folder}/${String(appUserId)}/`;
  if (!objectPath.startsWith(prefix) || objectPath.length <= prefix.length) {
    throw errorHandler(400, `${field} must be stored under ${prefix}`);
  }
  return value.trim();
}

function optionalText(value, field) {
  if (value == null) return '';
  if (typeof value !== 'string') {
    throw errorHandler(400, `${field} must be a string`);
  }
  return value.trim();
}

/**
 * Validate media fields for a post or story.
 * The app uploads to Firebase Storage; the backend only stores the download URLs.
 */
export function readMediaPayload(body, { folder, appUserId, withLocation = false }) {
  const input = body && typeof body === 'object' ? body : {};
  const mediaType = typeof input.mediaType === 'string' ? input.mediaType.trim().toLowerCase() : '';
  if (mediaType !== 'photo' && mediaType !== 'video') {
    throw errorHandler(400, 'mediaType must be photo or video');
  }

  const mediaUrl = requireFirebaseUrl(input.mediaUrl, folder, appUserId, 'mediaUrl');
  let thumbnailUrl = '';
  if (input.thumbnailUrl != null && input.thumbnailUrl !== '') {
    thumbnailUrl = requireFirebaseUrl(input.thumbnailUrl, folder, appUserId, 'thumbnailUrl');
  } else if (mediaType === 'photo') {
    thumbnailUrl = mediaUrl;
  }

  const payload = {
    authorId: appUserId,
    mediaUrl,
    thumbnailUrl,
    mediaType,
    caption: optionalText(input.caption, 'caption')
  };
  if (withLocation) {
    payload.location = optionalText(input.location, 'location');
  }
  return payload;
}

/** Delete the Firebase Storage files referenced by a post or story. */
export async function deleteMediaFiles(record) {
  const paths = new Set();
  for (const value of [record?.mediaUrl, record?.thumbnailUrl]) {
    const objectPath = firebaseObjectPath(value);
    if (objectPath) paths.add(objectPath);
  }
  for (const objectPath of paths) {
    try {
      await deleteFirebaseObject(objectPath);
    } catch (error) {
      console.error('Could not delete media file', objectPath, error?.message || error);
    }
  }
}

export function authorPayload(author) {
  if (!author) return null;
  return {
    _id: author._id,
    name: author.name || '',
    profilePhotoUrl: author.profilePhotoUrl || ''
  };
}
