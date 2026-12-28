import mongoose from 'mongoose';
import { ensureAppUserForLead, getRewardMoneyForMobile, isConvertedFlag } from '../services/appUser.service.js';

const leadSchema = new mongoose.Schema({
   leadId: {
    type: String,
  
  },
   
   leadStatus:{
   type:String,
   },
   leadstatusnote: [{
     leadstatus: { type: String },
     note: { type: String, required: false },
     timing: { type: String, required: false },
     userid: { type: mongoose.Schema.Types.Mixed },
     teamleaderid: { type: mongoose.Schema.Types.Mixed },
     managerid: { type: mongoose.Schema.Types.Mixed },
     seen: { type: Boolean, default: false },
     // Optional Google Calendar event id for this specific follow-up
     googleEventId: { type: String, required: false },
         createdAt: { type: Date, required: false }
   }],

  name: {
    type: String,
    required: false,
  },
     ageGroup: {
    type: String,
    required: false,
  },
  profession: {
    type: String,
    required: false,
  },
     executiveName: {
      type: String,
      required: false
    },
     executiveEmail: {
      type: String,
      required: false
    },
     executivePhone: {
      type: String,
      required: false
    },
    flightTrainTicketBooked:{
      type: String,
      required: false
    },
    carVendorName: {
      type: String,
    },
     carVendorMobile: {
      type: String,
    },
  email: {
    type: String, 
  },
  mobile: {
    type: String,
    required: false
  },
  isrepeated: {
    type: Boolean,
    default: false
  },
  isverified: {
    type: Boolean,
    default: false
  },
  adults: String,
  kids: String,
  EP: String,
  days: String,
  destination: String,
 guestLocation: String,
 foodPreference: String,
  budget: String,
  stayPreference: String,
  extraBeds: String,
  from: String,
  mealPlans: String,
  nights: String,
  noOfRooms: String,
  packageCategory: String,
  customerlastpackagecategory: String,
  laststaytype: String,
  lasttraveldestination: String,
  tourType: String,
  packageType: String,
  persons: String,
  publish: String,
  source: String,
  sourceFormId: { type: String, required: false },
  sourceFormName: { type: String, required: false },
    converted: {
    type: Boolean,
    default: false
  },
  totalAmount: {
    type: Number,
  },
  totalamountbyoperation: {
    type: Number,
  },
    totalCost: {
    type: Number,
  },
  paidAmount: {
    type: Number,
  },
  remainingAmount: {
    type: Number,
  },
  gstAmount: {
    type: Number,
  },
  marginAmount: {
    type: Number,
  },
  marginPercentage: {
    type: Number,
  },
  discountAmount: {
    type: Number,
  },
  discountPercentage: {
    type: Number,
  },

  // App user's reward money for this mobile. Follows the app user until the lead converts.
  // Informational only: not subtracted from totalAmount or remainingAmount.
  rewardMoney: {
    type: Number,
    default: 0
  },

  submittedAt: {
    type: Date,
    default: Date.now
  },
  convertedDate: {
    type: Date,
    default: null
  },
  travelDate: Date,
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: false
  },
  isCommonLead: {
    type: Boolean,
    default: false
  },
  isAssignedLead: {
    type: Boolean,
    default: false
  },
  assignedUserId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: false
  },
  assignmentHistory: [
    {
      assignedTo: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: false
      },
      assignedAt: {
        type: Date,
        default: Date.now
      },
      unassignedAt: {
        type: Date,
        default: null
      }
    }
  ],
  reactivationCount: {
    type: Number,
    default: 0
  },
  reassignCount: {
    type: Number,
    default: 0
  },
 
  isseen: {
    type: Boolean,
    default: false
  },
  assignedAt: {
    type: Date,
    default: null
    // When lead was assigned to maker (for today/month counts)
  },
  quoteSentAt: {
    type: Date,
    default: null
    // When quote was requested by lead (for today/month counts)
  },
  // Optional Google Calendar event id for "new lead assigned" notification
  assignedGoogleEventId: {
    type: String,
    required: false
  },
  lead_meta_id: {
    type: String,
    unique: true,
    sparse: true
    // Unique prevents race-condition duplicates from Meta sync / CRM create
  },
  gmailThreadId: {
    type: String,
    index: true
    // For auto-linking emails to leads using Gmail threadId
  },
  lastEmailAt: {
    type: Date,
    default: null
    // Tracks last email activity for sorting hot leads
  }
}, { timestamps: true });

leadSchema.index({ isAssignedLead: 1, publish: 1, createdAt: -1 });

function readUpdateValue(update, key) {
  if (!update || typeof update !== 'object') return undefined;
  if (Array.isArray(update)) {
    let value;
    for (const stage of update) {
      if (stage?.$set && Object.prototype.hasOwnProperty.call(stage.$set, key)) {
        value = stage.$set[key];
      }
    }
    return value;
  }
  if (update.$set && Object.prototype.hasOwnProperty.call(update.$set, key)) {
    return update.$set[key];
  }
  if (Object.prototype.hasOwnProperty.call(update, key)) {
    return update[key];
  }
  if (update.$setOnInsert && Object.prototype.hasOwnProperty.call(update.$setOnInsert, key)) {
    return update.$setOnInsert[key];
  }
  return undefined;
}

