import Operation from '../models/finalcosting.model.js';
import Lead from '../models/lead.model.js';
import CabBooking from '../models/cabbookingdata.model.js';
import Property from '../models/packagemaker.model.js';
import nodemailer from 'nodemailer';
import mongoose from 'mongoose';
import { recalculateLeadRemainingAmount } from './banktransactions.controller.js';
import {
  ensurePdfReadyWithin,
  onFinalCostingSaved,
  pdfBrandFromCompanyName,
  PDF_DOWNLOAD_WAIT_MS,
} from '../utils/finalcostingPdfPersist.js';
import { deleteAllStoredPdfs } from '../utils/finalcostingPdfStore.js';

// Helper function to find lead by identifier (supports both ObjectId and leadId)
async function findLeadByIdentifier(leadIdentifier) {
  if (!leadIdentifier) return null;
  if (mongoose.Types.ObjectId.isValid(leadIdentifier)) {
    const byObjectId = await Lead.findById(leadIdentifier);
    if (byObjectId) return byObjectId;
  }
  return Lead.findOne({ leadId: String(leadIdentifier) });
}

// Helper function to update lead's totalAmount by summing all finalTotals from converted operations,
// set lead.converted = true, and sync margin/discount/cost from the operation(s)
async function updateLeadTotalAmountFromOperations(customerLeadId) {
  try {
    if (!customerLeadId) return null;

    // Find all converted operations for this customerLeadId (with fields needed for margin/discount/cost)
    const convertedOperations = await Operation.find({
      customerLeadId: customerLeadId,
      converted: true
    }).select({ finalTotal: 1, marginPercentage: 1, discountPercentage: 1, total: 1, 'editdetail.totalCost': 1 }).lean();

    // Sum all finalTotals (may be 0 if no converted operations left after un-convert)
    const totalAmount = convertedOperations.reduce((sum, op) => {
      return sum + (Number(op.finalTotal) || 0);
    }, 0);

    // Find and update the lead
    const lead = await findLeadByIdentifier(customerLeadId);
    if (!lead) return null;

    lead.totalAmount = totalAmount;
    // Mark lead as converted only when it has at least one converted operation
    const isConverted = convertedOperations.length > 0;
    lead.converted = isConverted;

    if (isConverted) {
      // Set convertedDate only on first convert; keep existing date on later syncs
      if (!lead.convertedDate) {
        lead.convertedDate = new Date();
      }
      // Sync margin/discount/cost from the first converted operation (so lead has marginAmount, marginPercentage, etc.)
      const firstOp = convertedOperations[0];
      const marginPct = Number(firstOp.marginPercentage) || 0;
      const discountPct = Number(firstOp.discountPercentage) || 0;
      const totalForCalc = Number(firstOp.total) != null && firstOp.total !== '' ? Number(firstOp.total) : totalAmount;
      const totalCost = firstOp.editdetail && firstOp.editdetail.totalCost != null
        ? Number(firstOp.editdetail.totalCost)
        : totalForCalc;

      lead.marginPercentage = marginPct;
      lead.discountPercentage = discountPct;
      lead.totalCost = totalCost;
      lead.marginAmount = (totalForCalc * marginPct) / 100;
      lead.discountAmount = (totalForCalc * discountPct) / 100;
    } else {
      // No converted operations left - clear margin/discount/cost + convertedDate on lead
      lead.convertedDate = null;
      lead.marginPercentage = 0;
      lead.discountPercentage = 0;
      lead.totalCost = undefined;
      lead.marginAmount = 0;
      lead.discountAmount = 0;
    }

    await lead.save();

    // Recalculate remainingAmount after updating totalAmount
    try {
      await recalculateLeadRemainingAmount(lead._id.toString());
    } catch (error) {
      console.error('Error recalculating remaining amount:', error);
    }

    return lead;
  } catch (error) {
    console.error('Error updating lead totalAmount from operations:', error);
    return null;
  }
}

function sanitizeItineraryDays(itineraryDays) {
  if (!Array.isArray(itineraryDays)) return itineraryDays;
  return itineraryDays.map((dayEntry) => {
    if (!dayEntry || typeof dayEntry !== 'object') return dayEntry;
    const { selectedHotel, ...rest } = dayEntry;
    return rest;
  });
}

function sanitizeOperationForOutput(operation) {
  if (!operation || typeof operation !== 'object') return operation;

  const sanitized = { ...operation };

  if (operation.package && typeof operation.package === 'object') {
    sanitized.package = {
      ...operation.package,
      itineraryDays: sanitizeItineraryDays(operation.package.itineraryDays),
    };
  }

  if (operation.transfer && typeof operation.transfer === 'object') {
    sanitized.transfer = {
      ...operation.transfer,
      itineraryDays: sanitizeItineraryDays(operation.transfer.itineraryDays),
    };
  }

  return sanitized;
}

// Helper function to normalize property name for matching (case-insensitive, trimmed)
function normalizePropertyName(name) {
  if (!name || typeof name !== 'string') return '';
  return name.trim().toLowerCase();
}

function buildFlexibleNameRegex(name) {
  if (!name || typeof name !== 'string') return null;
  const normalized = name.trim().replace(/\s+/g, ' ');
  if (!normalized) return null;
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const flexiblePattern = escaped.replace(/\s+/g, '\\s+');
  return new RegExp(flexiblePattern, 'i');
}

// Helper function to update numberOfNightsBooked in packagemaker from converted operations
async function updatePropertyNightsBooked() {
  try {
    // Find all converted operations
    const convertedOperations = await Operation.find({
      converted: true
    }).select({ hotels: 1 }).lean();

    // Count nights booked per property (normalized names)
    const propertyCounts = {}; // key: normalized name, value: count
    const propertyNameMap = {}; // key: normalized name, value: original name (for reference)
    
    // Iterate through all converted operations
    convertedOperations.forEach(operation => {
      if (operation.hotels && Array.isArray(operation.hotels)) {
        // Count each hotel occurrence (each hotel in the array = 1 night)
        operation.hotels.forEach(hotel => {
          if (hotel && hotel.propertyName) {
            const originalName = hotel.propertyName.trim();
            const normalizedName = normalizePropertyName(originalName);
            
            if (normalizedName) {
              // Store original name for reference
              if (!propertyNameMap[normalizedName]) {
                propertyNameMap[normalizedName] = originalName;
              }
              // Increment count for this property
              propertyCounts[normalizedName] = (propertyCounts[normalizedName] || 0) + 1;
            }
          }
        });
      }
    });

    // Get all properties from packagemaker
    const allProperties = await Property.find({}).select({ 
      'basicInfo.propertyName': 1, 
      numberOfNightsBooked: 1 
    }).lean();

    // Create a map of normalized property names to Property documents
    const propertyMap = {};
    allProperties.forEach(prop => {
      if (prop.basicInfo && prop.basicInfo.propertyName) {
        const normalizedName = normalizePropertyName(prop.basicInfo.propertyName);
        if (normalizedName) {
          if (!propertyMap[normalizedName]) {
            propertyMap[normalizedName] = [];
          }
          propertyMap[normalizedName].push(prop);
        }
      }
    });

    // Update each property in packagemaker with its count
    const updatePromises = Object.keys(propertyCounts).map(async (normalizedName) => {
      try {
        const properties = propertyMap[normalizedName];
        const count = propertyCounts[normalizedName];
        const originalName = propertyNameMap[normalizedName];

        if (properties && properties.length > 0) {
          // Update all matching properties (in case of duplicates)
          const updateResults = await Promise.all(properties.map(async (property) => {
            try {
              const propDoc = await Property.findById(property._id);
              if (propDoc) {
                propDoc.numberOfNightsBooked = count;
                await propDoc.save();
                return { _id: property._id.toString(), updated: true };
              }
              return { _id: property._id.toString(), updated: false };
            } catch (error) {
              console.error(`Error updating property ${property._id}:`, error);
              return { _id: property._id.toString(), updated: false, error: error.message };
            }
          }));

          return { 
            propertyName: originalName, 
            normalizedName: normalizedName,
            count: count, 
            updated: true,
            updatedProperties: updateResults
          };
        } else {
          console.warn(`Property not found: ${originalName || normalizedName}`);
          return { 
            propertyName: originalName || normalizedName, 
            normalizedName: normalizedName,
            count: count, 
            updated: false 
          };
        }
      } catch (error) {
        console.error(`Error updating property ${normalizedName}:`, error);
        return { 
          propertyName: propertyNameMap[normalizedName] || normalizedName, 
          normalizedName: normalizedName,
          count: propertyCounts[normalizedName], 
          updated: false, 
          error: error.message 
        };
      }
    });

    const results = await Promise.all(updatePromises);
    
    // Reset count to 0 for properties not found in any converted operations
    const propertiesWithBookings = new Set(Object.keys(propertyCounts));
    
    const resetPromises = allProperties
      .filter(prop => prop.basicInfo && prop.basicInfo.propertyName)
      .filter(prop => {
        const normalizedName = normalizePropertyName(prop.basicInfo.propertyName);
        return normalizedName && !propertiesWithBookings.has(normalizedName);
      })
      .map(async (property) => {
        try {
          const propDoc = await Property.findById(property._id);
          if (propDoc && propDoc.numberOfNightsBooked !== 0) {
            propDoc.numberOfNightsBooked = 0;
            await propDoc.save();
            return { 
              propertyName: property.basicInfo.propertyName, 
              reset: true 
            };
          }
          return { 
            propertyName: property.basicInfo.propertyName, 
            reset: false 
          };
        } catch (error) {
          console.error(`Error resetting property ${property.basicInfo.propertyName}:`, error);
          return { 
            propertyName: property.basicInfo.propertyName, 
            reset: false, 
            error: error.message 
          };
        }
      });

    const resetResults = await Promise.all(resetPromises);

    return {
      updated: results.filter(r => r.updated).length,
      reset: resetResults.filter(r => r.reset).length,
      totalPropertiesWithBookings: Object.keys(propertyCounts).length,
      totalNightsBooked: Object.values(propertyCounts).reduce((sum, count) => sum + count, 0),
      results: results,
      resetResults: resetResults
    };
  } catch (error) {
    console.error('Error updating property nights booked:', error);
    throw error;
  }
}

export const createOperation = async (req, res, next) => {
  try {
    const operation = await Operation.create(req.body);
    // Background: build the PDF that matches this quotation's companyName
    onFinalCostingSaved(operation._id).catch(() => {});
    res.status(201).json(operation);
  } catch (error) {
    next(error);
  }
};

export const getOperations = async (req, res, next) => {
  try {
    // Get page and limit from query parameters, set defaults if not provided
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 100;
    const skip = (page - 1) * limit;

    // Get total count of documents
    const total = await Operation.countDocuments();

    // Get paginated operations
    const operations = await Operation.find()
      .skip(skip)
      .limit(limit);

    res.status(200).json({
      operations,
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(total / limit),
        totalItems: total,
        itemsPerPage: limit
      }
    });
  } catch (error) {
    next(error);
  }
};

