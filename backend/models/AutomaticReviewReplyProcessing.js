import mongoose from 'mongoose';
const schema = new mongoose.Schema({ workspace:{type:mongoose.Schema.Types.ObjectId,ref:'Business',required:true}, accountId:{type:String,required:true}, locationId:{type:String,required:true}, reviewId:{type:String,required:true}, mode:{type:String,enum:['DISABLED','DRY_RUN'],required:true}, status:{type:String,enum:['SKIPPED_INELIGIBLE','SKIPPED_DUPLICATE','GENERATED','GENERATION_FAILED'],required:true}, reasonCode:String, draft:{type:mongoose.Schema.Types.ObjectId,ref:'ReviewReplyDraft'}, createdAt:{type:Date,default:Date.now}, updatedAt:{type:Date,default:Date.now} });
schema.index({workspace:1,accountId:1,locationId:1,reviewId:1,status:1});
export default mongoose.model('AutomaticReviewReplyProcessing', schema);
