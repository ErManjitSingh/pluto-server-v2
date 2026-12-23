import express from 'express';
import { getMyProfile, updateMyProfile } from '../controllers/appUser.controller.js';
import { verifyAppUser } from '../middleware/verifyAppUser.js';

const router = express.Router();

router.get('/me', verifyAppUser, getMyProfile);
router.patch('/me', verifyAppUser, updateMyProfile);

export default router;
