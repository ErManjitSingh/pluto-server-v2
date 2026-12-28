import mongoose from 'mongoose';

const appUserSchema = new mongoose.Schema({
  mobile: {
    type: String,
    required: true,
    unique: true,
    match: [/^\d{10}$/, 'mobile must be exactly 10 digits']
  },
  passwordHash: {
    type: String,
    required: true,
    select: false
  },
  name: {
    type: String,
    default: '',
    trim: true
  },
  bio: {
    type: String,
    default: '',
    trim: true
  },
  title: {
    type: String,
    default: '',
    trim: true
  },
  profilePhotoUrl: {
    type: String,
    default: '',
    trim: true
  },
  // Rupees earned from posts. Changed only by rewardMoney.service.
  rewardMoney: {
    type: Number,
    default: 0,
    min: 0
  }
}, {
  timestamps: true,
  collection: 'appUsers'
});

function stripPasswordHash(_doc, ret) {
  delete ret.passwordHash;
  delete ret.__v;
  return ret;
}

appUserSchema.set('toJSON', { transform: stripPasswordHash });
appUserSchema.set('toObject', { transform: stripPasswordHash });

const AppUser = mongoose.model('AppUser', appUserSchema, 'appUsers');

export default AppUser;
