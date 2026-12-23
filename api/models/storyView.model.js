import mongoose from 'mongoose';

const storyViewSchema = new mongoose.Schema({
  storyId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Story',
    required: true
  },
  viewerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'AppUser',
    required: true
  },
  viewedAt: {
    type: Date,
    default: Date.now
  }
}, {
  collection: 'storyViews',
  versionKey: false
});

storyViewSchema.index({ storyId: 1, viewerId: 1 }, { unique: true });
storyViewSchema.index({ storyId: 1, viewedAt: -1 });

const StoryView = mongoose.model('StoryView', storyViewSchema, 'storyViews');

export default StoryView;
