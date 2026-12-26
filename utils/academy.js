const Moderator = require('../models/Moderator');
const Test = require('../models/Test');
const User = require('../models/User');
const Pass = require('../models/Pass');

async function settings(req, prior) {
  const {price=prior?.price || 0, whatsapp=prior?.whatsapp || ''} = req.body;
  const owner = req.actor.type==='admin'
    ? (req.body.owner === undefined ? prior?.owner : req.body.owner || null)
    : req.actor.decoded.moderatorId;
  if (!Number.isSafeInteger(price) || price<0 || typeof whatsapp!=='string' ||
      ((price || whatsapp) && !/^[1-9]\d{7,14}$/.test(whatsapp))) return null;
  if (owner && (typeof owner==='string' && !/^[a-f0-9]{24}$/i.test(owner) ||
      !await Moderator.exists({_id:owner}))) return null;
  return {price,whatsapp,owner:owner||null};
}

function register(router,auth,permit){
  router.get('/me',auth,(req,res)=>res.json({permissions:req.actor.permissions,name:req.actor.name}));
  const route='/tests/:testId/keys';
  router.get(route,auth,permit,async(req,res)=>{
    const test=req.params.testId;
    const rows=await Pass.find({test,$or:[
      {state:'unused',expiresAt:{$gt:new Date()}},
      {state:{$in:['active','used']}}
    ]}).populate('buyer','name email').populate('student','name').sort({createdAt:-1});
    res.set('Cache-Control','no-store').json(rows);
  });
  router.post(route,auth,permit,async(req,res)=>{
    const {emails,days=30}=req.body;
    if(!Array.isArray(emails)||emails.length<1||emails.length>500)
      return res.status(400).json({message:'Provide 1–500 buyer emails.'});
    const addresses=emails.map(x=>String(x).trim().toLowerCase());
    const buyers=await User.find({email:{$in:addresses},guest:{$ne:true}}).select('email');
    if(buyers.length!==addresses.length)
      return res.status(400).json({message:'Use unique registered student emails. Ask each buyer to register first.'});
    const ordered=addresses.map(email=>buyers.find(u=>u.email===email));
    const test=await Test.findById(req.params.testId);
    if(!test?.price ||
       !Number.isInteger(days)||days<1||days>365)
      return res.status(400).json({message:'Choose a paid test, 1–500 keys and 1–365 days.'});
    if(await Pass.exists({test:test._id,buyer:{$in:buyers.map(u=>u._id)},$or:[
      {redeemedAt:{$exists:true}},{state:'unused',expiresAt:{$gt:new Date()}}]}))
      return res.status(409).json({message:'A buyer already has a key for this test. Each account gets three attempts in total.'});
    res.set('Cache-Control','no-store').json({codes:await Pass.issue(test,ordered,days)});
  });
  router.delete(route+'/:key',auth,permit,async(req,res)=>{
    const match={_id:req.params.key,test:req.params.testId};
    const unused=await Pass.findOneAndDelete({...match,state:'unused'});
    // Keep the redeemed account lock so revocation can't reset the three-attempt cap.
    const row=unused || await Pass.findOneAndUpdate({...match,state:'active'},
      {$set:{state:'revoked'},$unset:{suffix:1,runId:1,startedAt:1}});
    if(!row)return res.status(409).json({message:'Key unavailable'});
    res.json({ok:true});
  });
}
module.exports={settings,register};