export const getOperationById = async (req, res, next) => {
  try {
    const { id, userId, customerLeadId } = req.params;
    // Use lean() for faster queries (returns plain JS objects instead of Mongoose documents)
    // Use findOne if only one result is expected, or find with lean for multiple
    const operations = await Operation.find({ id, userId, customerLeadId })
      .lean() // Faster - returns plain objects
      .maxTimeMS(70000); // Set timeout to prevent hanging queries
    
    if (!operations || operations.length === 0) {
      return res.status(404).json({ message: 'Operation not found' });
    }
    
    const sanitizedOperations = operations.map(sanitizeOperationForOutput);
    res.status(200).json(sanitizedOperations);
  } catch (error) {
    next(error);
  }
};
export const getOperationByIdLessData = async (req, res, next) => {
  try {
    const { id, userId, customerLeadId } = req.params;
    // Use lean() for faster queries (returns plain JS objects instead of Mongoose documents)
    // Use findOne if only one result is expected, or find with lean for multiple
    const operations = await Operation.find({ id, userId, customerLeadId })
      .lean() // Faster - returns plain objects
      .maxTimeMS(70000); // Set timeout to prevent hanging queries
    
    if (!operations || operations.length === 0) {
      return res.status(404).json({ message: 'Operation not found' });
    }
    
    const sanitizedOperations = operations.map(sanitizeOperationForOutput);
    res.status(200).json(sanitizedOperations);
  } catch (error) {
    next(error);
  }
};
async function sendOperationPdf(req, res, next, brand = 'ptw') {
  // Prefer disk-ready PDF. If still generating after save, join briefly then ask client to retry.
  // Never wait ~55s here — Cloudflare returns 502 without CORS and the browser shows a fake CORS error.
  const httpBudgetMs = PDF_DOWNLOAD_WAIT_MS + 8000;
  req.setTimeout(httpBudgetMs);
  res.setTimeout(httpBudgetMs);
  req.headers['x-no-compression'] = '1';
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Disposition, Content-Length, Content-Type, X-PDF-Cache, X-PDF-Time, Retry-After'
  );

  try {
    const t0 = Date.now();
    const { id, userId, customerLeadId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid operation ID format' });
    }

    const exists = await Operation.findOne({ _id: id, userId, customerLeadId })
      .select('_id id package.packageName companyName')
      .lean()
      .maxTimeMS(8000);

    if (!exists) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    const companyBrand = pdfBrandFromCompanyName(exists.companyName);
    if (!companyBrand) {
      return res.status(400).json({
        success: false,
        message: 'companyName must be PTW or Demand Setu',
      });
    }
    if (companyBrand !== brand) {
      return res.status(400).json({
        success: false,
        message: `This quotation is ${exists.companyName}. Download that company PDF only.`,
      });
    }

    const ready = await ensurePdfReadyWithin(id, companyBrand, PDF_DOWNLOAD_WAIT_MS);
    if (ready?.pending) {
      res.setHeader('Retry-After', '5');
      console.log(
        `[pdf] ${brand} GENERATING id=${id} waited=${Date.now() - t0}ms (ask retry)`
      );
      return res.status(503).json({
        success: false,
        status: 'generating',
        message: 'PDF is being prepared. Please try again in a few seconds.',
        retryAfterMs: 5000,
      });
    }

    const { buffer: pdfBuffer, cacheHit, source, timings } = ready;

    const brandTag = brand === 'demandsetu' ? 'DemandSetu' : 'PTW';
    const rawName = exists.package?.packageName || exists.id || 'quotation';
    const safeName = `${brandTag}-${String(rawName).replace(/[^\w\-]+/g, '-').slice(0, 70)}`;

    const cacheLabel =
      source === 'disk' ? 'DISK' : cacheHit ? 'HIT' : source === 'generated' ? 'GEN' : 'MISS';

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Length', pdfBuffer.length);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('X-PDF-Cache', cacheLabel);
    if (timings?.totalMs != null) {
      res.setHeader('X-PDF-Time', String(timings.totalMs));
    }
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${safeName}.pdf"`
    );
    console.log(
      `[pdf] ${brand} ${cacheLabel} total=${Date.now() - t0}ms bytes=${pdfBuffer.length} source=${source}`
    );
    res.end(pdfBuffer);
  } catch (error) {
    console.error('Final costing PDF error:', error);
    if (res.headersSent) return;
    res.setHeader('Access-Control-Allow-Origin', '*');
    const msg = error?.message || '';
    if (msg.includes('Could not find Chrome')) {
      return res.status(503).json({
        success: false,
        message:
          'Chrome for PDF is not installed. Run: npm run install-chrome — or install Google Chrome on this PC.',
      });
    }
    if (
      msg.includes('timeout') ||
      msg.includes('Timeout') ||
      msg.includes('aborted') ||
      msg.includes('PDF generation timeout') ||
      msg.includes('PDF queue job timeout')
    ) {
      return res.status(504).json({
        success: false,
        message: 'PDF took too long. Please try again in a few seconds.',
      });
    }
    if (
      msg.includes('Target closed') ||
      msg.includes('Session closed') ||
      msg.includes('Protocol error') ||
      msg.includes('browser has disconnected')
    ) {
      return res.status(503).json({
        success: false,
        message: 'PDF engine restarted. Please try again.',
      });
    }
    return res.status(500).json({
      success: false,
      message: msg || 'PDF generation failed',
    });
  }
}

/** PTW Holidays PDF (navy/blue theme) */
export const downloadOperationPdf = async (req, res, next) => {
  return sendOperationPdf(req, res, next, 'ptw');
};

/** Demand Setu Tours PDF (orange theme, different layout) */
export const downloadOperationPdfDemandSetu = async (req, res, next) => {
  return sendOperationPdf(req, res, next, 'demandsetu');
};

export const deleteOperation = async (req, res, next) => {
  try {
    // Use findByIdAndDelete with lean option for faster deletion
    const deletedOperation = await Operation.findByIdAndDelete(req.params.id, {
      maxTimeMS: 70000 // Set timeout
    });
    
    if (!deletedOperation) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    deleteAllStoredPdfs(req.params.id).catch(() => {});
    
    res.status(200).json('Operation has been deleted!');
  } catch (error) {
    next(error);
  }
};

export const updateOperation = async (req, res, next) => {
  try {
      const { hotelDay, updatedHotel } = req.body;
      
      // Find the operation first
      const operation = await Operation.findById(req.params.id);
      if (!operation) {
          return res.status(404).json({ message: 'Operation not found' });
      }

      // Find the index of the hotel to update
      const hotelIndex = operation.hotels.findIndex(h => h.day === hotelDay);

      if (hotelIndex === -1) {
          // If hotel with this day doesn't exist, add it
          operation.hotels.push(updatedHotel);
      } else {
          // Update existing hotel while preserving fields not included in the update
          operation.hotels[hotelIndex] = {
              ...operation.hotels[hotelIndex],
              ...updatedHotel
          };
      }

      // Save the updated operation
      const updatedOperation = await operation.save();

      res.status(200).json(updatedOperation);
      onFinalCostingSaved(updatedOperation._id).catch(() => {});
  } catch (error) {
      next(error);
  }
};

export const updateTransfer = async (req, res, next) => {
  try {
    const operationId = req.params.id;
    const transferUpdates = req.body;

    // Create update object with dot notation for nested fields
    const updateObject = {};
    Object.keys(transferUpdates).forEach(key => {
      updateObject[`transfer.${key}`] = transferUpdates[key];
    });

    const updatedOperation = await Operation.findByIdAndUpdate(
      operationId,
      { $set: updateObject },
      { new: true }
    );
    
    if (!updatedOperation) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    res.status(200).json(updatedOperation);
    onFinalCostingSaved(updatedOperation._id).catch(() => {});
  } catch (error) {
    next(error);
  }
};

export const updateTransferDetailAtIndex = async (req, res, next) => {
  try {
    const operationId = req.params.id;
    const { index, detailData } = req.body;

    if (typeof index !== 'number' || index < 0) {
      return res.status(400).json({ message: 'Invalid index. Must be a non-negative number.' });
    }

    // First, get the current operation to check if it exists and get current details
    const currentOperation = await Operation.findById(operationId);
    if (!currentOperation) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    // Check if transfer.details exists and has the specified index
    if (!currentOperation.transfer || !currentOperation.transfer.details || !Array.isArray(currentOperation.transfer.details)) {
      return res.status(400).json({ message: 'Transfer details not found or not an array' });
    }

    if (index >= currentOperation.transfer.details.length) {
      return res.status(400).json({ message: `Index ${index} is out of bounds. Array has ${currentOperation.transfer.details.length} elements.` });
    }

    // Merge existing data with new data to preserve fields
    const mergedDetail = {
      ...currentOperation.transfer.details[index], // Keep existing fields
      ...detailData // Override with new data
    };

    // Use findByIdAndUpdate with $set to update only the specific transfer detail
    // This avoids triggering validation for the entire document
    const updateQuery = {
      [`transfer.details.${index}`]: mergedDetail
    };

    const updatedOperation = await Operation.findByIdAndUpdate(
      operationId,
      { $set: updateQuery },
      { 
        new: true,
        runValidators: false // Disable validation to avoid acceptanceData issues
      }
    );

    res.status(200).json(updatedOperation);
    if (updatedOperation?._id) {
      onFinalCostingSaved(updatedOperation._id).catch(() => {});
    }
  } catch (error) {
    next(error);
  }
};

export const updateHotelAtIndex = async (req, res, next) => {
  try {
    const operationId = req.params.id;
    const { index, day, hotelData } = req.body;

    // Validate input - either index or day must be provided
    if (typeof index !== 'number' && typeof day !== 'number') {
      return res.status(400).json({ message: 'Either index or day must be provided as a number.' });
    }

    // First, get the current operation to check if it exists and get current hotels
    const currentOperation = await Operation.findById(operationId);
    if (!currentOperation) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    // Check if hotels array exists
    if (!currentOperation.hotels || !Array.isArray(currentOperation.hotels)) {
      return res.status(400).json({ message: 'Hotels array not found' });
    }

    let targetIndex = -1;

    if (typeof index === 'number') {
      // Update by index
      if (index < 0 || index >= currentOperation.hotels.length) {
        return res.status(400).json({ message: `Index ${index} is out of bounds. Array has ${currentOperation.hotels.length} elements.` });
      }
      targetIndex = index;
    } else {
      // Update by day
      targetIndex = currentOperation.hotels.findIndex(hotel => hotel.day === day);
      if (targetIndex === -1) {
        return res.status(404).json({ message: `Hotel with day ${day} not found.` });
      }
    }

    // Merge existing hotel data with new data to preserve fields
    const mergedHotel = {
      ...currentOperation.hotels[targetIndex], // Keep existing fields
      ...hotelData // Override with new data
    };

    // Use findByIdAndUpdate with $set to update only the specific hotel
    // This avoids triggering validation for the entire document
    const updateQuery = {
      [`hotels.${targetIndex}`]: mergedHotel
    };

    const updatedOperation = await Operation.findByIdAndUpdate(
      operationId,
      { $set: updateQuery },
      { 
        new: true,
        runValidators: false // Disable validation to avoid acceptanceData issues
      }
    );

    res.status(200).json(updatedOperation);
    if (updatedOperation?._id) {
      onFinalCostingSaved(updatedOperation._id).catch(() => {});
    }
  } catch (error) {
    next(error);
  }
};

export const updateLeadData = async (req, res, next) => {
  try {
    const operationId = req.params.id;
    const { leadVerification } = req.body;

    // Validate input
    if (!leadVerification || typeof leadVerification !== 'object') {
      return res.status(400).json({ message: 'leadVerification is required and must be an object.' });
    }

    // First, get the current operation to check if it exists
    const currentOperation = await Operation.findById(operationId);
    if (!currentOperation) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    // Merge existing leadVerification with new data to preserve other fields
    const mergedVerification = {
      ...(currentOperation.leadVerification || {}), // Keep existing verification status
      ...leadVerification // Override with new verification data
    };

    // Use findByIdAndUpdate with $set to update only the leadVerification
    const updatedOperation = await Operation.findByIdAndUpdate(
      operationId,
      { $set: { leadVerification: mergedVerification } },
      { 
        new: true,
        runValidators: false // Disable validation to avoid acceptanceData issues
      }
    );
    
    res.status(200).json(updatedOperation);
  } catch (error) {
    next(error);
  }
};

