require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const mongoose = require('mongoose');
const cors = require('cors');

const Message = require('./models/Message');
const Room = require('./models/Room');
const User = require('./models/User');
const Tweet = require('./models/Tweet');

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*', // In production, restrict this to your frontend domains
    methods: ['GET', 'POST']
  }
});

// MongoDB Connection
mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/chicall')
  .then(() => console.log('Connected to MongoDB'))
  .catch(err => console.error('MongoDB connection error:', err));

// Socket.io Signaling Server
io.on('connection', (socket) => {
  console.log('User connected:', socket.id);

  socket.on('join-room', async (roomId, userId) => {
    socket.join(roomId);
    
    // Save to DB (Optional, tracking active rooms)
    await Room.findOneAndUpdate(
      { roomId }, 
      { $addToSet: { participants: userId } },
      { upsert: true }
    );

    // Notify others in the room
    socket.to(roomId).emit('user-connected', userId);

    socket.on('disconnect', async () => {
      console.log('User disconnected:', userId);
      socket.to(roomId).emit('user-disconnected', userId);
      await Room.findOneAndUpdate(
        { roomId },
        { $pull: { participants: userId } }
      );
    });
  });

  // WebRTC Signaling: Offer, Answer, ICE Candidates
  socket.on('offer', (payload) => {
    io.to(payload.target).emit('offer', payload);
  });

  socket.on('answer', (payload) => {
    io.to(payload.target).emit('answer', payload);
  });

  socket.on('ice-candidate', (incoming) => {
    io.to(incoming.target).emit('ice-candidate', incoming.candidate);
  });

  // Chat Messaging
  socket.on('send-message', async (data) => {
    let { roomId, senderId, text } = data;
    let isSilent = false;
    
    if (text.startsWith('/silent ')) {
      isSilent = true;
      text = text.replace('/silent ', '');
    } else if (text === '/silent') {
      isSilent = true;
      text = '';
    }

    const message = new Message({ roomId, senderId, text, isSilent });
    await message.save();
    
    // Broadcast message to everyone in the room
    io.to(roomId).emit('receive-message', message);
  });

  socket.on('edit-message', async ({ messageId, roomId, newText }) => {
    try {
      const updatedMessage = await Message.findByIdAndUpdate(
        messageId,
        { text: newText, isEdited: true },
        { new: true }
      );
      if (updatedMessage) {
        io.to(roomId).emit('message-edited', updatedMessage);
      }
    } catch (err) {
      console.error('Error editing message:', err);
    }
  });

  socket.on('delete-message', async ({ messageId, roomId }) => {
    try {
      const deletedMessage = await Message.findByIdAndUpdate(
        messageId,
        { isDeleted: true, text: 'This message was removed' },
        { new: true }
      );
      if (deletedMessage) {
        io.to(roomId).emit('message-deleted', deletedMessage);
      }
    } catch (err) {
      console.error('Error deleting message:', err);
    }
  });

  socket.on('react-message', async ({ messageId, roomId, userId, emoji }) => {
    try {
      const message = await Message.findById(messageId);
      if (!message) return;

      const existingReactionIndex = message.reactions.findIndex(r => r.userId === userId);
      if (existingReactionIndex !== -1) {
        if (message.reactions[existingReactionIndex].emoji === emoji) {
          message.reactions.splice(existingReactionIndex, 1);
        } else {
          message.reactions[existingReactionIndex].emoji = emoji;
        }
      } else {
        message.reactions.push({ userId, emoji });
      }

      await message.save();
      io.to(roomId).emit('message-reacted', message);
    } catch (err) {
      console.error('Error reacting to message:', err);
    }
  });

  socket.on('pin-message', async ({ messageId, roomId }) => {
    try {
      const room = await Room.findOneAndUpdate(
        { roomId },
        { $addToSet: { pinnedMessages: messageId } },
        { new: true }
      ).populate('pinnedMessages');
      
      if (room) {
        io.to(roomId).emit('message-pinned', room.pinnedMessages);
      }
    } catch (err) {
      console.error('Error pinning message:', err);
    }
  });
});

// REST API (Optional for fetching history)
app.get('/api/messages/:roomId', async (req, res) => {
  try {
    const messages = await Message.find({ roomId: req.params.roomId }).sort('timestamp');
    res.json(messages);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch messages' });
  }
});

// --- User Profile Routes ---

// Create or update user profile
app.post('/api/users/profile', async (req, res) => {
  try {
    const { uid, email, username, photoUrl, mobileNumber, website } = req.body;
    if (!uid) return res.status(400).json({ error: 'uid is required' });

    const updateData = { email, photoUrl, website };
    if (username) updateData.username = username;
    if (mobileNumber) updateData.mobileNumber = mobileNumber;

    const user = await User.findOneAndUpdate(
      { uid },
      { $set: updateData },
      { new: true, upsert: true }
    );
    res.json(user);
  } catch (err) {
    console.error('Error updating profile:', err);
    res.status(500).json({ error: 'Failed to update profile. Username or mobile might be taken.' });
  }
});

// Get current user profile
app.get('/api/users/me', async (req, res) => {
  try {
    const { uid } = req.query;
    if (!uid) return res.status(400).json({ error: 'uid is required' });
    
    const user = await User.findOne({ uid });
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json(user);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch user' });
  }
});

