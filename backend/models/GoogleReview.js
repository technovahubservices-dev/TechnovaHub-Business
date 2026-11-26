import mongoose from 'mongoose';
const schema=new mongoose.Schema({workspace:{type:mongoose.Schema.Types.ObjectId,ref:'Business',required:true},googleConnection:{type:mongoose.Schema.Types.ObjectId,ref:'GoogleConnection',required:true},accountId:{type:String,required:true},locationId:{type:String,required:true},reviewId:{type:String,required:true},reviewerName:String,rating:Number,reviewText:String,createTime:Date,updateTime:Date,reply:{comment:String,updateTime:Date,state:String},firstSeenAt:{type:Date,default:Date.now},lastSyncedAt:Date},{timestamps:true});
schema.index({workspace:1,accountId:1,locationId:1,reviewId:1},{unique:true}); schema.index({workspace:1,locationId:1,updateTime:-1});
export default mongoose.model('GoogleReview',schema);
