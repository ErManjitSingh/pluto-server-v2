import Story from '../models/story.model.js';
import StoryView from '../models/storyView.model.js';
import { deleteMediaFiles } from './appMedia.service.js';

const CLEANUP_INTERVAL_MS = 30 * 1000;
let cleanupRunning = false;
let cleanupTimer = null;

/** Remove expired stories, their Firebase files, and their storyViews. */
export async function cleanupExpiredStories(now = new Date()) {
  if (cleanupRunning) return { skipped: true };
  cleanupRunning = true;
  let removed = 0;
  try {
    const expired = await Story.find({ expiresAt: { $lte: now } })
      .select('_id mediaUrl thumbnailUrl')
      .lean();

    for (const story of expired) {
      try {
        try {
          await deleteMediaFiles(story);
        } catch (error) {
          console.error('Expired story media delete failed:', String(story._id), error?.message || error);
        }
        await StoryView.deleteMany({ storyId: story._id });
        await Story.deleteOne({ _id: story._id, expiresAt: { $lte: now } });
        removed += 1;
      } catch (error) {
        console.error('Expired story cleanup failed:', String(story._id), error?.message || error);
      }
    }

    // Views left behind if a story was already removed.
    const orphans = await StoryView.aggregate([
      { $lookup: { from: 'stories', localField: 'storyId', foreignField: '_id', as: 'story' } },
      { $match: { story: { $size: 0 } } },
      { $project: { _id: 1 } }
    ]);
    if (orphans.length) {
      await StoryView.deleteMany({ _id: { $in: orphans.map((view) => view._id) } });
    }

    return { removed };
  } catch (error) {
    console.error('Expired story cleanup failed:', error?.message || error);
    return { removed, error: error?.message || String(error) };
  } finally {
    cleanupRunning = false;
  }
}

async function dropTtlIndexes(model) {
  try {
    const indexes = await model.collection.indexes();
    for (const index of indexes) {
      if (index.expireAfterSeconds != null && index.key && index.key.expiresAt === 1 && Object.keys(index.key).length === 1) {
        await model.collection.dropIndex(index.name);
      }
    }
    await model.syncIndexes();
  } catch (error) {
    console.error(`Story TTL index cleanup failed on ${model.collection.name}:`, error?.message || error);
  }
}

export function startStoryCleanup() {
  if (cleanupTimer) return;
  dropTtlIndexes(Story).then(() => dropTtlIndexes(StoryView));
  cleanupExpiredStories();
  cleanupTimer = setInterval(() => {
    cleanupExpiredStories();
  }, CLEANUP_INTERVAL_MS);
  if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();
}
