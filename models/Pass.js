const mongoose = require('mongoose');
const {randomInt, createHash, createHmac} = require('node:crypto');
const schema = new mongoose.Schema({
  test: {type: mongoose.ObjectId, ref:'Test', required:true, index:true},
  buyer: {type:mongoose.ObjectId,ref:'User',required:true},
  student: {type: mongoose.ObjectId, ref:'User'},
  digest: {type:String, required:true, unique:true, select:false},
  guesses:{type:[Date],select:false,default:undefined},
  completed:{type:Number,default:0},
  runId:String,
  history:[{correctCount:Number,totalQuestions:Number,submittedAt:Date,timeTakenSeconds:Number,expired:Boolean}],
  result: {correctCount:Number,totalQuestions:Number,submittedAt:Date,timeTakenSeconds:Number},
  suffix: String, price: Number, expiresAt: Date, redeemedAt: Date, startedAt: Date,
  state: {type:String, enum:['unused','active','used','revoked'], default:'unused'}
}, {timestamps:true});
schema.index({test:1,student:1},{unique:true,partialFilterExpression:{state:'active'}});
// A second key cannot grant more attempts for the same account and test.
schema.index({test:1,buyer:1},{unique:true,partialFilterExpression:{redeemedAt:{$exists:true}}});
// Only unclaimed keys expire. Redeemed passes hold the account's attempt history.
schema.index({expiresAt:1},{expireAfterSeconds:0,partialFilterExpression:{state:'unused'}});
schema.index({createdAt:1},{expireAfterSeconds:0,partialFilterExpression:{state:"revoked",student:null,redeemedAt:null}});
schema.statics.limit=3;
schema.statics.finishRun=async function(pass,result){
  const count=pass.completed+1;
  return this.updateOne({_id:pass._id,state:'active',runId:pass.runId,startedAt:pass.startedAt},
    {$inc:{completed:1},$unset:{runId:1,startedAt:1},$push:{history:result},
     $set:{state:count>=this.limit?'used':'active',...(result.expired?{}:{result})}});
};
schema.statics.hash = (code,test,buyer) => {
  const clean=code.replace(/[ -]/g,'').toUpperCase();
  if (/^\d{6}$/.test(clean)) {
    return createHmac('sha256',process.env.JWT_SECRET)
      .update(`access:v2:${test}:${buyer}:${clean}`).digest('hex');
  }
  // Existing long keys keep their original digest until claimed or expired.
  return createHash('sha256').update(clean).digest('hex');
};
schema.statics.issue = async function(test,buyers,days){
  const unique=new Set();
  while(unique.size<buyers.length)unique.add(String(randomInt(100000,1000000)));
  const codes=[...unique];
  await this.insertMany(codes.map((code,i)=>({buyer:buyers[i]._id,test:test._id,price:test.price,
    digest:this.hash(code,test._id,buyers[i]._id),suffix:code.slice(-2),
    expiresAt:new Date(Date.now()+days*86400000)})));
  return codes;
};
module.exports = mongoose.model('Pass',schema);