export const updateEntireOperation = async (req, res, next) => {
  try {
    // Get the operation before update to check if finalTotal or converted changed
    const oldOperation = await Operation.findById(req.params.id);
    
    // Disable validation and use $set for atomic updates - much faster
    const updatedOperation = await Operation.findByIdAndUpdate(
      req.params.id,
      { $set: req.body }, // Use $set for atomic update
      { 
        new: true,
        runValidators: false, // Disable validation for faster updates
        lean: false, // Keep as Mongoose document for response
        maxTimeMS: 70000 // Set timeout
      }
    );
    
    if (!updatedOperation) {
      return res.status(404).json({ message: 'Operation not found' });
    }
    
    // If finalTotal or converted status changed, and operation is now converted, update lead's totalAmount
    const finalTotalChanged = oldOperation && (req.body.finalTotal !== undefined && req.body.finalTotal !== oldOperation.finalTotal);
    const convertedChanged = oldOperation && (req.body.converted !== undefined && req.body.converted !== oldOperation.converted);
    const isNowConverted = updatedOperation.converted === true;
    
    if ((finalTotalChanged || convertedChanged) && isNowConverted && updatedOperation.customerLeadId) {
      try {
        await updateLeadTotalAmountFromOperations(updatedOperation.customerLeadId);
      } catch (error) {
        console.error('Error updating lead totalAmount:', error);
        // Continue even if lead update fails
      }
    }
    
    // Update property nights booked when operation is converted
    if (convertedChanged && isNowConverted) {
      try {
        await updatePropertyNightsBooked();
      } catch (error) {
        console.error('Error updating property nights booked:', error);
        // Continue even if property update fails
      }
    }
    
    res.status(200).json(updatedOperation);

    // Rebuild this quotation's company PDF in background
    onFinalCostingSaved(updatedOperation._id).catch(() => {});
  } catch (error) {
    next(error);
  }
};

export const sendOperationEmail = async (req, res, next) => {
  try {
    const { email, operationId, hotelData } = req.body;
    
    // Find the operation
    const operation = await Operation.findById(operationId);
    if (!operation) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    // Find the specific hotel in the operation
    const hotelIndex = operation.hotels.findIndex(h => 
      h.propertyName === hotelData.propertyName && 
      h.cityName === hotelData.cityName && 
      h.day === hotelData.day
    );

    if (hotelIndex === -1) {
      return res.status(404).json({ message: 'Hotel not found in operation' });
    }

    // Create email transporter
    const transporter = nodemailer.createTransport({
      host: 'smtp.hostinger.com',
   port: 465,
  secure: true,
      auth: {
        user: process.env.EMAIL_USER,     // Reservation@ptwholidays.com
        pass: process.env.EMAIL_PASSWORD, // your email password
      }
    });

    // Format dates for display - show check-in and check-out dates
    const datesArray = hotelData.finalBookingData.daysWithDates;
    let checkInDate = '';
    let checkOutDate = '';
    
    if (datesArray && datesArray.length > 0) {
      // First date is check-in
      checkInDate = new Date(datesArray[0].date).toLocaleDateString();
      
      // Last date + 1 day is check-out
      if (datesArray.length > 0) {
        const lastDate = new Date(datesArray[datesArray.length - 1].date);
        lastDate.setDate(lastDate.getDate() + 1);
        checkOutDate = lastDate.toLocaleDateString();
      }
    }

    const datesHtml = `
      <div style="background-color: #f8f9fa; padding: 15px; margin: 5px; border-radius: 5px;">
        <p style="margin: 0;"><strong>Check-in:</strong> ${checkInDate}</p>
        <p style="margin: 0;"><strong>Check-out:</strong> ${checkOutDate}</p>
      </div>
    `;

    // Format hotels data
    const hotelsHtml = hotelData.finalBookingData.hotels
      .map(hotel => `
        <div style="background-color: #f8f9fa; padding: 20px; margin: 10px 0; border-radius: 10px; box-shadow: 0 2px 4px rgba(0,0,0,0.05);">
          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 15px;">
            <div>
              <p><strong>Day:</strong> ${hotel.day}</p>
              <p><strong>Property Name:</strong> ${hotel.propertyName}</p>
              <p><strong>City:</strong> ${hotel.cityName}</p>
              <p><strong>Room Type:</strong> ${hotel.roomName}</p>
              <p><strong>Meal Plan:</strong> ${hotel.mealPlan}</p>
            </div>
            <div>
              <p><strong>Cost:</strong> ₹${hotel.cost}</p>
              <p><strong>Extra Adult Rate:</strong> ₹${hotel.extraAdultRate}</p>
            </div>
          </div>
        </div>
      `).join('');

    // Send initial email to get messageId
    const initialMailOptions = {
      from: process.env.EMAIL_USER,
      to: email,
      subject: `Hotel Booking Request - ${hotelData.propertyName}`,
      text: 'Preparing your hotel booking request...'
    };

    const info = await transporter.sendMail(initialMailOptions);
    const messageId = info.messageId;

    // Create final HTML content with the correct messageId
    const htmlContent = `
      <div style="font-family: Arial, sans-serif; max-width: 800px; margin: 0 auto; padding: 20px; color: #333;">
        <div style="background-color: #003366; color: white; padding: 20px; border-radius: 10px; margin-bottom: 30px;">
          <h1 style="margin: 0;">Hotel Booking Request</h1>
          <p style="margin: 10px 0 0;">Property: ${hotelData.propertyName}</p>
          <p style="margin: 5px 0 0;">City: ${hotelData.cityName}</p>
        </div>

        <div style="background-color: #ffffff; padding: 25px; border-radius: 10px; box-shadow: 0 0 15px rgba(0,0,0,0.1); margin-bottom: 20px;">
          <h2 style="color: #003366; border-bottom: 2px solid #003366; padding-bottom: 10px;">Hotels Information</h2>
          ${hotelsHtml}
        </div>

        <div style="background-color: #ffffff; padding: 25px; border-radius: 10px; box-shadow: 0 0 15px rgba(0,0,0,0.1); margin-bottom: 20px;">
          <h2 style="color: #003366; border-bottom: 2px solid #003366; padding-bottom: 10px;">Stay Details</h2>
          <div style="margin-bottom: 20px;">
            <h3>Selected Dates</h3>
            <div style="display: flex; flex-wrap: wrap;">
              ${datesHtml}
            </div>
          </div>
          
          <div style="margin-bottom: 20px;">
            <h3>Total Amount</h3>
            <p><strong>Total Amount:</strong> ₹${hotelData.finalBookingData.totalAmount}</p>
          </div>
        </div>

        <div style="text-align: center; margin-top: 30px; padding: 20px; background-color: #f8f9fa; border-radius: 10px;">
          <p style="font-size: 18px; margin-bottom: 20px;">Please confirm your response to this booking request:</p>
          <a href="https://operation.plutotours.com/api/finalcosting/email-response/${operationId}/accept/${messageId}" 
              style="display: inline-block; background-color: #28a745; color: white; padding: 12px 30px; text-decoration: none; margin: 0 10px; border-radius: 5px; font-weight: bold;">
             Accept Booking
          </a>
          <a href="https://operation.plutotours.com/api/finalcosting/email-response/${operationId}/reject/${messageId}"
             style="display: inline-block; background-color: #dc3545; color: white; padding: 12px 30px; text-decoration: none; margin: 0 10px; border-radius: 5px; font-weight: bold;">
             Reject Booking
          </a>
        </div>
      </div>
    `;

    // Update the email with the complete content
    const finalMailOptions = {
      ...initialMailOptions,
      html: htmlContent,
      text: undefined // Remove the text content
    };

    await transporter.sendMail(finalMailOptions);

    // Update the email status for the specific hotel
    const updateQuery = {};
    updateQuery[`hotels.${hotelIndex}.emailStatus`] = {
      messageId: messageId,
      status: 'sent',
      sentAt: new Date()
    };

    await Operation.findByIdAndUpdate(operationId, {
      $set: updateQuery
    });
    
    res.status(200).json({ message: 'Email sent successfully', messageId: messageId });
  } catch (error) {
    console.error('Email sending error:', error);
    next(error);
  }
};

