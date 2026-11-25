import DemandRealEstate, { DemandRealEstateEnquiry } from '../models/demandRealEstate.model.js';

export const createProject = async (req, res) => {
  try {
    if (!req.body.name) {
      return res.status(400).json({ success: false, message: 'Name is required' });
    }

    const project = new DemandRealEstate(req.body);
    const saved = await project.save();

    return res.status(201).json({
      success: true,
      data: saved,
      message: 'Project created successfully',
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const getProjects = async (req, res) => {
  try {
    const projects = await DemandRealEstate.find().sort({ createdAt: -1 });
    return res.status(200).json({ success: true, data: projects });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const getProjectById = async (req, res) => {
  try {
    const project = await DemandRealEstate.findById(req.params.id);
    if (!project) {
      return res.status(404).json({ success: false, message: 'Project not found' });
    }
    return res.status(200).json({ success: true, data: project });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const updateProject = async (req, res) => {
  try {
    const updated = await DemandRealEstate.findByIdAndUpdate(req.params.id, req.body, {
      new: true,
      runValidators: true,
    });
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Project not found' });
    }
    return res.status(200).json({
      success: true,
      data: updated,
      message: 'Project updated successfully',
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const deleteProject = async (req, res) => {
  try {
    const deleted = await DemandRealEstate.findByIdAndDelete(req.params.id);
    if (!deleted) {
      return res.status(404).json({ success: false, message: 'Project not found' });
    }
    await DemandRealEstateEnquiry.deleteMany({ projectId: req.params.id });
    return res.status(200).json({
      success: true,
      message: 'Project deleted successfully',
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const createEnquiry = async (req, res) => {
  try {
    const { name, phone, projectId } = req.body;
    if (!name || !phone || !projectId) {
      return res.status(400).json({
        success: false,
        message: 'Name, phone and projectId are required',
      });
    }

    const project = await DemandRealEstate.findById(projectId);
    if (!project) {
      return res.status(404).json({ success: false, message: 'Project not found' });
    }

    const enquiry = new DemandRealEstateEnquiry(req.body);
    const saved = await enquiry.save();

    return res.status(201).json({
      success: true,
      data: saved,
      message: 'Enquiry created successfully',
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const getEnquiries = async (req, res) => {
  try {
    const filter = {};
    if (req.query.projectId) filter.projectId = req.query.projectId;

    const enquiries = await DemandRealEstateEnquiry.find(filter).sort({ createdAt: -1 });
    return res.status(200).json({ success: true, data: enquiries });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};
