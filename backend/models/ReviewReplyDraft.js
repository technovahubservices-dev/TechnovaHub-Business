import mongoose from 'mongoose';
const schema=new mongoose.Schema({workspace:{type:mongoose.Schema.Types.ObjectId,ref:'Business',required:true,index:true},googleConnection:{type:mongoose.Schema.Types.ObjectId,ref:'GoogleConnection',required:true},accountId:{type:String,required:true},locationId:{type:String,required:true},reviewId:{type:String,required:true},reviewerName:String,rating:Number,reviewText:String,generatedReply:String,editedReply:String,status:{type:String,enum:['PENDING','GENERATED','APPROVED','PUBLISHED','REJECTED','FAILED'],default:'PENDING',index:true},aiModel:String,createdBy:{type:mongoose.Schema.Types.ObjectId,ref:'User',required:true},approvedBy:{type:mongoose.Schema.Types.ObjectId,ref:'User'},approvedAt:Date,publishingBy:{type:mongoose.Schema.Types.ObjectId,ref:'User'},publishingStartedAt:Date,publishedAt:Date,failureCode:String,providerResult:String},{timestamps:true});
schema.index({workspace:1,locationId:1,reviewId:1,status:1});
// Only new generation writes carry this key. Existing drafts can contain legacy duplicates.
schema.add({ generationKey: String });
schema.index({ generationKey: 1 }, { unique: true, partialFilterExpression: { generationKey: { $exists: true } } });
export default mongoose.model('ReviewReplyDraft',schema);

