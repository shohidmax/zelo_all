const mongoose = require('mongoose');

const tweetSchema = new mongoose.Schema({
  authorUid: { type: String, required: true }, // Links to User.uid
  text: { type: String, required: true },
  photoUrl: { type: String }, // Optional image
  likes: [{ type: String }], // Array of UIDs
  retweets: [{ type: String }], // Array of UIDs
  replies: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Tweet' }],
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
});

tweetSchema.pre('save', function(next) {
  this.updatedAt = Date.now();
  next();
});

module.exports = mongoose.model('Tweet', tweetSchema);
