import Story, { STORY_LIFETIME_MS } from '../models/story.model.js';
import StoryView from '../models/storyView.model.js';
import { errorHandler } from '../utils/error.js';
import { readMediaPayload, authorPayload, deleteMediaFiles } from '../services/appMedia.service.js';
import { cleanupExpiredStories } from '../services/storyCleanup.service.js';
import { parseLimit, decodeCursor, olderThanCursor, pageResult, isValidObjectId } from '../utils/feedCursor.js';

function storyPayload(story, seen) {
  return {
    _id: story._id,
    mediaUrl: story.mediaUrl,
    thumbnailUrl: story.thumbnailUrl || '',
    mediaType: story.mediaType,
    caption: story.caption || '',
    createdAt: story.createdAt,
    expiresAt: story.expiresAt,
    author: authorPayload(story.authorId),
    seen: Boolean(seen)
  };
}

// POST /api/stories
export const createStory = async (req, res, next) => {
  try {
    const payload = readMediaPayload(req.body, {
      folder: 'stories',
      appUserId: req.appUser._id
    });
    const createdAt = new Date();
    const story = await Story.create({
      ...payload,
      createdAt,
      expiresAt: new Date(createdAt.getTime() + STORY_LIFETIME_MS)
    });
    res.status(201).json(storyPayload({ ...story.toObject(), authorId: req.appUser }, true));
  } catch (error) {
    next(error);
  }
};

// GET /api/stories?limit=20&cursor=...
export const getStories = async (req, res, next) => {
  try {
    const now = new Date();
    await cleanupExpiredStories(now);

    const limit = parseLimit(req.query.limit, 20);
    const cursor = decodeCursor(req.query.cursor);
    const after = olderThanCursor('createdAt', cursor);
    const active = { expiresAt: { $gt: now } };
    const where = after ? { $and: [active, after] } : active;

    const rows = await Story.find(where)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .populate('authorId', 'name profilePhotoUrl')
      .lean();

    const page = pageResult(rows, limit, 'createdAt');
    const viewerId = req.appUser._id;
    const storyIds = page.items.map((story) => story._id);
    const views = storyIds.length
      ? await StoryView.find({ viewerId, storyId: { $in: storyIds } }).select('storyId').lean()
      : [];
    const seenIds = new Set(views.map((view) => String(view.storyId)));

    res.status(200).json({
      stories: page.items.map((story) => {
        const isOwn = story.authorId && String(story.authorId._id) === String(viewerId);
        return storyPayload(story, isOwn || seenIds.has(String(story._id)));
      }),
      nextCursor: page.nextCursor,
      hasMore: page.hasMore
    });
  } catch (error) {
    next(error);
  }
};

// DELETE /api/stories/:id
export const deleteStory = async (req, res, next) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return next(errorHandler(400, 'Invalid story id'));
    }
    const story = await Story.findById(req.params.id).select('authorId mediaUrl thumbnailUrl').lean();
    if (!story) {
      return next(errorHandler(404, 'Story not found'));
    }
    if (String(story.authorId) !== String(req.appUser._id)) {
      return next(errorHandler(403, 'You can only delete your own story'));
    }
    try {
      await deleteMediaFiles(story);
    } catch (error) {
      console.error('Story media delete failed', String(story._id), error?.message || error);
    }
    await Story.deleteMany({ _id: story._id, authorId: req.appUser._id });
    await StoryView.deleteMany({ storyId: story._id });
    res.status(200).json({ message: 'Story deleted successfully' });
  } catch (error) {
    next(error);
  }
};

// POST /api/stories/:id/view
export const viewStory = async (req, res, next) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return next(errorHandler(400, 'Invalid story id'));
    }
    const now = new Date();
    const story = await Story.findOne({ _id: req.params.id, expiresAt: { $gt: now } })
      .select('_id expiresAt')
      .lean();
    if (!story) {
      return next(errorHandler(404, 'Story not found or expired'));
    }

    try {
      await StoryView.updateOne(
        { storyId: story._id, viewerId: req.appUser._id },
        {
          $setOnInsert: {
            storyId: story._id,
            viewerId: req.appUser._id,
            viewedAt: now
          }
        },
        { upsert: true }
      );
    } catch (error) {
      if (!error || error.code !== 11000) throw error;
    }

    res.status(200).json({ message: 'Story view saved', seen: true });
  } catch (error) {
    next(error);
  }
};

// GET /api/stories/:id/viewers?limit=20&cursor=...
export const getStoryViewers = async (req, res, next) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return next(errorHandler(400, 'Invalid story id'));
    }
    const story = await Story.findOne({ _id: req.params.id, expiresAt: { $gt: new Date() } })
      .select('authorId')
      .lean();
    if (!story) {
      return next(errorHandler(404, 'Story not found or expired'));
    }
    if (String(story.authorId) !== String(req.appUser._id)) {
      return next(errorHandler(403, 'Only the story owner can see viewers'));
    }

    const limit = parseLimit(req.query.limit, 20);
    const cursor = decodeCursor(req.query.cursor);
    const after = olderThanCursor('viewedAt', cursor);
    const filter = { storyId: story._id, viewerId: { $ne: story.authorId } };
    const where = after ? { $and: [filter, after] } : filter;

    const [rows, totalViews] = await Promise.all([
      StoryView.find(where)
        .sort({ viewedAt: -1, _id: -1 })
        .limit(limit + 1)
        .populate('viewerId', 'name profilePhotoUrl')
        .lean(),
      StoryView.countDocuments(filter)
    ]);

    const page = pageResult(rows, limit, 'viewedAt');
    res.status(200).json({
      totalViews,
      viewers: page.items.map((view) => ({
        _id: view.viewerId?._id || view.viewerId,
        name: view.viewerId?.name || '',
        profilePhotoUrl: view.viewerId?.profilePhotoUrl || '',
        viewedAt: view.viewedAt
      })),
      nextCursor: page.nextCursor,
      hasMore: page.hasMore
    });
  } catch (error) {
    next(error);
  }
};
