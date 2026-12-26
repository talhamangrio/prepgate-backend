const mongoose = require('mongoose');
const {createHash} = require('node:crypto');
const Test = require('../models/Test');
const Moderator = require('../models/Moderator');

const cutoff = new Date('2026-12-26T02:06:00Z');
const id = 'legacy-test-ownership-20261226';
const fingerprint = '0b4f05f1b2fda0bf507b302cacf6ecb21566e4bf0549103e4a8313eba6ab10ba';

async function migrate() {
  const receipts = mongoose.connection.collection('migration_receipts');
  const done = await receipts.findOne({_id:id});
  if (done) return done.version;
  return mongoose.connection.transaction(async session => {
    const moderators = await Moderator.find({createdAt:{$lt:cutoff}})
      .select('name active permissions.tests').session(session).lean();
    const matches = moderators.filter(m => {
      const normalized = m.name.toLowerCase().replace(/[\s._-]/g,'');
      return createHash('sha256').update(normalized).digest('hex') === fingerprint;
    });
    if (matches.length !== 1) return 'pending';
    const target = matches[0];
    if (!target.active || !target.permissions?.tests) return 'inactive';
    const filter = {owner:null,createdAt:{$lt:cutoff}};
    const ids = await Test.distinct('_id',filter).session(session);
    const changed = await Test.updateMany({...filter,_id:{$in:ids}},{$set:{owner:target._id}},{session});
    const verified = await Test.countDocuments({_id:{$in:ids},owner:target._id}).session(session);
    if (verified !== ids.length || changed.modifiedCount !== ids.length) throw Error('Ownership verification failed');
    const version = ids.length ? 'v2' : 'current';
    await receipts.insertOne({_id:id,version,tests:ids,owner:target._id,completedAt:new Date()},{session});
    return version;
  });
}
module.exports = migrate;
