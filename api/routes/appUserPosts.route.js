import express from 'express';
import { getUserPosts, getUserProfile } from '../controllers/post.controller.js';
import { verifyAppUser } from '../middleware/verifyAppUser.js';

const router = express.Router();

router.get('/:id', verifyAppUser, getUserProfile);
router.get('/:id/posts', verifyAppUser, getUserPosts);

export default router;
