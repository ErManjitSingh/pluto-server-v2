import express from 'express';
import { loginAppUser, setAppUserPassword } from '../controllers/appUser.controller.js';
import { verifyAppUser } from '../middleware/verifyAppUser.js';

const router = express.Router();

router.post('/login', loginAppUser);
router.post('/set-password', verifyAppUser, setAppUserPassword);

export default router;
