import express from 'express';
import {
  createMaker,
  getMakers,
  getMakerById,
  updateMaker,
  deleteMaker,
  sendMakerLoginOtp,
  loginMakerWithOtp,
  getMakerSalary,
  setMakerSalary,
} from '../controllers/maker.controller.js';

const router = express.Router();

router.post('/post-maker', createMaker);
router.post('/send-otp', sendMakerLoginOtp);
router.post('/login-otp', loginMakerWithOtp);
router.get('/get-maker', getMakers);
/** Current salary — set once; update only on increment */
router.get('/:id/salary', getMakerSalary);
router.put('/:id/salary', setMakerSalary);
router.get('/:id', getMakerById);
router.put('/update-maker/:id', updateMaker);
router.delete('/delete-maker/:id', deleteMaker);

export default router;
