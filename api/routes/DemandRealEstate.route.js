import express from 'express';
import {
  createProject,
  getProjects,
  getProjectById,
  updateProject,
  deleteProject,
  createEnquiry,
  getEnquiries,
} from '../controllers/demandRealEstate.controller.js';

const router = express.Router();

router.post('/create', createProject);
router.get('/all', getProjects);
router.get('/id/:id', getProjectById);
router.put('/update/:id', updateProject);
router.delete('/delete/:id', deleteProject);

router.post('/enquiry/create', createEnquiry);
router.get('/enquiry/all', getEnquiries);

export default router;
