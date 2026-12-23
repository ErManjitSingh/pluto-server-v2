import express from 'express';
import { createPost, getPostsFeed, deletePost } from '../controllers/post.controller.js';
import { verifyAppUser } from '../middleware/verifyAppUser.js';

const router = express.Router();

router.use(verifyAppUser);

router.post('/', createPost);
router.get('/', getPostsFeed);
router.delete('/:id', deletePost);

export default router;