function stampConvertedDateOnUpdate(update) {
  if (!update || typeof update !== 'object' || Array.isArray(update)) return;
  if (readUpdateValue(update, 'convertedDate')) return;
  const hasOperators = Object.keys(update).some((key) => key.startsWith('$'));
  if (hasOperators) {
    update.$set = { ...(update.$set || {}), convertedDate: new Date() };
  } else {
    update.convertedDate = new Date();
  }
}

async function syncAppUsersForLeadIds(LeadModel, ids, { newlyConverted = false, session = null } = {}) {
  if (!ids.length) return;
  const query = LeadModel.find({ _id: { $in: ids }, converted: true })
    .select('mobile name converted convertedDate updatedAt')
    .lean();
  if (session) query.session(session);
  const leads = await query;
  for (const lead of leads) {
    await ensureAppUserForLead(lead, { newlyConverted });
  }
}

leadSchema.post('init', function (doc) {
  doc.$locals.wasConverted = doc.converted === true;
});

leadSchema.pre('save', function (next) {
  try {
    const becomingConverted =
      this.converted === true && (this.isNew || this.$locals.wasConverted !== true);
    this.$locals.appUserBecameConverted = becomingConverted;
    if (becomingConverted && !this.convertedDate) {
      this.convertedDate = new Date();
    }
    next();
  } catch (error) {
    console.error('App user lead save hook failed:', error?.message || error);
    next();
  }
});

// New leads get the app user's reward money, whatever the request body sent.
leadSchema.pre('save', async function () {
  if (!this.isNew) return;
  try {
    this.rewardMoney = await getRewardMoneyForMobile(this.mobile);
  } catch (error) {
    this.rewardMoney = 0;
    console.error('Lead reward money lookup failed:', error?.message || error);
  }
});

leadSchema.post('save', async function (doc) {
  try {
    const newlyConverted = doc.$locals.appUserBecameConverted === true;
    doc.$locals.wasConverted = doc.converted === true;
    doc.$locals.appUserBecameConverted = false;
    if (doc.converted !== true) return;
    // Existing converted leads without convertedDate are only picked up by the December backfill.
    if (!newlyConverted && !doc.convertedDate) return;
    await ensureAppUserForLead(doc, { newlyConverted });
  } catch (error) {
    console.error('App user lead save hook failed:', error?.message || error);
  }
});

leadSchema.post('insertMany', async function (docs) {
  try {
    const leads = Array.isArray(docs) ? docs : [docs];
    for (const lead of leads) {
      if (lead && isConvertedFlag(lead.converted)) {
        await ensureAppUserForLead(lead, { newlyConverted: true });
      }
    }
  } catch (error) {
    console.error('App user lead insertMany hook failed:', error?.message || error);
  }
});

const leadUpdateOps = ['findOneAndUpdate', 'updateOne', 'updateMany'];

leadSchema.pre(leadUpdateOps, async function () {
  try {
    const update = this.getUpdate();
    if (!isConvertedFlag(readUpdateValue(update, 'converted'))) return;

    const session = this.getOptions()?.session || null;
    const filter = this.getFilter() || {};
    const previousQuery = this.model
      .find(filter)
      .select('_id converted convertedDate')
      .lean();
    if (session) previousQuery.session(session);

    const options = this.getOptions() || {};
    const isSingle = this.op === 'findOneAndUpdate' || this.op === 'updateOne';
    if (isSingle) {
      if (options.sort) previousQuery.sort(options.sort);
      previousQuery.limit(1);
    }

    const previous = await previousQuery;
    const newlyConverted = previous.filter((lead) => lead.converted !== true);
    this._appUserNewlyConvertedIds = newlyConverted.map((lead) => lead._id);
    this._appUserConversionWatch = true;

    if (isSingle && newlyConverted.length === 1 && !newlyConverted[0].convertedDate) {
      stampConvertedDateOnUpdate(update);
    }
  } catch (error) {
    console.error('App user lead update hook failed:', error?.message || error);
  }
});

leadSchema.post(leadUpdateOps, async function (result) {
  try {
    if (!this._appUserConversionWatch) return;
    const session = this.getOptions()?.session || null;
    const newlyConvertedIds = [...(this._appUserNewlyConvertedIds || [])];

    if (result?.upsertedId) newlyConvertedIds.push(result.upsertedId);
    if (result?.upsertedCount && result?.upsertedId == null && result?._id) {
      newlyConvertedIds.push(result._id);
    }

    await syncAppUsersForLeadIds(this.model, newlyConvertedIds, { newlyConverted: true, session });

    // Repair: an already-converted lead whose convertedDate is from December 2026 onward.
    const filter = this.getFilter() || {};
    const repairQuery = this.model
      .find(filter)
      .select('_id mobile name converted convertedDate updatedAt')
      .lean();
    if (session) repairQuery.session(session);
    if (this.op === 'findOneAndUpdate' || this.op === 'updateOne') {
      const options = this.getOptions() || {};
      if (options.sort) repairQuery.sort(options.sort);
      repairQuery.limit(1);
    }
    const repaired = await repairQuery;
    const newlyConvertedSet = new Set(newlyConvertedIds.map((id) => String(id)));
    for (const lead of repaired) {
      if (newlyConvertedSet.has(String(lead._id))) continue;
      if (!lead.convertedDate) continue;
      await ensureAppUserForLead(lead);
    }
  } catch (error) {
    console.error('App user lead update hook failed:', error?.message || error);
  }
});

const Lead = mongoose.model('Lead', leadSchema);

export default Lead;