// Search users by username or mobile
app.get('/api/users/search', async (req, res) => {
  try {
    const { query } = req.query;
    if (!query) return res.json([]);

    const users = await User.find({
      $or: [
        { username: new RegExp(query, 'i') },
        { mobileNumber: new RegExp(query, 'i') }
      ]
    }).limit(10);
    res.json(users);
  } catch (err) {
    res.status(500).json({ error: 'Failed to search users' });
  }
});

// --- Twitter Features Routes ---

// Create a new tweet
app.post('/api/tweets', async (req, res) => {
  try {
    const { authorUid, text, photoUrl } = req.body;
    if (!authorUid || !text) return res.status(400).json({ error: 'authorUid and text are required' });

    const tweet = new Tweet({ authorUid, text, photoUrl });
    await tweet.save();
    
    res.status(201).json(tweet);
  } catch (err) {
    res.status(500).json({ error: 'Failed to create tweet' });
  }
});

// Get global timeline tweets
app.get('/api/tweets', async (req, res) => {
  try {
    const tweets = await Tweet.aggregate([
      { $sort: { createdAt: -1 } },
      { $limit: 50 },
      {
        $lookup: {
          from: 'users',
          localField: 'authorUid',
          foreignField: 'uid',
          as: 'author'
        }
      },
      {
        $unwind: { path: '$author', preserveNullAndEmptyArrays: true }
      }
    ]);
    res.json(tweets);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch tweets' });
  }
});

// Like / Unlike a tweet
app.post('/api/tweets/:id/like', async (req, res) => {
  try {
    const { uid } = req.body;
    if (!uid) return res.status(400).json({ error: 'uid is required' });

    const tweet = await Tweet.findById(req.params.id);
    if (!tweet) return res.status(404).json({ error: 'Tweet not found' });

    const index = tweet.likes.indexOf(uid);
    if (index === -1) {
      tweet.likes.push(uid);
    } else {
      tweet.likes.splice(index, 1);
    }
    await tweet.save();
    res.json(tweet);
  } catch (err) {
    res.status(500).json({ error: 'Failed to toggle like' });
  }
});

// Retweet / Un-retweet
app.post('/api/tweets/:id/retweet', async (req, res) => {
  try {
    const { uid } = req.body;
    if (!uid) return res.status(400).json({ error: 'uid is required' });

    const tweet = await Tweet.findById(req.params.id);
    if (!tweet) return res.status(404).json({ error: 'Tweet not found' });

    const index = tweet.retweets.indexOf(uid);
    if (index === -1) {
      tweet.retweets.push(uid);
    } else {
      tweet.retweets.splice(index, 1);
    }
    await tweet.save();
    res.json(tweet);
  } catch (err) {
    res.status(500).json({ error: 'Failed to toggle retweet' });
  }
});

// Reply to a tweet
app.post('/api/tweets/:id/reply', async (req, res) => {
  try {
    const { authorUid, text, photoUrl } = req.body;
    if (!authorUid || !text) return res.status(400).json({ error: 'authorUid and text are required' });

    const parentTweet = await Tweet.findById(req.params.id);
    if (!parentTweet) return res.status(404).json({ error: 'Parent tweet not found' });

    const replyTweet = new Tweet({ authorUid, text, photoUrl });
    await replyTweet.save();

    parentTweet.replies.push(replyTweet._id);
    await parentTweet.save();

    res.status(201).json(replyTweet);
  } catch (err) {
    res.status(500).json({ error: 'Failed to reply' });
  }
});

// Follow / Unfollow a user
app.post('/api/users/:targetUid/follow', async (req, res) => {
  try {
    const { currentUid } = req.body;
    const { targetUid } = req.params;
    if (!currentUid || !targetUid) return res.status(400).json({ error: 'currentUid and targetUid required' });

    const currentUser = await User.findOne({ uid: currentUid });
    const targetUser = await User.findOne({ uid: targetUid });

    if (!currentUser || !targetUser) return res.status(404).json({ error: 'User not found' });

    const isFollowing = currentUser.following.includes(targetUid);
    
    if (isFollowing) {
      // Unfollow
      currentUser.following = currentUser.following.filter(id => id !== targetUid);
      targetUser.followers = targetUser.followers.filter(id => id !== currentUid);
    } else {
      // Follow
      currentUser.following.push(targetUid);
      targetUser.followers.push(currentUid);
    }

    await currentUser.save();
    await targetUser.save();

    res.json({ following: currentUser.following });
  } catch (err) {
    res.status(500).json({ error: 'Failed to toggle follow' });
  }
});

// Get personalized timeline (tweets from people you follow)
app.get('/api/tweets/following', async (req, res) => {
  try {
    const { uid } = req.query;
    if (!uid) return res.status(400).json({ error: 'uid is required' });

    const user = await User.findOne({ uid });
    if (!user) return res.status(404).json({ error: 'User not found' });

    // Include the user's own tweets + people they follow
    const uidsToFetch = [...user.following, uid];

    const tweets = await Tweet.aggregate([
      { $match: { authorUid: { $in: uidsToFetch } } },
      { $sort: { createdAt: -1 } },
      { $limit: 50 },
      {
        $lookup: {
          from: 'users',
          localField: 'authorUid',
          foreignField: 'uid',
          as: 'author'
        }
      },
      {
        $unwind: { path: '$author', preserveNullAndEmptyArrays: true }
      }
    ]);
    res.json(tweets);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch following timeline' });
  }
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => {
  console.log(`Backend Server running on port ${PORT}`);
});
