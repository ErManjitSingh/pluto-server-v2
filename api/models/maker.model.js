import mongoose from 'mongoose';

const makerSchema = new mongoose.Schema({
  firstName: {
    type: String,
    required: true
  },
  lastName: {
    type: String,
    required: true
  },
  dateOfBirth: {
    type: Date,
    required: true
  },
  userType: {
    type: String,
  },
  teamLeaderName: {
    type: String,
  },
  teamLeaderId: {
    type: String,
  },
  managerId: {
    type: String,
  },
  managerName: {
    type: String,
  },
  designation: {
    type: String,
    required: true
  },
  gender: {
    type: String,
    required: true
  },
  email: {
    type: String,
    required: true,
    unique: true
  },
  companyName: {
    type: String,
    required: true
  },
  password: {
    type: String,
    required: true
  },
  contactNo: {
    type: String,
    required: true,
    unique: true
  },
  address: {
    type: String,
    required: true
  },
  publish: {
    type: String,
    default: 'No'
  },
   active: {
    type: Boolean,
    default: true
  },
  accountdeactivation: {
    type: Boolean,
    default: false
  },
  // Each time accountdeactivation changes, value is stored with that date and time.
  // ruleStatus tracks the 10:00 AM–6:00 PM, 3-hour absence check for a true entry.
  accountdeactivationHistory: {
    type: [
      {
        value: {
          type: Boolean,
          required: true,
        },
        changedAt: {
          type: Date,
          required: true,
        },
        absentMarkedAt: {
          type: Date,
          default: null,
        },
        ruleStatus: {
          type: String,
          enum: ['pending', 'marking', 'marked', 'skipped'],
          default: 'pending',
        },
        note: {
          type: String,
          trim: true,
          maxlength: 2000,
          default: null,
        },
      },
    ],
    default: [],
  },
  // Google Calendar integration tokens (stored on maker instead of user)
  googleAccessToken: {
    type: String,
  },
  googleRefreshToken: {
    type: String,
  },
  googleTokenExpiry: {
    type: Date,
  },
  totalConvertedLeads: {
    type: Number,
    default: 0
    // Total leads (assigned to this maker) with converted: true
  },
  lastFetch: {
    type: Date,
    default: null,
  },
  // Current salary — set once; update only on increment.
  totalSalary: {
    type: Number,
    default: 0,
    min: 0,
  },
  overtime: {
    type: Number,
    default: 0,
    min: 0,
  },
  // Audit of salary changes (first set + each increment). Not one entry per payroll month.
  salaryHistory: [
    {
      month: {
        type: String, // e.g. "2026-07" — month when this amount became effective
        required: true,
      },
      totalSalary: {
        type: Number,
        default: 0,
      },
      overtime: {
        type: Number,
        default: 0,
      },
    },
  ],
}, { timestamps: true });

const Maker = mongoose.model('Maker', makerSchema);
export default Maker;