// New function to send email for multiple hotels in a group
export const sendGroupHotelEmail = async (req, res, next) => {
  try {
    const { email, operationId, hotelGroupData } = req.body;
    
    // Find the operation
    const operation = await Operation.findById(operationId);
    if (!operation) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    // Find all hotels in the group
    const hotelIndices = [];
    for (const hotel of hotelGroupData.hotels) {
      const hotelIndex = operation.hotels.findIndex(h => 
        h.propertyName === hotel.propertyName && 
        h.cityName === hotel.cityName && 
        h.day === hotel.day
      );
      if (hotelIndex !== -1) {
        hotelIndices.push(hotelIndex);
      }
    }

    if (hotelIndices.length === 0) {
      return res.status(404).json({ message: 'No hotels found in operation' });
    }

    // Create email transporter
        const transporter = nodemailer.createTransport({
        host: 'smtp.hostinger.com',
   port: 465,
  secure: true,
      auth: {
        user: process.env.EMAIL_USER,     // Reservation@ptwholidays.com
        pass: process.env.EMAIL_PASSWORD, // your email password
      }
    });

    // Format dates for display - show check-in and check-out dates
    const datesArray = hotelGroupData.daysWithDates;
    let checkInDate = '';
    let checkOutDate = '';
    
    if (datesArray && datesArray.length > 0) {
      // First date is check-in
      checkInDate = new Date(datesArray[0].date).toLocaleDateString();
      
      // Last date + 1 day is check-out
      if (datesArray.length > 0) {
        const lastDate = new Date(datesArray[datesArray.length - 1].date);
        lastDate.setDate(lastDate.getDate() + 1);
        checkOutDate = lastDate.toLocaleDateString();
      }
    }

    const datesHtml = `
      <div style="background-color: #f8f9fa; padding: 15px; margin: 5px; border-radius: 5px;">
        <p style="margin: 0;"><strong>Check-in:</strong> ${checkInDate}</p>
        <p style="margin: 0;"><strong>Check-out:</strong> ${checkOutDate}</p>
      </div>
    `;

    // Format hotels data
    const hotelsHtml = hotelGroupData.hotels
      .map(hotel => `
        <div style="background-color: #f8f9fa; padding: 20px; margin: 10px 0; border-radius: 10px; box-shadow: 0 2px 4px rgba(0,0,0,0.05);">
          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 15px;">
            <div>
              <p><strong>Day:</strong> ${hotel.day}</p>
              <p><strong>Property Name:</strong> ${hotel.propertyName}</p>
              <p><strong>City:</strong> ${hotel.cityName}</p>
              <p><strong>Room Type:</strong> ${hotel.roomName}</p>
              <p><strong>Meal Plan:</strong> ${hotel.mealPlan}</p>
            </div>
            <div>
              <p><strong>Cost:</strong> ₹${hotel.cost}</p>
              <p><strong>Extra Adult Rate:</strong> ₹${hotel.extraAdultRate}</p>
              <p><strong>Star Rating:</strong> ${hotel.basicInfo?.hotelStarRating || 'N/A'}</p>
            </div>
          </div>
          
        </div>
      `).join('');

    // Add inclusions if available
    const inclusionsHtml = hotelGroupData.inclusions && hotelGroupData.inclusions.length > 0 
      ? `
        <div style="background-color: #ffffff; padding: 25px; border-radius: 10px; box-shadow: 0 0 15px rgba(0,0,0,0.1); margin-bottom: 20px;">
          <h2 style="color: #003366; border-bottom: 2px solid #003366; padding-bottom: 10px;">Inclusions</h2>
          <ul style="list-style-type: disc; padding-left: 20px;">
            ${hotelGroupData.inclusions.map(inclusion => `<li style="margin: 8px 0;">${inclusion}</li>`).join('')}
          </ul>
        </div>
      ` : '';

    // Send initial email to get messageId
    const initialMailOptions = {
      from: process.env.EMAIL_USER,
      to: email,
      subject: `Hotel Booking Request - ${hotelGroupData.propertyName} (${hotelGroupData.hotels.length} nights)`,
      text: 'Preparing your hotel booking request...'
    };

    const info = await transporter.sendMail(initialMailOptions);
    const messageId = info.messageId;

    // Create final HTML content with the correct messageId
    const htmlContent = `
      <div style="font-family: Arial, sans-serif; max-width: 800px; margin: 0 auto; padding: 20px; color: #333;">
        <div style="background-color: #003366; color: white; padding: 20px; border-radius: 10px; margin-bottom: 30px;">
          <h1 style="margin: 0;">Hotel Booking Request</h1>
          <p style="margin: 10px 0 0;">Booking ID: ${hotelGroupData.bookingId}</p>
          <p style="margin: 5px 0 0;">Property: ${hotelGroupData.propertyName}</p>
          <p style="margin: 5px 0 0;">City: ${hotelGroupData.cityName}</p>
        </div>

        <div style="background-color: #ffffff; padding: 25px; border-radius: 10px; box-shadow: 0 0 15px rgba(0,0,0,0.1); margin-bottom: 20px;">
          <h2 style="color: #003366; border-bottom: 2px solid #003366; padding-bottom: 10px;">Hotels Information</h2>
          ${hotelsHtml}
        </div>

        ${inclusionsHtml}

        <div style="background-color: #ffffff; padding: 25px; border-radius: 10px; box-shadow: 0 0 15px rgba(0,0,0,0.1); margin-bottom: 20px;">
          <h2 style="color: #003366; border-bottom: 2px solid #003366; padding-bottom: 10px;">Stay Details</h2>
          <div style="margin-bottom: 20px;">
            <h3>Selected Dates</h3>
            <div style="display: flex; flex-wrap: wrap;">
              ${datesHtml}
            </div>
          </div>
          
          <div style="margin-bottom: 20px;">
            <h3>Guest Information</h3>
            <div style="background-color: #f8f9fa; padding: 15px; border-radius: 5px;">
              <p><strong>Guest Name:</strong> ${hotelGroupData.contactInfo.name}</p>
              <p><strong>Adults:</strong> ${hotelGroupData.numberOfGuests.adults}</p>
              <p><strong>Children:</strong> ${hotelGroupData.numberOfGuests.kids}</p>
              <p><strong>Extra Beds:</strong> ${hotelGroupData.numberOfGuests.extraBeds}</p>
              <p><strong>Number of Rooms:</strong> ${hotelGroupData.numberOfRooms}</p>
            </div>
          </div>
          
          <div style="margin-bottom: 20px;">
            <h3>Total Amount</h3>
            <p style="font-size: 24px; font-weight: bold; color: #28a745;"><strong>Total Amount:</strong> ₹${hotelGroupData.totalAmount}</p>
          </div>
        </div>

        <div style="text-align: center; margin-top: 30px; padding: 20px; background-color: #f8f9fa; border-radius: 10px;">
          <p style="font-size: 18px; margin-bottom: 20px;">Please confirm your response to this booking request:</p>
          <a href="https://operation.plutotours.com/api/finalcosting/group-email-response/${operationId}/accept/${messageId}" 
              style="display: inline-block; background-color: #28a745; color: white; padding: 12px 30px; text-decoration: none; margin: 0 10px; border-radius: 5px; font-weight: bold;">
             Accept Booking
          </a>
          <a href="https://operation.plutotours.com/api/finalcosting/group-email-response/${operationId}/reject/${messageId}"
             style="display: inline-block; background-color: #dc3545; color: white; padding: 12px 30px; text-decoration: none; margin: 0 10px; border-radius: 5px; font-weight: bold;">
             Reject Booking
          </a>
        </div>
      </div>
    `;

    // Update the email with the complete content
    const finalMailOptions = {
      ...initialMailOptions,
      html: htmlContent,
      text: undefined // Remove the text content
    };

    await transporter.sendMail(finalMailOptions);

    // Update the email status for all hotels in the group with the same messageId
    const updateQueries = hotelIndices.map(hotelIndex => ({
      [`hotels.${hotelIndex}.emailStatus`]: {
        messageId: messageId,
        status: 'sent',
        sentAt: new Date(),
        groupEmail: true, // Flag to indicate this is part of a group email
        groupProperty: hotelGroupData.propertyName,
        groupCity: hotelGroupData.cityName
      }
    }));

    // Apply all updates in a single operation
    const combinedUpdate = updateQueries.reduce((acc, query) => ({ ...acc, ...query }), {});
    
    await Operation.findByIdAndUpdate(operationId, {
      $set: combinedUpdate
    });
    
    res.status(200).json({ 
      message: 'Group email sent successfully', 
      messageId: messageId,
      hotelsUpdated: hotelIndices.length
    });
  } catch (error) {
    console.error('Group email sending error:', error);
    next(error);
  }
};

// New function to handle group email responses
export const handleGroupEmailResponse = async (req, res, next) => {
  try {
    const { operationId, response } = req.params;
    let { messageId, reason } = req.params;
    
    // Add angle brackets and @gmail.com if they're not present
    if (!messageId.includes('@')) {
      messageId = `${messageId}@gmail.com`;
    }
    if (!messageId.startsWith('<')) {
      messageId = `<${messageId}`;
    }
    if (!messageId.endsWith('>')) {
      messageId = `${messageId}>`;
    }

    if (!['accept', 'reject'].includes(response)) {
      return res.status(400).json({ message: 'Invalid response type' });
    }

    const operation = await Operation.findById(operationId);
    if (!operation) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    // Find all hotels with the matching messageId (group email)
    const hotelIndices = [];
    operation.hotels.forEach((hotel, index) => {
      if (hotel.emailStatus && hotel.emailStatus.messageId === messageId) {
        hotelIndices.push(index);
      }
    });

    if (hotelIndices.length === 0) {
      return res.status(404).json({ message: 'No hotels found for this email' });
    }

    // Update email status for all hotels in the group
    const updateQueries = hotelIndices.reduce((acc, hotelIndex) => {
      acc[`hotels.${hotelIndex}.emailStatus.recipientResponse`] = response;
      acc[`hotels.${hotelIndex}.emailStatus.respondedAt`] = new Date();
      
      // Add rejection reason if provided and response is reject
      if (response === 'reject' && reason) {
        acc[`hotels.${hotelIndex}.emailStatus.rejectionReason`] = decodeURIComponent(reason);
      }
      
      return acc;
    }, {});

    await Operation.findByIdAndUpdate(operationId, {
      $set: updateQueries
    });

    // Get property name for response display
    const firstHotel = operation.hotels[hotelIndices[0]];
    const propertyName = firstHotel.propertyName;
    const hotelCount = hotelIndices.length;

    // Send a thank you page or redirect
    res.send(`
      <html>
        <head>
          <title>Booking Response Confirmed</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; text-align: center; }
            .header { background-color: #003366; color: white; padding: 20px; border-radius: 10px; margin-bottom: 30px; }
            .content { background-color: #f8f9fa; padding: 20px; border-radius: 10px; }
            .success { color: #28a745; font-size: 24px; font-weight: bold; }
            .details { margin: 20px 0; padding: 15px; background-color: white; border-radius: 5px; }
          </style>
        </head>
        <body>
          <div class="header">
            <h1>Thank you for your response!</h1>
          </div>
          <div class="content">
            <p class="success">✓ Response Recorded Successfully</p>
            <div class="details">
              <p><strong>You have ${response}ed the hotel booking request for:</strong></p>
              <p><strong>Property:</strong> ${propertyName}</p>
              <p><strong>Total nights:</strong> ${hotelCount}</p>
              <p><strong>Booking Status:</strong> ${response.charAt(0).toUpperCase() + response.slice(1)}ed</p>
              ${response === 'reject' && reason ? `<p><strong>Reason:</strong> ${decodeURIComponent(reason)}</p>` : ''}
            </div>
            <p>We will process your response and contact you shortly with further details.</p>
          </div>
        </body>
      </html>
    `);
  } catch (error) {
    next(error);
  }
};
export const getConvertedOperationsWithoutTransfer = async (req, res, next) => {
  try {
    // Get page and limit from query parameters, set defaults if not provided
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 30;
    const skip = (page - 1) * limit;

    const query = { converted: true };

    const [operations, total] = await Promise.all([
      Operation.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .select({
          transfer: 0,
          hotelsbycategory: 0,
          openedData: 0,
          pdfArtifacts: 0,
          package: 0,
        })
        .lean(),
      Operation.countDocuments(query)
    ]);

    operations.forEach((operation) => {
      if (!Array.isArray(operation.hotels)) return;
      operation.hotels = operation.hotels.map((hotel) => {
        if (!hotel || typeof hotel !== 'object' || String(hotel.day) === '1') return hotel;
        const hotelWithoutLead = { ...hotel };
        delete hotelWithoutLead.selectedLead;
        return hotelWithoutLead;
      });
    });

    res.status(200).json({
      operations,
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(total / limit),
        totalItems: total,
        itemsPerPage: limit
      }
    });
  } catch (error) {
    next(error);
  }
};

export const getConvertedOperationsWithoutHotels = async (req, res, next) => {
  try {
    // Get page and limit from query parameters, set defaults if not provided
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 50;
    const skip = (page - 1) * limit;

    const query = { converted: true };
    const projection = {
      hotels: 0,
      'transfer.itineraryDays.selectedHotel': 0
    };

    const [operations, total] = await Promise.all([
      Operation.find(query, projection)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean({ getters: true }),
      Operation.countDocuments(query)
    ]);

    res.status(200).json({
      operations,
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(total / limit),
        totalItems: total,
        itemsPerPage: limit
      }
    });
  } catch (error) {
    next(error);
  }
};

export const getConvertedOperationsWithoutTransferByLead = async (req, res, next) => {
  try {
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 30;
    const skip = (page - 1) * limit;

    const { name, travelDate } = req.query;
    const query = { converted: true };

    const nameRegex = buildFlexibleNameRegex(name);
    if (nameRegex) {
      query['transfer.selectedLead.name'] = nameRegex;
    }

    if (travelDate) {
      const start = new Date(travelDate);
      if (!Number.isNaN(start.getTime())) {
        const end = new Date(start);
        end.setDate(end.getDate() + 1);
        query['transfer.selectedLead.travelDate'] = { $gte: start, $lt: end };
      }
    }

    const [operations, total] = await Promise.all([
      Operation.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .select({ transfer: 0 })
        .lean(),
      Operation.countDocuments(query)
    ]);

    res.status(200).json({
      operations,
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(total / limit),
        totalItems: total,
        itemsPerPage: limit
      }
    });
  } catch (error) {
    next(error);
  }
};

