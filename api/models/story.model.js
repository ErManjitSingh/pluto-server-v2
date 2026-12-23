import mongoose from 'mongoose';

export const STORY_LIFETIME_MS = 24 * 60 * 60 * 1000;

const storySchema = new mongoose.Schema({
  authorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'AppUser',
    required: true
  },
  mediaUrl: {
    type: String,
    required: true,
    trim: true
  },
  thumbnailUrl: {
    type: String,
    default: '',
    trim: true
  },
  mediaType: {
    type: String,
    enum: ['photo', 'video'],
    required: true
  },
  caption: {
    type: String,
    default: '',
    trim: true
  },
  createdAt: {
    type: Date,
    default: Date.now
  },
  expiresAt: {
    type: Date,
    required: true
  }
}, {
  collection: 'stories',
  versionKey: false
});

storySchema.pre('validate', function (next) {
  if (!this.createdAt) this.createdAt = new Date();
  this.expiresAt = new Date(this.createdAt.getTime() + STORY_LIFETIME_MS);
  next();
});

// Expired stories are removed by storyCleanup.service so their Firebase files are deleted too.
storySchema.index({ expiresAt: 1 });
storySchema.index({ authorId: 1, createdAt: -1 });

const Story = mongoose.model('Story', storySchema, 'stories');

export default Story;
