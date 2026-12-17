import mongoose from 'mongoose';

const leaveSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Maker',
      required: true,
      index: true,
    },
    userName: {
      type: String,
      trim: true,
      default: null,
    },
    email: {
      type: String,
      trim: true,
      default: null,
    },
    designation: {
      type: String,
      trim: true,
      default: null,
    },
    managerId: {
      type: String,
      default: null,
      index: true,
    },
    managerName: {
      type: String,
      trim: true,
      default: null,
    },
    leaveType: {
      type: String,
      enum: ['medical', 'casual'],
      required: true,
      index: true,
    },
    /** Leave day YYYY-MM-DD */
    date: {
      type: String,
      required: true,
      trim: true,
      match: [/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD'],
      index: true,
    },
    /** YYYY-MM derived from date */
    month: {
      type: String,
      required: true,
      trim: true,
      match: [/^\d{4}-\d{2}$/, 'Month must be YYYY-MM'],
      index: true,
    },
    reason: {
      type: String,
      trim: true,
      default: null,
      maxlength: 2000,
    },
    /** Required for medical leave (prescription / medical proof URL) */
    image: {
      type: String,
      trim: true,
      default: null,
    },
    /** Overall: pending until both approve; approved when both approve; rejected only for casual */
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected'],
      default: 'pending',
      index: true,
    },
    managerApproval: {
      status: {
        type: String,
        enum: ['pending', 'approved', 'rejected'],
        default: 'pending',
      },
      approvedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Maker',
        default: null,
      },
      approvedByName: { type: String, trim: true, default: null },
      actedAt: { type: Date, default: null },
      note: { type: String, trim: true, default: null },
    },
    hrApproval: {
      status: {
        type: String,
        enum: ['pending', 'approved', 'rejected'],
        default: 'pending',
      },
      approvedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Maker',
        default: null,
      },
      approvedByName: { type: String, trim: true, default: null },
      actedAt: { type: Date, default: null },
      note: { type: String, trim: true, default: null },
    },
    rejectionReason: {
      type: String,
      trim: true,
      default: null,
    },
    attendanceApplied: {
      type: Boolean,
      default: false,
    },
  },
  { timestamps: true }
);

leaveSchema.index({ userId: 1, date: 1, leaveType: 1 });
leaveSchema.index({ userId: 1, month: 1, leaveType: 1, status: 1 });
leaveSchema.index({ status: 1, createdAt: -1 });

const Leave = mongoose.model('Leave', leaveSchema);

export default Leave;