export const getConvertedOperationsWithoutHotelsByLead = async (req, res, next) => {
  try {
    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 50;
    const skip = (page - 1) * limit;

    const { name, travelDate } = req.query;
    const query = { converted: true };

    const nameRegex = buildFlexibleNameRegex(name);
    if (nameRegex) {
      query['transfer.selectedLead.name'] = nameRegex;
    }

    if (travelDate) {
      const start = new Date(travelDate);
      if (!Number.isNaN(start.getTime())) {
        const end = new Date(start);
        end.setDate(end.getDate() + 1);
        query['transfer.selectedLead.travelDate'] = { $gte: start, $lt: end };
      }
    }

    const projection = {
      hotels: 0,
      'transfer.itineraryDays.selectedHotel': 0
    };

    const [operations, total] = await Promise.all([
      Operation.find(query, projection)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean({ getters: true }),
      Operation.countDocuments(query)
    ]);

    res.status(200).json({
      operations,
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(total / limit),
        totalItems: total,
        itemsPerPage: limit
      }
    });
  } catch (error) {
    next(error);
  }
};
export const handleEmailResponse = async (req, res, next) => {
  try {
    const { operationId, response } = req.params;
    let { messageId, reason } = req.params;
    
    // Add angle brackets and @gmail.com if they're not present
    if (!messageId.includes('@')) {
      messageId = `${messageId}@gmail.com`;
    }
    if (!messageId.startsWith('<')) {
      messageId = `<${messageId}`;
    }
    if (!messageId.endsWith('>')) {
      messageId = `${messageId}>`;
    }

    if (!['accept', 'reject'].includes(response)) {
      return res.status(400).json({ message: 'Invalid response type' });
    }

    const operation = await Operation.findById(operationId);
    if (!operation) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    // Find the hotel with the matching messageId
    const hotelIndex = operation.hotels.findIndex(h => 
      h.emailStatus && h.emailStatus.messageId === messageId
    );

    if (hotelIndex === -1) {
      return res.status(404).json({ message: 'Hotel not found' });
    }

    // Update email status for the specific hotel
    const updateQuery = {};
    updateQuery[`hotels.${hotelIndex}.emailStatus.recipientResponse`] = response;
    updateQuery[`hotels.${hotelIndex}.emailStatus.respondedAt`] = new Date();
    
    // Add rejection reason if provided and response is reject
    if (response === 'reject' && reason) {
      updateQuery[`hotels.${hotelIndex}.emailStatus.rejectionReason`] = decodeURIComponent(reason);
    }

    await Operation.findByIdAndUpdate(operationId, {
      $set: updateQuery
    });

    // Send a thank you page or redirect
    res.send(`
      <html>
        <body>
          <h1>Thank you for your response</h1>
          <p>You have ${response}ed the hotel booking request.</p>
          ${response === 'reject' && reason ? `<p><strong>Reason:</strong> ${decodeURIComponent(reason)}</p>` : ''}
        </body>
      </html>
    `);
  } catch (error) {
    next(error);
  }
};
export const getConvertedOperations = async (req, res, next) => {
  try {
    // Get page and limit from query parameters, set defaults if not provided
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 100;
    const skip = (page - 1) * limit;

    // Get total count of converted documents
    const total = await Operation.countDocuments({ converted: true });

    // Try aggregation with allowDiskUse, fallback to find if it fails
    let operations;
    try {
      const cursor = Operation.collection.aggregate([
        { $match: { converted: true } },
        { $sort: { createdAt: -1 } },
        { $skip: skip },
        { $limit: limit }
      ], { allowDiskUse: true });
      
      operations = await cursor.toArray();
    } catch (error) {
      // Fallback to find without sorting if aggregation fails
      console.warn('Aggregation failed, falling back to find without sorting:', error.message);
      operations = await Operation.find({ converted: true })
        .skip(skip)
        .limit(limit)
        .lean(); // Use lean() for better performance
    }

    // Transform operations to exclude selectedHotel from itineraryDays
    const transformedOperations = operations.map(operation => {
      if (operation.transfer && Array.isArray(operation.transfer.itineraryDays)) {
        operation.transfer.itineraryDays = operation.transfer.itineraryDays.map(day => {
          const { selectedHotel, ...dayWithoutHotel } = day;
          return dayWithoutHotel;
        });
      }
      return operation;
    });

    res.status(200).json({
      operations: transformedOperations,
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(total / limit),
        totalItems: total,
        itemsPerPage: limit
      }
    });
  } catch (error) {
    next(error);
  }
};

export const getOperationByMongoId = async (req, res, next) => {
  try {
    const { id } = req.params;
    
    // Validate MongoDB ObjectId format
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid operation ID format' });
    }
    
    // Find operation by MongoDB _id
    const operation = await Operation.findById(id)
      .lean() // Faster - returns plain objects
      .maxTimeMS(70000); // Set timeout to prevent hanging queries
    
    if (!operation) {
      return res.status(404).json({ message: 'Operation not found' });
    }
    
    res.status(200).json(operation);
  } catch (error) {
    next(error);
  }
};
export const getOperationByMongoIdBase64 = async (req, res, next) => {
  try {
    const { encodedId } = req.params;
    
    if (!encodedId) {
      return res.status(400).json({ message: 'Encoded ID is required' });
    }
    
    let id;
    try {
      id = Buffer.from(encodedId, 'base64').toString('utf8');
    } catch (decodeError) {
      return res.status(400).json({ message: 'Invalid base64 encoded ID' });
    }
    
    // Validate MongoDB ObjectId format
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid operation ID format' });
    }
    
    // Find operation by MongoDB _id
    const operation = await Operation.findById(id)
      .lean() // Faster - returns plain objects
      .maxTimeMS(70000); // Set timeout to prevent hanging queries
    
    if (!operation) {
      return res.status(404).json({ message: 'Operation not found' });
    }
    
    // Return operation data as base64-encoded JSON
    const jsonString = JSON.stringify(operation);
    const dataBase64 = Buffer.from(jsonString, 'utf8').toString('base64');
    res.status(200).json({ data: dataBase64 });
  } catch (error) {
    next(error);
  }
};
export const getConvertedOperationById = async (req, res, next) => {
  try {
    const { id } = req.params;

    // Find the specific converted operation by ID
    const operation = await Operation.findOne({ _id: id, converted: true })
      .select({
        id: 1,
        customerLeadId: 1,
        userId: 1,
        converted: 1,
        convertedDate: 1,
        conversionType: 1,
        hotels: 1,
        'transfer.details': 1,
        'transfer.selectedLead._id': 1,
         editdetail: 1,
        activities: 1,
        createdAt: 1,
        updatedAt: 1
      });

    if (!operation) {
      return res.status(404).json({ message: 'Converted operation not found' });
    }

    // Transform the data to include only required fields and fetch lead data
    const transformedOperation = operation.toObject();
    
    // Transform hotels to include only day, cityName, propertyName, verified, and remark
    if (transformedOperation.hotels && Array.isArray(transformedOperation.hotels)) {
      transformedOperation.hotels = transformedOperation.hotels.map(hotel => ({
        day: hotel.day,
        cityName: hotel.cityName,
        propertyName: hotel.propertyName,
        verified: hotel?.verified,
        remark: hotel?.remark || null
      }));
    }

    // Transform transfer.details to include only cabName, cabType, day, verified, and remark
    if (transformedOperation.transfer && transformedOperation.transfer.details && Array.isArray(transformedOperation.transfer.details)) {
      transformedOperation.transfer.details = transformedOperation.transfer.details.map(detail => ({
        cabName: detail.cabName,
        cabType: detail.cabType,
        day: detail.day,
        id: detail._id,
        verified: detail?.verified,
        remark: detail?.remark || null
      }));
    }

    // Fetch lead data if transfer.selectedLead exists
    if (transformedOperation.transfer && transformedOperation.transfer.selectedLead && transformedOperation.transfer.selectedLead._id) {
      try {
        const leadData = await Lead.findById(transformedOperation.transfer.selectedLead._id);
        transformedOperation.leadata = leadData;
      } catch (error) {
        console.error('Error fetching lead data:', error);
        transformedOperation.leadata = null;
      }
    } else {
      transformedOperation.leadata = null;
    }

    res.status(200).json({
      operation: transformedOperation
    });
  } catch (error) {
    next(error);
  }
};

export const getConvertedOperationsWithDetails = async (req, res, next) => {
  try {
    // Get page and limit from query parameters, set defaults if not provided
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 100;
    const skip = (page - 1) * limit;

    // Get total count of converted documents
    const total = await Operation.countDocuments({ converted: true });

    // Try aggregation with allowDiskUse, fallback to find if it fails
    let operations;
    try {
      const cursor = Operation.collection.aggregate([
        { $match: { converted: true } },
        { $sort: { createdAt: -1 } },
        { $skip: skip },
        { $limit: limit },
        { $project: {
          id: 1,
          operationAssignReportId: 1,
          customerLeadId: 1,
          userId: 1,
          converted: 1,
          convertedDate: 1,
          conversionType: 1,
          hotels: 1,
          totals: 1,
          finalTotal: 1,
          marginPercentage: 1,
          hotelByOperation: 1,
          cabByOperation: 1,
          priceByHotelOperation: 1,
          priceByCabOperation: 1,
          grandTotalByOperation: 1,
          discountPercentage: 1,
          'transfer.details': 1,
          'transfer.selectedLead._id': 1,
          editdetail: 1,
          activities: 1,
          createdAt: 1,
          updatedAt: 1
        }}
      ], { allowDiskUse: true });
      
      operations = await cursor.toArray();
    } catch (error) {
      // Fallback to find without sorting if aggregation fails
      console.warn('Aggregation failed, falling back to find without sorting:', error.message);
      operations = await Operation.find({ converted: true })
        .select({
          id: 1,
          customerLeadId: 1,
          userId: 1,
          converted: 1,
          convertedDate: 1,
          conversionType: 1,
          hotels: 1,
          totals: 1,
          finalTotal: 1,
          marginPercentage: 1,
          hotelByOperation: 1,
          cabByOperation: 1,
          priceByHotelOperation: 1,
          priceByCabOperation: 1,
          grandTotalByOperation: 1,
          discountPercentage: 1,
          'transfer.details': 1,
          'transfer.selectedLead._id': 1,
          editdetail: 1,
          activities: 1,
          createdAt: 1,
          updatedAt: 1
        })
        .skip(skip)
        .limit(limit)
        .lean(); // Use lean() for better performance
    }

    // Transform the data to include only required fields and fetch lead data
    const transformedOperations = await Promise.all(operations.map(async (operation) => {
      const transformedOperation = operation; // Already a plain object from aggregation
      // Transform hotels to include only day, cityName, propertyName, verified, and remark
      if (transformedOperation.hotels && Array.isArray(transformedOperation.hotels)) {
        transformedOperation.hotels = transformedOperation.hotels.map(hotel => ({
        day: hotel.day,
          cityName: hotel.cityName,
          cost: hotel.cost,
          extraAdultRate: hotel.extraAdultRate,
          extrabedcount: hotel.extrabedcount,
          roomcount: hotel.roomcount,
          propertyName: hotel.propertyName,
          verified: hotel?.verified,
          remark: hotel?.remark || null
        }));
      }

      // Transform transfer.details to include only cabName, cabType, day, verified, and remark
      if (transformedOperation.transfer && transformedOperation.transfer.details && Array.isArray(transformedOperation.transfer.details)) {
        transformedOperation.transfer.details = transformedOperation.transfer.details.map(detail => ({
          cabName: detail.cabName,
          cabType: detail.cabType,
          day: detail.day,
          id: detail._id,
          verified: detail?.verified,
          remark: detail?.remark || null
        }));
      }

      // Fetch lead data if transfer.selectedLead exists
      if (transformedOperation.transfer && transformedOperation.transfer.selectedLead && transformedOperation.transfer.selectedLead._id) {
        try {
          const leadData = await Lead.findById(transformedOperation.transfer.selectedLead._id);
          transformedOperation.leadata = leadData;
        } catch (error) {
          console.error('Error fetching lead data:', error);
          transformedOperation.leadata = null;
        }
      } else {
        transformedOperation.leadata = null;
      }

      // Fetch cab booking data if operation id matches bookingId
      try {
        const cabBookingData = await CabBooking.findOne({ bookingId: transformedOperation._id });
        if (cabBookingData) {
          transformedOperation.cabBookingData = {
            responseDetails: cabBookingData.responseDetails,
            cost: cabBookingData.cost,
            editprice: cabBookingData.tripDetails?.editprice || null
          };
        } else {
          transformedOperation.cabBookingData = null;
        }
      } catch (error) {
        console.error('Error fetching cab booking data:', error);
        transformedOperation.cabBookingData = null;
      }

      // Keep transfer.selectedLead and activities as they are
      // (they're already included in the select statement)

      return transformedOperation;
    }));

    res.status(200).json({
      operations: transformedOperations,
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(total / limit),
        totalItems: total,
        itemsPerPage: limit
      }
    });
  } catch (error) {
    next(error);
  }
};

