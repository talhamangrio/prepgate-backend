const mongoose = require('mongoose');

const AnnouncementSchema = new mongoose.Schema({
  owner: {type:mongoose.Schema.Types.ObjectId, ref:'Moderator',default:null,index:true},
  title: { type: String, required: true },
  description: { type: String, required: true },
  emoji: { type: String, default: '📢' },
  createdAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('Announcement', AnnouncementSchema);