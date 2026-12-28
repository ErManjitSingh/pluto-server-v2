import Post from '../models/post.model.js';
import AppUser from '../models/appUser.model.js';
import { errorHandler } from '../utils/error.js';
import { readMediaPayload, authorPayload, deleteMediaFiles } from '../services/appMedia.service.js';
import { POST_REWARD_MONEY, changeAppUserReward, syncRewardMoneyToOpenLeads } from '../services/rewardMoney.service.js';
import { parseLimit, decodeCursor, olderThanCursor, pageResult, isValidObjectId } from '../utils/feedCursor.js';

function postPayload(post) {
  return {
    _id: post._id,
    mediaUrl: post.mediaUrl,
    thumbnailUrl: post.thumbnailUrl || '',
    mediaType: post.mediaType,
    caption: post.caption || '',
    location: post.location || '',
    createdAt: post.createdAt,
    author: authorPayload(post.authorId)
  };
}

async function listPosts(filter, query, fallbackLimit) {
  const limit = parseLimit(query.limit, fallbackLimit);
  const cursor = decodeCursor(query.cursor);
  const after = olderThanCursor('createdAt', cursor);
  const where = after ? { $and: [filter, after] } : filter;

  const rows = await Post.find(where)
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1)
    .populate('authorId', 'name profilePhotoUrl')
    .lean();

  const page = pageResult(rows, limit, 'createdAt');
  return {
    posts: page.items.map(postPayload),
    nextCursor: page.nextCursor,
    hasMore: page.hasMore
  };
}

// POST /api/posts
export const createPost = async (req, res, next) => {
  try {
    const payload = readMediaPayload(req.body, {
      folder: 'posts',
      appUserId: req.appUser._id,
      withLocation: true
    });
    const post = await Post.create({ ...payload, rewardMoney: POST_REWARD_MONEY });
    try {
      await changeAppUserReward(req.appUser._id, POST_REWARD_MONEY);
    } catch (error) {
      // Do not keep a post whose reward was never added.
      await Post.deleteOne({ _id: post._id });
      throw error;
    }
    await syncRewardMoneyToOpenLeads(req.appUser.mobile);
    res.status(201).json(postPayload({ ...post.toObject(), authorId: req.appUser }));
  } catch (error) {
    next(error);
  }
};

// GET /api/posts?limit=10&cursor=...
export const getPostsFeed = async (req, res, next) => {
  try {
    res.status(200).json(await listPosts({}, req.query, 10));
  } catch (error) {
    next(error);
  }
};

// GET /api/users/:id
export const getUserProfile = async (req, res, next) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return next(errorHandler(400, 'Invalid user id'));
    }
    const user = await AppUser.findById(req.params.id).select('name profilePhotoUrl bio').lean();
    if (!user) {
      return next(errorHandler(404, 'App user not found'));
    }
    const page = await listPosts({ authorId: user._id }, req.query, 12);
    res.status(200).json({
      _id: user._id,
      name: user.name || '',
      profilePhotoUrl: user.profilePhotoUrl || '',
      bio: user.bio || '',
      posts: page.posts,
      nextCursor: page.nextCursor,
      hasMore: page.hasMore
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/users/:id/posts?limit=12&cursor=...
export const getUserPosts = async (req, res, next) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return next(errorHandler(400, 'Invalid user id'));
    }
    const user = await AppUser.findById(req.params.id).select('_id').lean();
    if (!user) {
      return next(errorHandler(404, 'App user not found'));
    }
    res.status(200).json(await listPosts({ authorId: user._id }, req.query, 12));
  } catch (error) {
    next(error);
  }
};

// DELETE /api/posts/:id
export const deletePost = async (req, res, next) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return next(errorHandler(400, 'Invalid post id'));
    }
    const post = await Post.findById(req.params.id).select('authorId mediaUrl thumbnailUrl').lean();
    if (!post) {
      return next(errorHandler(404, 'Post not found'));
    }
    if (String(post.authorId) !== String(req.appUser._id)) {
      return next(errorHandler(403, 'You can only delete your own post'));
    }
    try {
      await deleteMediaFiles(post);
    } catch (error) {
      console.error('Post media delete failed', String(post._id), error?.message || error);
    }
    // Only the request that actually removes the post takes the reward back.
    const deleted = await Post.findOneAndDelete({ _id: post._id, authorId: req.appUser._id }).lean();
    if (deleted?.rewardMoney > 0) {
      await changeAppUserReward(req.appUser._id, -deleted.rewardMoney);
      await syncRewardMoneyToOpenLeads(req.appUser.mobile);
    }
    res.status(200).json({ message: 'Post deleted successfully' });
  } catch (error) {
    next(error);
  }
};