// Handle DSN webhooks
export const handleEmailWebhook = async (req, res, next) => {
  try {
    const { messageId, status, event } = req.body;

    // Find operation and hotel with matching messageId
    const operation = await Operation.findOne({
      'hotels.emailStatus.messageId': messageId
    });

    if (!operation) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    // Find the specific hotel
    const hotelIndex = operation.hotels.findIndex(h => 
      h.emailStatus && h.emailStatus.messageId === messageId
    );

    // Update email status for the specific hotel
    const updateQuery = {};
    updateQuery[`hotels.${hotelIndex}.emailStatus.status`] = status;
    updateQuery[`hotels.${hotelIndex}.emailStatus.lastEvent`] = event;
    updateQuery[`hotels.${hotelIndex}.emailStatus.updatedAt`] = new Date();

    await Operation.findByIdAndUpdate(operation._id, {
      $set: updateQuery
    });

    res.status(200).json({ message: 'Webhook processed successfully' });
  } catch (error) {
    next(error);
  }
};
export const updateOperationFields = async (req, res, next) => {
  try {
    const updatedOperation = await Operation.findByIdAndUpdate(
      req.params.id,
      { $set: req.body },
      { new: true }
    );
    
    if (!updatedOperation) {
      return res.status(404).json({ message: 'Operation not found' });
    }
    
    res.status(200).json(updatedOperation);
    onFinalCostingSaved(updatedOperation._id).catch(() => {});
  } catch (error) {
    next(error);
  }
};

export const getConvertedOperationByIdAllData = async (req, res, next) => {
  try {
    const { id } = req.params;

    // Find the specific converted operation by ID with all data (no field restrictions)
    const operation = await Operation.findOne({ _id: id, converted: true });

    if (!operation) {
      return res.status(404).json({ message: 'Converted operation not found' });
    }

    res.status(200).json({
      operation: operation
    });
  } catch (error) {
    next(error);
  }
};
export const updateNotedata = async (req, res, next) => {
  try {
    const { operationId } = req.params;
    const { notedata } = req.body;

    // Validate that notedata is provided
    if (!notedata) {
      return res.status(400).json({ message: 'notedata field is required' });
    }

    // Validate the structure of notedata
    if (!Array.isArray(notedata)) {
      return res.status(400).json({ message: 'notedata must be an array' });
    }

    // Validate each note entry
    for (const note of notedata) {
      if (!note.type || !note.note || !note.rejectedbycustomer || !note.timestamp || !note.bookingId) {
        return res.status(400).json({ 
          message: 'Each note must contain: type, note, rejectedbycustomer, timestamp, and bookingId' 
        });
      }
    }

    // Update only the notedata field
    const updatedOperation = await Operation.findByIdAndUpdate(
      operationId,
      { $set: { notedata: notedata } },
      { new: true }
    );
    
    if (!updatedOperation) {
      return res.status(404).json({ message: 'Operation not found' });
    }
    
    res.status(200).json({
      message: 'Notedata updated successfully',
      operation: updatedOperation
    });
  } catch (error) {
    next(error);
  }
};
export const updateEditdetail = async (req, res, next) => {
  try {
    const { operationId } = req.params;
    const { editdetail } = req.body;

    // Validate that editdetail is provided
    if (!editdetail) {
      return res.status(400).json({ message: 'editdetail field is required' });
    }

    // Update only the editdetail field
    const updatedOperation = await Operation.findByIdAndUpdate(
      operationId,
      { $set: { editdetail: editdetail } },
      { new: true }
    );
    
    if (!updatedOperation) {
      return res.status(404).json({ message: 'Operation not found' });
    }
    
    res.status(200).json({
      message: 'Editdetail updated successfully',
      operation: updatedOperation
    });
    onFinalCostingSaved(updatedOperation._id).catch(() => {});
  } catch (error) {
    next(error);
  }
};

export const deleteEditdetail = async (req, res, next) => {
  try {
    const { operationId } = req.params;

    // Update the operation to remove editdetail field
    const updatedOperation = await Operation.findByIdAndUpdate(
      operationId,
      { $unset: { editdetail: 1 } },
      { new: true }
    );
    
    if (!updatedOperation) {
      return res.status(404).json({ message: 'Operation not found' });
    }
    
    res.status(200).json({
      message: 'Editdetail deleted successfully',
      operation: updatedOperation
    });
    onFinalCostingSaved(updatedOperation._id).catch(() => {});
  } catch (error) {
    next(error);
  }
};

export const deleteOldNonConvertedOperations = async (req, res, next) => {
  try {
    // Calculate the date 10 days ago
    const tenDaysAgo = new Date();
    tenDaysAgo.setDate(tenDaysAgo.getDate() - 10); // 10 days

    // Find and delete operations that:
    // 1. Are NOT converted (converted !== true, which includes false, null, or undefined)
    // 2. Were created more than 10 days ago
    const deleteResult = await Operation.deleteMany({
      $or: [
        { converted: { $ne: true } }, // Not equal to true (includes false, null, undefined)
        { converted: { $exists: false } } // Field doesn't exist
      ],
      createdAt: { $lt: tenDaysAgo } // Created before 10 days ago
    });

    res.status(200).json({
      message: 'Old non-converted operations deleted successfully',
      deletedCount: deleteResult.deletedCount,
      cutoffDate: tenDaysAgo.toISOString(),
      note: 'All operations with converted: true are preserved regardless of age'
    });
  } catch (error) {
    next(error);
  }
};

export const updateOperationAssignReportId = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { operationAssignReportId } = req.body;

    // Validate that operationAssignReportId is provided
    if (operationAssignReportId === undefined || operationAssignReportId === null) {
      return res.status(400).json({ message: 'operationAssignReportId field is required' });
    }

    // Validate MongoDB ObjectId format for the operation id
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid operation ID format' });
    }

    // Update only the operationAssignReportId field
    const updatedOperation = await Operation.findByIdAndUpdate(
      id,
      { $set: { operationAssignReportId: operationAssignReportId } },
      { 
        new: true,
        runValidators: false,
        maxTimeMS: 70000
      }
    );
    
    if (!updatedOperation) {
      return res.status(404).json({ message: 'Operation not found' });
    }
    
    res.status(200).json({
      message: 'OperationAssignReportId updated successfully',
      operation: updatedOperation
    });
  } catch (error) {
    next(error);
  }
};

export const getOperationByAssignReportId = async (req, res, next) => {
  try {
    const { operationAssignReportId } = req.params;

    // Validate operationAssignReportId is provided
    if (!operationAssignReportId) {
      return res.status(400).json({ message: 'operationAssignReportId is required' });
    }

    // Get page and limit from query parameters, set defaults if not provided
    const page = Math.max(1, parseInt(req.query.page, 10) || 1); // Ensure page is at least 1
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 30)); // Limit between 1-100, default 30
    const skip = (page - 1) * limit;

    // Find operations by operationAssignReportId
    const query = { operationAssignReportId: operationAssignReportId };

    // Get total count of documents
    const total = await Operation.countDocuments(query).maxTimeMS(70000);

    // Try aggregation with allowDiskUse, fallback to find if it fails
    let operations;
    try {
      const cursor = Operation.collection.aggregate([
        { $match: query },
        { $sort: { createdAt: -1 } },
        { $skip: skip },
        { $limit: limit },
        { $project: {
          id: 1,
          customerLeadId: 1,
          userId: 1,
          converted: 1,
          convertedDate: 1,
          conversionType: 1,
          hotels: 1,
          totals: 1,
          finalTotal: 1,
          'package.itineraryDays.selectedItinerary':1,
          marginPercentage: 1,
          discountPercentage: 1,
          'transfer.details': 1,
          'transfer.selectedLead._id': 1,
          leadVerification: 1,
          editdetail: 1,
          activities: 1,
          createdAt: 1,
          updatedAt: 1
        }}
      ], { allowDiskUse: true });
      
      operations = await cursor.toArray();
    } catch (error) {
      // Fallback to find without sorting if aggregation fails
      console.warn('Aggregation failed, falling back to find without sorting:', error.message);
      operations = await Operation.find(query)
        .select({
          id: 1,
          customerLeadId: 1,
          userId: 1,
          converted: 1,
          convertedDate: 1,
          conversionType: 1,
          hotels: 1,
          totals: 1,
          finalTotal: 1,
          'package.itineraryDays.selectedItinerary':1,
          marginPercentage: 1,
          discountPercentage: 1,
          'transfer.details': 1,
          'transfer.selectedLead._id': 1,
          leadVerification: 1,
          editdetail: 1,
          activities: 1,
          createdAt: 1,
          updatedAt: 1
        })
        .skip(skip)
        .limit(limit)
        .lean(); // Use lean() for better performance
    }

    // Transform the data to include only required fields and fetch lead data
    const transformedOperations = await Promise.all(operations.map(async (operation) => {
      const transformedOperation = operation; // Already a plain object from aggregation
      // Transform hotels to include only day, cityName, propertyName, verified, and remark
      if (transformedOperation.hotels && Array.isArray(transformedOperation.hotels)) {
        transformedOperation.hotels = transformedOperation.hotels.map(hotel => ({
          day: hotel.day,
          cityName: hotel.cityName,
          propertyName: hotel.propertyName,
          verified: hotel?.verified,
          remark: hotel?.remark || null
        }));
      }

      // Transform transfer.details to include only cabName, cabType, day, verified, and remark
      if (transformedOperation.transfer && transformedOperation.transfer.details && Array.isArray(transformedOperation.transfer.details)) {
        transformedOperation.transfer.details = transformedOperation.transfer.details.map(detail => ({
          cabName: detail.cabName,
          cabType: detail.cabType,
          day: detail.day,
          id: detail._id,
          verified: detail?.verified,
          remark: detail?.remark || null
        }));
      }

      // Fetch lead data if transfer.selectedLead exists
      if (transformedOperation.transfer && transformedOperation.transfer.selectedLead && transformedOperation.transfer.selectedLead._id) {
        try {
          const leadData = await Lead.findById(transformedOperation.transfer.selectedLead._id);
          transformedOperation.leadata = leadData;
        } catch (error) {
          console.error('Error fetching lead data:', error);
          transformedOperation.leadata = null;
        }
      } else {
        transformedOperation.leadata = null;
      }

      // Fetch cab booking data if operation id matches bookingId
      try {
        const cabBookingData = await CabBooking.findOne({ bookingId: transformedOperation._id });
        if (cabBookingData) {
          transformedOperation.cabBookingData = {
            responseDetails: cabBookingData.responseDetails,
            cost: cabBookingData.cost,
            editprice: cabBookingData.tripDetails?.editprice || null
          };
        } else {
          transformedOperation.cabBookingData = null;
        }
      } catch (error) {
        console.error('Error fetching cab booking data:', error);
        transformedOperation.cabBookingData = null;
      }

      // Keep transfer.selectedLead and activities as they are
      // (they're already included in the select statement)

      return transformedOperation;
    }));

    res.status(200).json({
      operations: transformedOperations,
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(total / limit),
        totalItems: total,
        itemsPerPage: limit
      }
    });
  } catch (error) {
    next(error);
  }
};
export const getConvertedOperationsByCustomerLeadId = async (req, res, next) => {
  try {
    const { customerLeadId } = req.params;

    // Validate customerLeadId is provided
    if (!customerLeadId) {
      return res.status(400).json({ message: 'customerLeadId is required' });
    }

    // Find operations where converted is true and customerLeadId matches
    const query = { 
      converted: true, 
      customerLeadId: customerLeadId 
    };

    // Get operations with only required fields
    const operations = await Operation.find(query)
      .select({
        total: 1,
        finalTotal: 1,
        discountPercentage: 1,
        marginPercentage: 1,
        customerLeadId: 1
      })
      .lean()
      .maxTimeMS(70000);

    // Transform operations to include calculated discount and margin
    const transformedOperations = operations.map(operation => {
      const total = operation.total || 0;
      const discountPercentage = operation.discountPercentage || 0;
      const marginPercentage = operation.marginPercentage || 0;

      // Calculate discount and margin from percentages
      const discount = (total * discountPercentage) / 100;
      const margin = (total * marginPercentage) / 100;

      return {
        total: operation.total,
        finalTotal: operation.finalTotal,
        discountPercentage: operation.discountPercentage,
        discount: discount,
        customerLeadId: operation.customerLeadId,
        marginPercentage: operation.marginPercentage,
        margin: margin
      };
    });

    res.status(200).json({
      operations: transformedOperations,
      count: transformedOperations.length
    });
  } catch (error) {
    next(error);
  }
};

