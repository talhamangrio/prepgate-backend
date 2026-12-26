const express = require('express');
const router = express.Router();
const User = require('../models/User');
const Attempt = require('../models/Attempt');
const Question = require('../models/Question');
const Session = require('../models/Session');
const Test = require('../models/Test');
const Announcement = require('../models/Announcement');
const autoGoLive = require('../utils/autoGoLive');
const jwt = require('jsonwebtoken');

// Auth middleware
const Pass = require('../models/Pass');
const auth = async (req, res, next) => {
  const token = req.header('Authorization')?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ message: 'No token' });
  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    if(!req.user.id || !await User.exists({_id:req.user.id}))return res.status(401).json({message:'Student session required'});
    next();
  } catch {
    res.status(401).json({ message: 'Invalid token' });
  }
};

// ---------------------------------------------------------------
// Tests (public — students need to see the list to pick one)
// ---------------------------------------------------------------

// List all active tests. Optional ?subject=Math filter.
//
// First, lazily auto-flip any 'coming_soon' test whose scheduledAt is
// in the past to 'live'. The flip is persisted (see utils/autoGoLive.js)
// so it only runs once per test, and is safe to call on every read.
router.get('/tests', async (req, res) => {
  try {
    await autoGoLive();
    const filter = { active: true };
    if (req.query.subject) filter.subject = req.query.subject;
    const tests = await Test.find(filter)
      .select('-__v -owner')
      .sort({ subject: 1, createdAt: 1 });
    res.json(tests);
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// Get one test (for the test-detail page)
//
// Auto-flip first so a student who opens the test-detail page exactly
// at the scheduled time sees the test as 'live' without a page reload.
router.get('/tests/:testId', async (req, res) => {
  try {
    await autoGoLive();
    const test = await Test.findById(req.params.testId).select('-__v -owner');
    if (!test?.active) return res.status(404).json({ message: 'Test not found' });
    res.json(test);
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// Get questions for a test (auth required — students only)
async function expireAttempt(test,student){
  const before=new Date(Date.now()-(test.durationSec+60)*1000);
  const stale=await Pass.findOne({test:test._id,student,state:'active',startedAt:{$lt:before}});
  if(stale)await Pass.finishRun(stale,{expired:true,submittedAt:new Date()});
}
router.get('/tests/:testId/access',auth,async(req,res)=>{
  const test=await Test.findById(req.params.testId);
  if(!test?.active)return res.status(404).json({message:'Test unavailable'});
  await expireAttempt(test,req.user.id);
  const pass=await Pass.findOne({test:test._id,student:req.user.id});
  res.json({unlocked:pass?.state==='active',state:pass?.state,limit:Pass.limit,
    remaining:pass?.state==='active'?Pass.limit-pass.completed:0,inProgress:!!pass?.startedAt});
});
router.post('/tests/:testId/redeem',auth,async(req,res)=>{
  if(req.user.guest)return res.status(403).json({message:'Sign in to keep your purchase.'});
  const test=await Test.findOne({_id:req.params.testId,active:true,status:'live',price:{$gt:0}});
  if(!test)return res.status(404).json({message:'Paid test unavailable'});
  try {
    await expireAttempt(test,req.user.id);
    const now=new Date();
    const eligible={test:test._id,buyer:req.user.id,state:'unused',expiresAt:{$gt:now}};
    // Reserve one of five checks in a rolling 15-minute window, across server instances.
    const candidate=await Pass.findOneAndUpdate({...eligible,$or:[
      {'guesses.4':{$exists:false}},{'guesses.0':{$lte:new Date(now.getTime()-900000)}}
    ]},{$push:{guesses:{$each:[now],$slice:-5}}});
    if(!candidate && await Pass.exists(eligible))
      return res.status(429).json({message:'Too many code checks. Try again in 15 minutes.'});
    const pass=candidate && await Pass.findOneAndUpdate({...eligible,_id:candidate._id,
      digest:Pass.hash(String(req.body.code||''),test._id,req.user.id)},
      {$set:{student:req.user.id,state:'active',redeemedAt:new Date()},$unset:{guesses:1}});
    if(!pass)return res.status(400).json({message:'Check the purchase account, key and expiry date.'});
    res.json({unlocked:true});
  }catch(err){
    if(err.code===11000)return res.status(409).json({message:'You already have access.'});
    throw err;
  }
});

async function guard(req,res,next){
  const id=req.params.testId||req.body?.testId;
  if(typeof id!=='string'||!/^[a-f0-9]{24}$/i.test(id))return res.status(400).json({message:'Invalid test'});
  const test=await Test.findOne({_id:id,active:true,status:'live'});
  if(!test)return res.status(404).json({message:'Test unavailable'});
  req.exam=test;
  if(!test.price)return next();
  const match={test:id,student:req.user.id,state:'active'};
  await expireAttempt(test,req.user.id);
  req.pass=await Pass.findOne(match);
  if(!req.pass)return res.status(403).json({message:'No paid attempts available.'});
  if(req.method==='DELETE')return res.status(403).json({message:'Paid attempts cannot be reset.'});
  if(req.method==='POST' && (!req.pass.runId||req.body.runId!==req.pass.runId))
    return res.status(409).json({message:'This attempt has ended. Reopen the test.'});
  next();
}
router.get('/tests/:testId/questions', auth, guard, async (req, res) => {
  try {
    const test = req.exam;
    if (!test?.active) return res.status(404).json({ message: 'Test not found' });

    // Strip the `correct` field before sending to the client.
    const questions = await Question.find({ test: test._id })
      .sort({ order: 1, _id: 1 })
      .select('-correct -explanation');
    if(!questions.length)return res.status(409).json({message:'No questions published yet.'});
    if(req.pass && !req.pass.startedAt){
      // Concurrent opens resume the same clock. A stale page cannot advance the counter.
      const match={_id:req.pass._id,state:'active',completed:req.pass.completed};
      await Pass.updateOne({...match,startedAt:null},{startedAt:new Date(),runId:require('node:crypto').randomUUID()});
      req.pass=await Pass.findOne(match);
      if(!req.pass)return res.status(409).json({message:'Reopen the test to check remaining attempts.'});
    }
    const seconds=req.pass ? Math.max(0,test.durationSec-Math.floor((Date.now()-req.pass.startedAt)/1000)) : undefined;
    res.json({ test, questions, seconds,runId:req.pass?.runId });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// ---------------------------------------------------------------
// Per-test ranking (public)
// ---------------------------------------------------------------

// Get ranking for a specific test.
// Sort: correctCount desc, timeTakenSeconds asc (nulls last), submittedAt asc.
//
// If the test has `showRanking: false`, students get 403 with
// `{ message, hidden: true }`. The admin rankings.csv download in
// routes/admin.js is NOT affected — admins always see rankings.
router.get('/tests/:testId/ranking', async (req, res) => {
  try {
    const test = await Test.findById(req.params.testId).select('name subject totalQuestions showRanking active');
    if (!test?.active) return res.status(404).json({ message: 'Test not found' });
    if (test.showRanking === false) {
      return res.status(403).json({
        message: 'Ranking is hidden for this test.',
        hidden: true
      });
    }

    const attempts = await Attempt.find({ test: test._id })
      .populate('user', 'name')
      .sort({ correctCount: -1, timeTakenSeconds: 1, submittedAt: 1 });

    const ranking = attempts.map((a, idx) => ({
      rank: idx + 1,
      userId: a.user?._id,
      name: a.user?.name || 'Unknown',
      correctCount: a.correctCount,
      totalQuestions: a.totalQuestions || test.totalQuestions || 0,
      timeTakenSeconds: a.timeTakenSeconds,
      submittedAt: a.submittedAt || a.completedAt
    }));

    res.json({ test, ranking });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// ---------------------------------------------------------------
// Exam session (auto-save / resume)
// ---------------------------------------------------------------

// Save exam session (auto-save)
router.post('/session/save', auth, guard, async (req, res) => {
  try {
    const { testId, currentIndex, answers, remainingTime, startedAt } = req.body;
    if (!testId) return res.status(400).json({ message: 'testId required' });

    let session = await Session.findOne({ pass:req.pass?._id||null,runId:req.pass?.runId||null, user: req.user.id, test: testId, completed: false });
    if (session) {
      session.currentIndex = currentIndex;
      session.answers = answers;
      session.remainingTime = remainingTime;
      if (startedAt) session.startedAt = startedAt;
      session.updatedAt = Date.now();
    } else {
      session = new Session({
        pass:req.pass?._id||null,runId:req.pass?.runId||null,
        user: req.user.id,
        test: testId,
        currentIndex,
        answers,
        remainingTime,
        startedAt: startedAt || Date.now()
      });
    }
    await session.save();
    res.json({ message: 'Session saved' });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// Get resume session
router.get('/session/:testId', auth, guard, async (req, res) => {
  try {
    const session = await Session.findOne({
      pass:req.pass?._id||null,runId:req.pass?.runId||null,
      user: req.user.id,
      test: req.params.testId,
      completed: false
    });
    if(session && req.pass?.startedAt)session.remainingTime=Math.max(0,req.exam.durationSec-Math.floor((Date.now()-req.pass.startedAt)/1000));
    res.json(session || null);
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// Delete session (restart)
router.delete('/session/:testId', auth, guard, async (req, res) => {
  try {
    await Session.deleteOne({
      user: req.user.id,
      test: req.params.testId,
      completed: false
    });
    res.json({ message: 'Session cleared' });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// ---------------------------------------------------------------
// Submit exam
// ---------------------------------------------------------------

router.post('/submit', auth, guard, async (req, res) => {
  try {
    const { testId, answers } = req.body;
    const startedAt=req.pass?.startedAt||req.body.startedAt;
    if (!testId) return res.status(400).json({ message: 'testId required' });
    if (!answers || typeof answers !== 'object') {
      return res.status(400).json({ message: 'answers object required' });
    }

    const test = req.exam;
    if (!test?.active) return res.status(404).json({ message: 'Test not found' });

    const user = await User.findById(req.user.id);

    // Pull all questions for this test (need the correct answers)
    const questions = await Question.find({ test: test._id }).sort({ order: 1, _id: 1 });

    // Score: 1 mark per correct answer. No negative marking, no speed bonus.
    let correctCount = 0;
    questions.forEach(q => {
      const userAnswer = answers[q._id.toString()];
      if (userAnswer && userAnswer === q.correct) correctCount++;
    });

    const totalQuestions = questions.length;
    const percentage = totalQuestions > 0
      ? Math.round((correctCount / totalQuestions) * 100)
      : 0;

    // Time tracking
    const submittedAt = new Date();
    let timeTakenSeconds = null;
    if (startedAt) {
      const start = new Date(startedAt);
      if (!isNaN(start.getTime())) {
        timeTakenSeconds = Math.max(0, Math.round((submittedAt - start) / 1000));
      }
    }

    // -----------------------------------------------------------------
    // Best-score-only policy (one Attempt per user+test):
    //
    // The user's intent: "if a student gives the test twice and gets
    // better marks than the first attempt, remove the old record and
    // show the top score. If they attempt thrice, show only the highest
    // score."
    //
    // Rule: keep ONLY the best attempt per (user, test). Replace the
    // stored attempt only when the new submission is strictly better.
    // Tie-breaker: equal score but faster time also wins (so the
    // ranking's secondary sort by timeTakenSeconds asc stays honest).
    // Otherwise discard the new submission and return the existing best.
    // -----------------------------------------------------------------

    if(req.pass){
      if(!req.pass.startedAt || !totalQuestions)return res.status(409).json({message:'Open your test first.'});
      const claimed=await Pass.finishRun(req.pass,{correctCount,totalQuestions,submittedAt,timeTakenSeconds});
      if(!claimed.modifiedCount)return res.status(409).json({message:'Already submitted or revoked.'});
    }
    const existing = await Attempt.find({ user: user._id, test: test._id })
      .sort({ correctCount: -1, timeTakenSeconds: 1, submittedAt: 1 });

    const best = existing[0];
    let attempt;          // the Attempt doc we treat as "the" attempt for this user+test
    let isNewBest = true; // did this submission become the stored best?

    if (best) {
      const newIsHigher = correctCount > best.correctCount;
      const newEqualFaster =
        correctCount === best.correctCount &&
        (best.timeTakenSeconds == null ||
          (timeTakenSeconds != null && timeTakenSeconds < best.timeTakenSeconds));

      if (newIsHigher || newEqualFaster) {
        // New submission wins — delete ALL previous attempts for this
        // (user, test), then save the new one as the sole record.
        await Attempt.deleteMany({ user: user._id, test: test._id });
        attempt = new Attempt({
          user: user._id,
          test: test._id,
          subject: test.subject,
          correctCount,
          totalQuestions,
          startedAt: startedAt || null,
          submittedAt,
          timeTakenSeconds,
          score: correctCount,        // back-compat
          percentage,
          completedAt: submittedAt    // back-compat
        });
        await attempt.save();
        isNewBest = true;
      } else {
        // New submission is not better — discard it, keep the existing best.
        // We still return the result of THIS submission to the candidate
        // (so they see what they just got), but flag it so the client can
        // show a "your previous best was higher" hint if it wants to.
        attempt = best;
        isNewBest = false;
      }
    } else {
      // First attempt for this (user, test) — just save it.
      attempt = new Attempt({
        user: user._id,
        test: test._id,
        subject: test.subject,
        correctCount,
        totalQuestions,
        startedAt: startedAt || null,
        submittedAt,
        timeTakenSeconds,
        score: correctCount,        // back-compat
        percentage,
        completedAt: submittedAt    // back-compat
      });
      await attempt.save();
      isNewBest = true;
    }

    // Mark any in-progress session complete
    await Session.updateOne(
      { user: req.user.id, test: test._id, runId:req.pass?.runId||null, completed: false },
      { completed: true }
    );

    res.json({
      test: { _id: test._id, name: test.name, subject: test.subject },
      correctCount,
      totalQuestions,
      percentage,
      timeTakenSeconds,
      attemptsLeft:req.pass?Pass.limit-req.pass.completed-1:undefined,
      attemptId: attempt._id,
      // isNewBest=true  → this submission was saved as the user's best
      // isNewBest=false → this submission was discarded; the user's stored
      //                   best is the previous one (returned for display)
      isNewBest,
      // Always return the user's stored best so the client can show both
      // "what you got this attempt" and "your best so far"
      bestCorrectCount: attempt.correctCount,
      bestTimeTakenSeconds: attempt.timeTakenSeconds,
      bestSubmittedAt: attempt.submittedAt
    });
  } catch (err) {
    console.error('Submit error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// ---------------------------------------------------------------
// Profile
// ---------------------------------------------------------------

router.get('/profile', auth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select('-password');
    const attempts = await Attempt.find({ user: req.user.id })
      .populate('test', 'name subject')
      .sort({ submittedAt: -1, completedAt: -1 });
    res.json({ user, attempts });
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

// ---------------------------------------------------------------
// Announcements (unchanged from before)
// ---------------------------------------------------------------

router.get('/announcements', async (req, res) => {
  try {
    const announcements = await Announcement.find().sort({ createdAt: -1 });
    res.json(announcements);
  } catch (err) {
    res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;
