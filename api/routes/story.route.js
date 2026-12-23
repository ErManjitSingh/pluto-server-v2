import express from 'express';
import { createStory, getStories, deleteStory, viewStory, getStoryViewers } from '../controllers/story.controller.js';
import { verifyAppUser } from '../middleware/verifyAppUser.js';

const router = express.Router();

router.use(verifyAppUser);

router.post('/', createStory);
router.get('/', getStories);
router.delete('/:id', deleteStory);
router.post('/:id/view', viewStory);
router.get('/:id/viewers', getStoryViewers);

export default router;