export const updateConvertedOperationByCustomerLeadId = async (req, res, next) => {
  try {
    const { customerLeadId } = req.params;
    const { total, finalTotal, discountPercentage, marginPercentage } = req.body;

    // Validate customerLeadId is provided
    if (!customerLeadId) {
      return res.status(400).json({ message: 'customerLeadId is required' });
    }

    // Build update object with only allowed fields
    const updateObject = {};
    if (total !== undefined) updateObject.total = total;
    if (finalTotal !== undefined) updateObject.finalTotal = finalTotal;
    if (discountPercentage !== undefined) updateObject.discountPercentage = discountPercentage;
    if (marginPercentage !== undefined) updateObject.marginPercentage = marginPercentage;

    // Validate that at least one field is being updated
    if (Object.keys(updateObject).length === 0) {
      return res.status(400).json({ message: 'At least one field (total, finalTotal, discountPercentage, marginPercentage) must be provided for update' });
    }

    // Update all operations matching the criteria (converted: true and customerLeadId)
    const result = await Operation.updateMany(
      { 
        converted: true, 
        customerLeadId: customerLeadId 
      },
      { 
        $set: updateObject 
      },
      { 
        maxTimeMS: 70000 
      }
    );

    if (result.matchedCount === 0) {
      return res.status(404).json({ message: 'No converted operations found for the provided customerLeadId' });
    }

    // If finalTotal was updated, update lead's totalAmount
    if (finalTotal !== undefined) {
      try {
        await updateLeadTotalAmountFromOperations(customerLeadId);
      } catch (error) {
        console.error('Error updating lead totalAmount:', error);
        // Continue even if lead update fails
      }
    }

    // Fetch updated operations to return
    const updatedOperations = await Operation.find({
      converted: true,
      customerLeadId: customerLeadId
    })
      .select({
        total: 1,
        finalTotal: 1,
        discountPercentage: 1,
        marginPercentage: 1,
        customerLeadId: 1
      })
      .lean()
      .maxTimeMS(70000);

    for (const op of updatedOperations) {
      onFinalCostingSaved(op._id).catch(() => {});
    }

    // Transform operations to include calculated discount and margin
    const transformedOperations = updatedOperations.map(operation => {
      const total = operation.total || 0;
      const discountPercentage = operation.discountPercentage || 0;
      const marginPercentage = operation.marginPercentage || 0;

      // Calculate discount and margin from percentages
      const discount = (total * discountPercentage) / 100;
      const margin = (total * marginPercentage) / 100;

      return {
        total: operation.total,
        finalTotal: operation.finalTotal,
        discountPercentage: operation.discountPercentage,
        discount: discount,
        customerLeadId: operation.customerLeadId,
        marginPercentage: operation.marginPercentage,
        margin: margin
      };
    });

    res.status(200).json({
      message: 'Operations updated successfully',
      matchedCount: result.matchedCount,
      modifiedCount: result.modifiedCount,
      operations: transformedOperations
    });
  } catch (error) {
    next(error);
  }
};

// Get converted operations by userId with limited fields only
export const getConvertedOperationsByUserIdLite = async (req, res, next) => {
  try {
    const { userId } = req.params;

    if (!userId) {
      return res.status(400).json({ message: 'userId is required' });
    }

    const operations = await Operation.find({
      converted: true,
      userId: String(userId)
    })
      .select({
        userId: 1,
        customerLeadId: 1,
        converted: 1,
        convertedDate: 1,
        finalTotal: 1,
        marginPercentage: 1,
        discountPercentage: 1,
        totals: 1,
        createdAt: 1,
        updatedAt: 1
      })
      .sort({ createdAt: -1 })
      .lean();

    return res.status(200).json(operations);
  } catch (error) {
    next(error);
  }
};

const MONTH_INDEX = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11
};

const MONTH_NAMES = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december'
];

function resolveMonthIndex(monthInput) {
  if (monthInput == null) return -1;
  const raw = String(monthInput).trim().toLowerCase();
  if (!raw) return -1;
  if (Object.prototype.hasOwnProperty.call(MONTH_INDEX, raw)) {
    return MONTH_INDEX[raw];
  }
  if (/^\d{1,2}$/.test(raw)) {
    const numeric = Number(raw);
    if (numeric >= 1 && numeric <= 12) return numeric - 1;
  }
  return -1;
}

// GET /api/finalcosting/converted-by-user-month/:userId/:month?year=2026
// Month accepts oct / october / 10. Year defaults to the current UTC year.
export const getConvertedCountByUserAndMonth = async (req, res, next) => {
  try {
    const { userId, month } = req.params;

    if (!userId || !String(userId).trim()) {
      return res.status(400).json({ message: 'userId is required' });
    }

    const monthIndex = resolveMonthIndex(month);
    if (monthIndex < 0) {
      return res.status(400).json({
        message: 'month must be a name (oct, october) or a number from 1 to 12'
      });
    }

    const now = new Date();
    let year = now.getUTCFullYear();
    if (req.query.year != null && String(req.query.year).trim() !== '') {
      const parsedYear = Number(req.query.year);
      if (!Number.isInteger(parsedYear) || parsedYear < 2000 || parsedYear > 2100) {
        return res.status(400).json({ message: 'year must be a number between 2000 and 2100' });
      }
      year = parsedYear;
    }

    const rangeStart = new Date(Date.UTC(year, monthIndex, 1));
    const rangeEnd = new Date(Date.UTC(year, monthIndex + 1, 1));

    const files = await Operation.find({
      userId: String(userId),
      converted: true,
      convertedDate: { $gte: rangeStart, $lt: rangeEnd }
    })
      .select({
        _id: 1,
        id: 1,
        finalTotal: 1,
        marginPercentage: 1,
        discountPercentage: 1,
        convertedDate: 1
      })
      .sort({ convertedDate: -1 })
      .lean()
      .maxTimeMS(8000);

    return res.status(200).json({
      userId: String(userId),
      month: MONTH_NAMES[monthIndex],
      year,
      convertedCount: files.length,
      files
    });
  } catch (error) {
    next(error);
  }
};

export const getOperationSpecificFields = async (req, res, next) => {
  try {
    const { id } = req.params;
    
    // Validate MongoDB ObjectId format
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid operation ID format' });
    }
    
    // Find operation by MongoDB _id and select only the required fields
    const operation = await Operation.findById(id)
      .select({
        editdetail: 1,
        discountPercentage: 1,
        marginPercentage: 1,
        finalTotal: 1,
        totals: 1,
        'transfer.editprice': 1
      })
      .lean()
      .maxTimeMS(70000);
    
    if (!operation) {
      return res.status(404).json({ message: 'Operation not found' });
    }
    
    res.status(200).json(operation);
  } catch (error) {
    next(error);
  }
};

export const updateOperationSpecificFields = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { editdetail, discountPercentage, marginPercentage, finalTotal, totals, editprice } = req.body;

    // Validate MongoDB ObjectId format
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid operation ID format' });
    }

    // Check if operation exists
    const operation = await Operation.findById(id);
    if (!operation) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    // Build update object with only allowed fields
    const updateObject = {};
    if (editdetail !== undefined) updateObject.editdetail = editdetail;
    if (discountPercentage !== undefined) updateObject.discountPercentage = discountPercentage;
    if (marginPercentage !== undefined) updateObject.marginPercentage = marginPercentage;
    if (finalTotal !== undefined) updateObject.finalTotal = finalTotal;
    if (totals !== undefined) updateObject.totals = totals;
    if (editprice !== undefined) updateObject['transfer.editprice'] = editprice;

    // Validate that at least one field is being updated
    if (Object.keys(updateObject).length === 0) {
      return res.status(400).json({ message: 'At least one field (editdetail, discountPercentage, marginPercentage, finalTotal, totals, editprice) must be provided for update' });
    }

    // Convert dot notation for transfer.editprice to proper update structure
    const updateQuery = {};
    Object.keys(updateObject).forEach(key => {
      if (key === 'transfer.editprice') {
        updateQuery['transfer.editprice'] = updateObject[key];
      } else {
        updateQuery[key] = updateObject[key];
      }
    });

    // Update the operation
    const updatedOperation = await Operation.findByIdAndUpdate(
      id,
      { $set: updateQuery },
      { 
        new: true,
        runValidators: false,
        maxTimeMS: 70000
      }
    );
    
    if (!updatedOperation) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    // If finalTotal was updated and operation is converted, update lead's totalAmount
    if (finalTotal !== undefined && updatedOperation.converted === true && updatedOperation.customerLeadId) {
      try {
        await updateLeadTotalAmountFromOperations(updatedOperation.customerLeadId);
      } catch (error) {
        console.error('Error updating lead totalAmount:', error);
        // Continue even if lead update fails
      }
    }

    // Return only the updated fields
    const response = {
      editdetail: updatedOperation.editdetail,
      discountPercentage: updatedOperation.discountPercentage,
      marginPercentage: updatedOperation.marginPercentage,
      finalTotal: updatedOperation.finalTotal,
      totals: updatedOperation.totals,
      transfer: {
        editprice: updatedOperation.transfer?.editprice
      }
    };
    
    res.status(200).json({
      message: 'Operation updated successfully',
      operation: response
    });
    onFinalCostingSaved(updatedOperation._id).catch(() => {});
  } catch (error) {
    next(error);
  }
};

// Initialize property nights booked from all existing converted operations
export const initializePropertyNightsBooked = async (req, res, next) => {
  try {
    const result = await updatePropertyNightsBooked();
    res.status(200).json({
      message: 'Property nights booked initialized successfully',
      updated: result.updated,
      reset: result.reset,
      totalPropertiesWithBookings: result.totalPropertiesWithBookings,
      totalNightsBooked: result.totalNightsBooked,
      results: result.results,
      resetResults: result.resetResults
    });
  } catch (error) {
    next(error);
  }
};

// Track when an operation is opened/viewed
export const trackOperationOpened = async (req, res, next) => {
  try {
    const { packageId, timestamp } = req.body;

    // Validate input
    if (!packageId) {
      return res.status(400).json({ message: 'packageId is required' });
    }

    if (!timestamp) {
      return res.status(400).json({ message: 'timestamp is required' });
    }

    // Validate MongoDB ObjectId format
    if (!mongoose.Types.ObjectId.isValid(packageId)) {
      return res.status(400).json({ message: 'Invalid packageId format' });
    }

    // Update the operation with new opened data (replaces existing)
    const updatedOperation = await Operation.findByIdAndUpdate(
      packageId,
      {
        $set: {
          'openedData.timestamp': timestamp,
          'openedData.openedAt': new Date()
        }
      },
      {
        new: true,
        runValidators: false
      }
    );

    if (!updatedOperation) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    res.status(200).json({
      message: 'Operation opened tracked successfully',
      operationId: packageId,
      openedData: updatedOperation.openedData
    });
  } catch (error) {
    next(error);
  }
};

