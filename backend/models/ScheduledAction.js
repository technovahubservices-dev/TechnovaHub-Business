import mongoose from 'mongoose';
const schema=new mongoose.Schema({workspace:{type:mongoose.Schema.Types.ObjectId,ref:'Business',required:true,index:true},createdBy:{type:mongoose.Schema.Types.ObjectId,ref:'User',required:true},actionType:{type:String,enum:['CALENDAR_REMINDER','GOOGLE_POST_PUBLICATION'],required:true},resourceType:{type:String,required:true},resourceId:{type:String,required:true},operationVersion:{type:Number,default:1,required:true},scheduledAt:{type:Date,required:true},timezone:{type:String,required:true,maxlength:100},status:{type:String,enum:['SCHEDULED','QUEUED','RUNNING','COMPLETED','FAILED','CANCELLED'],default:'SCHEDULED',index:true},attempts:{type:Number,default:0},lastError:String,completedAt:Date,queueJobId:String},{timestamps:true});
schema.index({workspace:1,resourceType:1,resourceId:1,actionType:1},{unique:true});
schema.index({status:1,scheduledAt:1});
export default mongoose.model('ScheduledAction',schema);
