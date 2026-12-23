import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getStorage } from 'firebase-admin/storage';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let firebaseApp = null;

const resolveServiceAccountPath = (inputPath) => {
  const candidates = [
    inputPath,
    inputPath ? path.resolve(process.cwd(), inputPath) : null,
    path.join(__dirname, 'firebase-service-account.json'),
    path.resolve(process.cwd(), 'api/config/firebase-service-account.json'),
  ].filter(Boolean);

  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
};

const normalizeServiceAccount = (serviceAccount = {}) => {
  const normalized = { ...serviceAccount };

  if (typeof normalized.private_key === 'string') {
    normalized.private_key = normalized.private_key.replace(/\\n/g, '\n');
  }

  return normalized;
};

const parseServiceAccountJson = (rawJson, sourceLabel) => {
  try {
    const parsed = normalizeServiceAccount(JSON.parse(rawJson));
    console.log(`Firebase service account parsed from: ${sourceLabel}`);
    return parsed;
  } catch (error) {
    console.error(`Failed to parse Firebase service account from ${sourceLabel}:`, error.message);
    throw error;
  }
};

const loadServiceAccount = () => {
  const filePath =
    resolveServiceAccountPath(process.env.FIREBASE_SERVICE_ACCOUNT_PATH) ||
    resolveServiceAccountPath(path.join(__dirname, 'firebase-service-account.json'));

  if (filePath) {
    return parseServiceAccountJson(fs.readFileSync(filePath, 'utf8'), filePath);
  }

  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (serviceAccountJson) {
    return parseServiceAccountJson(serviceAccountJson, 'FIREBASE_SERVICE_ACCOUNT_JSON');
  }

  return null;
};

const initFirebase = () => {
  if (firebaseApp) {
    return firebaseApp;
  }

  const existingApps = getApps();
  if (existingApps.length > 0) {
    firebaseApp = existingApps[0];
    return firebaseApp;
  }

  try {
    const serviceAccount = loadServiceAccount();
    if (!serviceAccount) {
      console.warn(
        'Firebase Admin not configured. Add api/config/firebase-service-account.json or set FIREBASE_SERVICE_ACCOUNT_JSON'
      );
      return null;
    }

    firebaseApp = initializeApp({
      credential: cert(serviceAccount),
      storageBucket: 'packagemaker-image.firebasestorage.app',
    });

    console.log(`Firebase Admin initialized for project: ${serviceAccount.project_id}`);
    return firebaseApp;
  } catch (error) {
    console.error('Firebase initialization failed:', error.message);
    console.error(error.stack);
    return null;
  }
};

export const verifyFirebaseIdToken = async (idToken) => {
  const app = initFirebase();
  if (!app) {
    const err = new Error('Firebase is not configured on the server');
    err.statusCode = 500;
    throw err;
  }

  return getAuth(app).verifyIdToken(idToken);
};

export const warmupFirebase = () => initFirebase();

const SIGNED_URL_MS = 7 * 24 * 60 * 60 * 1000;

const PACKAGEMAKER_STORAGE_BUCKET = 'packagemaker-image.firebasestorage.app';

function storageBucketNames() {
  const fromEnv = String(process.env.FIREBASE_STORAGE_BUCKET || '').trim();
  const names = [PACKAGEMAKER_STORAGE_BUCKET];
  if (fromEnv && !names.includes(fromEnv)) names.push(fromEnv);
  if (!names.includes('packagemaker-image.appspot.com')) names.push('packagemaker-image.appspot.com');
  return names;
}

/**
 * Upload a buffer to Firebase Storage. Admin SDK bypasses client security rules.
 * Returns the bucket that accepted the file.
 */
export async function uploadFirebaseObject({ objectPath, buffer, contentType, downloadToken }) {
  const app = initFirebase();
  if (!app) {
    const err = new Error('Firebase is not configured on the server');
    err.statusCode = 500;
    throw err;
  }

  const metadata = {
    contentType: contentType || 'application/octet-stream',
    cacheControl: 'private, max-age=3600',
  };
  if (downloadToken) {
    metadata.metadata = { firebaseStorageDownloadTokens: String(downloadToken) };
  }

  const names = storageBucketNames();
  let lastError = null;
  for (const name of names) {
    try {
      const file = getStorage(app).bucket(name).file(objectPath);
      await file.save(buffer, {
        resumable: false,
        metadata,
      });
      return { bucket: name, objectPath };
    } catch (error) {
      lastError = error;
      const message = String(error?.message || '');
      const missingBucket = error?.code === 404 || /bucket|does not exist|not found/i.test(message);
      if (!missingBucket || names.length === 1) break;
    }
  }
  throw lastError || new Error('Firebase Storage upload failed');
}

/** Delete a Firebase Storage object. A missing object is treated as already deleted. */
export async function deleteFirebaseObject(objectPath, bucketName) {
  const app = initFirebase();
  if (!app) {
    const err = new Error('Firebase is not configured on the server');
    err.statusCode = 500;
    throw err;
  }
  if (!objectPath) return false;

  const names = bucketName ? [bucketName] : storageBucketNames();
  let lastError = null;
  for (const name of names) {
    try {
      await getStorage(app).bucket(name).file(objectPath).delete({ ignoreNotFound: true });
      return true;
    } catch (error) {
      lastError = error;
      const message = String(error?.message || '');
      const missingBucket = error?.code === 404 || /bucket|does not exist|not found/i.test(message);
      if (!missingBucket || names.length === 1) break;
    }
  }
  throw lastError || new Error('Firebase Storage delete failed');
}

/** Fresh read link for a stored object. Valid for 7 days. */
export async function getFirebaseSignedUrl(objectPath, bucketName) {
  const app = initFirebase();
  if (!app || !objectPath) return null;
  const name = bucketName || storageBucketNames()[0];
  const [url] = await getStorage(app).bucket(name).file(objectPath).getSignedUrl({
    action: 'read',
    expires: Date.now() + SIGNED_URL_MS,
  });
  return url;
}
