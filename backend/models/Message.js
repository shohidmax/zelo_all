const mongoose = require('mongoose');

const messageSchema = new mongoose.Schema({
  roomId: { type: String, required: true },
  senderId: { type: String, required: true },
  text: { type: String, required: true },
  isEdited: { type: Boolean, default: false },
  isDeleted: { type: Boolean, default: false },
  isSilent: { type: Boolean, default: false },
  reactions: [{
    userId: { type: String, required: true },
    emoji: { type: String, required: true }
  }],
  timestamp: { type: Date, default: Date.now }
});

module.exports = mongoose.model('Message', messageSchema);
