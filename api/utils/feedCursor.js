import mongoose from 'mongoose';
import { errorHandler } from './error.js';

export function parseLimit(value, fallback, max = 50) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}

export function encodeCursor(date, id) {
  return Buffer.from(`${new Date(date).toISOString()}|${String(id)}`).toString('base64url');
}

export function decodeCursor(cursor) {
  if (cursor == null || cursor === '') return null;
  try {
    const decoded = Buffer.from(String(cursor), 'base64url').toString('utf8');
    const [iso, id] = decoded.split('|');
    const date = new Date(iso);
    if (!iso || Number.isNaN(date.getTime()) || !id || !mongoose.Types.ObjectId.isValid(id)) {
      throw new Error('bad cursor');
    }
    return { date, id: new mongoose.Types.ObjectId(id) };
  } catch {
    throw errorHandler(400, 'Invalid cursor');
  }
}

/** Descending keyset filter on (field, _id). */
export function olderThanCursor(field, cursor) {
  if (!cursor) return null;
  return {
    $or: [
      { [field]: { $lt: cursor.date } },
      { [field]: cursor.date, _id: { $lt: cursor.id } }
    ]
  };
}

export function pageResult(rows, limit, field) {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = items[items.length - 1];
  return {
    items,
    hasMore,
    nextCursor: hasMore && last ? encodeCursor(last[field], last._id) : null
  };
}

export function isValidObjectId(value) {
  return mongoose.Types.ObjectId.isValid(value) && String(new mongoose.Types.ObjectId(value)) === String(value);
}
