import express from 'express';
import * as websiteMarginController from '../controllers/websiteMargin.controller.js';

const router = express.Router();

router.post('/create', websiteMarginController.createMargin);

router.put('/update/:state', websiteMarginController.updateMargin);

router.get('/get-margin', websiteMarginController.getMargin);

router.get('/get-margin/:state', websiteMarginController.getMarginByState);

router.put('/update-global', websiteMarginController.updateGlobalMargin);

router.get('/get-global-toggle', websiteMarginController.getGlobalToggle);

router.put('/update-global-toggle', websiteMarginController.updateGlobalToggle);

export default router;