const CONVERSION_CATEGORY_TO_STAR = {
  standard: '2_star',
  delux: '3_star',
  luxury: '4_star'
};

export const convertOperationWithCategory = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { conversionCategory } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid operation ID format' });
    }


    const category = typeof conversionCategory === 'string' ? conversionCategory.trim().toLowerCase() : '';
    const validCategories = ['basic', 'standard', 'delux', 'luxury'];
    if (!validCategories.includes(category)) {
      return res.status(400).json({
        message: 'conversionCategory must be one of: basic, standard, delux, luxury'
      });
    }

    const operation = await Operation.findById(id);
    if (!operation) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    const updates = {
      hotelsbycategory: {}
    };

    if (category === 'basic') {
      // Only clear hotelsbycategory; leave hotels, total, finalTotal, totals unchanged
      const updatedOperation = await Operation.findByIdAndUpdate(
        id,
        { $set: updates },
        { new: true, runValidators: false }
      );
      if (updatedOperation) {
        onFinalCostingSaved(updatedOperation._id).catch(() => {});
      }
      return res.status(200).json(updatedOperation);
    }

    // standard -> 2_star, delux -> 3_star, luxury -> 4_star
    const starKey = CONVERSION_CATEGORY_TO_STAR[category];
    const hotelsbycategory = operation.hotelsbycategory || {};
    const categoryHotels = hotelsbycategory[starKey];

    if (!Array.isArray(categoryHotels) || categoryHotels.length === 0) {
      return res.status(400).json({
        message: `No hotels found in hotelsbycategory for category: ${category} (${starKey})`
      });
    }

    const totalKey = `${starKey}_total`;
    const baseTotalKey = `${starKey}_baseTotal`;
    const hotelPriceKey = `${starKey}_hotel_price`;

    const categoryTotal = Number(hotelsbycategory[totalKey]) || 0;
    const categoryBaseTotal = Number(hotelsbycategory[baseTotalKey]) || 0;
    const categoryHotelPrice = Number(hotelsbycategory[hotelPriceKey]) || 0;

    // Build hotels array from category: same structure as hotels, add similarhotel: [] if missing
    const newHotels = categoryHotels.map((h) => {
      const hotel = { ...h };
      if (!Array.isArray(hotel.similarhotel)) {
        hotel.similarhotel = [];
      }
      return hotel;
    });

    const existingTotals = operation.totals || {};
    const transferCost = Number(existingTotals.transferCost) || 0;
    const activitiesCost = Number(existingTotals.activitiesCost) || 0;
    const grandTotal = transferCost + categoryHotelPrice + activitiesCost;

    updates.hotels = newHotels;
    updates.finalTotal = categoryTotal;
    updates.total = categoryBaseTotal;
    updates['totals.transferCost'] = transferCost;
    updates['totals.hotelCost'] = categoryHotelPrice;
    updates['totals.activitiesCost'] = activitiesCost;
    updates['totals.grandTotal'] = grandTotal;

    const updatedOperation = await Operation.findByIdAndUpdate(
      id,
      { $set: updates },
      { new: true, runValidators: false }
    );

    if (!updatedOperation) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    res.status(200).json(updatedOperation);
    onFinalCostingSaved(updatedOperation._id).catch(() => {});
  } catch (error) {
    next(error);
  }
};

function sameOperationDay(left, right) {
  if (left === undefined || left === null || right === undefined || right === null) return false;
  return String(left) === String(right);
}

function upsertOperationEntryByDay(list, incoming) {
  const items = Array.isArray(list)
    ? list.map((item) => (item && typeof item === 'object' ? { ...item } : item))
    : [];

  const matchIndexes = [];
  items.forEach((item, index) => {
    if (item && typeof item === 'object' && sameOperationDay(item.day, incoming.day)) {
      matchIndexes.push(index);
    }
  });

  if (matchIndexes.length === 0) {
    const entry = {
      ...incoming,
      id: new mongoose.Types.ObjectId().toString(),
    };
    items.push(entry);
    return { items, entry, replaced: false };
  }

  const keepAt = matchIndexes[0];
  const existingId = items[keepAt].id || new mongoose.Types.ObjectId().toString();
  const entry = { ...incoming, id: existingId };
  const nextItems = items.filter((_, index) => !matchIndexes.includes(index) || index === keepAt);
  const writeIndex = nextItems.findIndex(
    (item) => item && typeof item === 'object' && sameOperationDay(item.day, incoming.day)
  );
  nextItems[writeIndex] = entry;
  return { items: nextItems, entry, replaced: true };
}

async function saveOperationByDayEntry(req, res, next, fieldName) {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid operation ID format' });
    }

    const incoming = req.body;
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
      return res.status(400).json({ message: `${fieldName} data is required` });
    }
    if (incoming.day === undefined || incoming.day === null || String(incoming.day).trim() === '') {
      return res.status(400).json({ message: 'day is required' });
    }

    const operation = await Operation.findById(id).select({ [fieldName]: 1 }).lean();
    if (!operation) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    const { items, entry, replaced } = upsertOperationEntryByDay(operation[fieldName], incoming);

    const updatedOperation = await Operation.findByIdAndUpdate(
      id,
      { $set: { [fieldName]: items } },
      { new: true, runValidators: false }
    ).select({ [fieldName]: 1 });

    return res.status(200).json({
      message: replaced ? `${fieldName} day replaced` : `${fieldName} day added`,
      replaced,
      entry,
      [fieldName]: updatedOperation[fieldName],
    });
  } catch (error) {
    next(error);
  }
}

async function deleteOperationByDayEntry(req, res, next, fieldName) {
  try {
    const { id, entryId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid operation ID format' });
    }
    if (!entryId || String(entryId).trim() === '') {
      return res.status(400).json({ message: 'entry id is required' });
    }

    const operation = await Operation.findById(id).select({ [fieldName]: 1 }).lean();
    if (!operation) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    const items = Array.isArray(operation[fieldName]) ? operation[fieldName] : [];
    const nextItems = items.filter(
      (item) => !(item && typeof item === 'object' && String(item.id) === String(entryId))
    );

    if (nextItems.length === items.length) {
      return res.status(404).json({ message: `${fieldName} entry not found` });
    }

    const updatedOperation = await Operation.findByIdAndUpdate(
      id,
      { $set: { [fieldName]: nextItems } },
      { new: true, runValidators: false }
    ).select({ [fieldName]: 1 });

    return res.status(200).json({
      message: `${fieldName} entry deleted`,
      [fieldName]: updatedOperation[fieldName],
    });
  } catch (error) {
    next(error);
  }
}

async function editOperationEntryFields(req, res, next, fieldName) {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ message: 'Invalid operation ID format' });
    }

    const { day, entryId, fields } = req.body || {};
    if (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.keys(fields).length === 0) {
      return res.status(400).json({ message: 'fields object is required' });
    }
    const hasDay = day !== undefined && day !== null && String(day).trim() !== '';
    const hasEntryId = entryId !== undefined && entryId !== null && String(entryId).trim() !== '';
    if (!hasDay && !hasEntryId) {
      return res.status(400).json({ message: 'day or entryId is required' });
    }

    const operation = await Operation.findById(id).select({ [fieldName]: 1 }).lean();
    if (!operation) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    const items = Array.isArray(operation[fieldName])
      ? operation[fieldName].map((item) => (item && typeof item === 'object' ? { ...item } : item))
      : [];

    const index = items.findIndex((item) => {
      if (!item || typeof item !== 'object') return false;
      if (hasEntryId) return String(item.id) === String(entryId);
      return sameOperationDay(item.day, day);
    });

    if (index === -1) {
      return res.status(404).json({ message: `${fieldName} entry not found` });
    }

    const fieldUpdates = { ...fields };
    delete fieldUpdates.id;
    const entry = {
      ...items[index],
      ...fieldUpdates,
      id: items[index].id || new mongoose.Types.ObjectId().toString(),
    };
    items[index] = entry;

    const updatedOperation = await Operation.findByIdAndUpdate(
      id,
      { $set: { [fieldName]: items } },
      { new: true, runValidators: false }
    ).select({ [fieldName]: 1 });

    return res.status(200).json({
      message: `${fieldName} fields updated`,
      entry,
      [fieldName]: updatedOperation[fieldName],
    });
  } catch (error) {
    next(error);
  }
}

export const editHotelByOperationFields = (req, res, next) =>
  editOperationEntryFields(req, res, next, 'hotelByOperation');

export const editCabByOperationFields = (req, res, next) =>
  editOperationEntryFields(req, res, next, 'cabByOperation');

export const updateHotelByOperation = (req, res, next) =>
  saveOperationByDayEntry(req, res, next, 'hotelByOperation');

export const deleteHotelByOperation = (req, res, next) =>
  deleteOperationByDayEntry(req, res, next, 'hotelByOperation');

export const updateCabByOperation = (req, res, next) =>
  saveOperationByDayEntry(req, res, next, 'cabByOperation');

export const deleteCabByOperation = (req, res, next) =>
  deleteOperationByDayEntry(req, res, next, 'cabByOperation');

export const getOperationsByMobile = async (req, res, next) => {
  try {
    const mobile = typeof req.params.mobile === 'string' ? req.params.mobile.trim() : '';

    if (!/^[0-9]{10}$/.test(mobile)) {
      return res.status(400).json({ message: 'Mobile number must be 10 digits' });
    }

    // Match saved numbers with optional 0, 91, +91 or 0091 prefixes and separators.
    const separator = '[^0-9]*';
    const prefix = `(?:(?:0${separator}0${separator})?9${separator}1(?:${separator}0)?|0)?`;
    const mobileRegex = new RegExp(
      `^${separator}${prefix}${separator}${mobile.split('').join(separator)}${separator}$`
    );
    const numericMobiles = [mobile, `91${mobile}`, `0091${mobile}`, `910${mobile}`].map(Number);

    const operations = await Operation.find({
      'transfer.selectedLead.mobile': { $in: [mobileRegex, ...numericMobiles] }
    })
      .select({
        _id: 1,
        'package.duration': 1,
        'package.packageName': 1,
        'package.packageImages': 1,
        'package.themes': 1,
        'package.packageType': 1,
        'package.state': 1
      })
      .sort({ createdAt: -1 })
      .lean()
      .maxTimeMS(70000);

    if (!operations.length) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    const result = operations.map((operation) => {
      const source = operation.package || {};
      const packageData = {};

      for (const field of ['duration', 'packageName', 'themes', 'packageType', 'state']) {
        if (source[field] !== undefined) {
          packageData[field] = source[field];
        }
      }

      const images = source.packageImages;
      if (images && (!Array.isArray(images) || images.length > 0)) {
        packageData.packageImages = images;
      }

      return { _id: operation._id, package: packageData };
    });

    return res.status(200).json(result);
  } catch (error) {
    next(error);
  }
};

export const getOperationDetailsByMongoId = async (req, res, next) => {
  try {
    const { id } = req.params;

    if (!/^[a-fA-F0-9]{24}$/.test(id)) {
      return res.status(400).json({ message: 'Invalid operation ID format' });
    }

    const operation = await Operation.findById(id)
      .select({
        _id: 0,
        hotels: 1,
        package: 1,
        'transfer.details': 1,
        finalTotal: 1,
        discountPercentage: 1
      })
      .lean()
      .maxTimeMS(70000);

    if (!operation) {
      return res.status(404).json({ message: 'Operation not found' });
    }

    return res.status(200).json({
      hotels: operation.hotels,
      package: operation.package,
      transfer: operation.transfer ? { details: operation.transfer.details } : operation.transfer,
      finalTotal: operation.finalTotal,
      discountPercentage: operation.discountPercentage
    });
  } catch (error) {
    next(error);
  }
};
