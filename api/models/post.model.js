import mongoose from 'mongoose';

const postSchema = new mongoose.Schema({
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
  location: {
    type: String,
    default: '',
    trim: true
  },
  // Rupees earned for this post, taken back on delete. Posts made before rewards have 0.
  rewardMoney: {
    type: Number,
    default: 0
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
}, {
  collection: 'posts',
  versionKey: false
});

postSchema.index({ createdAt: -1 });
postSchema.index({ authorId: 1, createdAt: -1 });

const Post = mongoose.model('Post', postSchema, 'posts');

export default Post;
