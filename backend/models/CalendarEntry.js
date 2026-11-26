import mongoose from 'mongoose';
const schema = new mongoose.Schema({workspace:{type:mongoose.Schema.Types.ObjectId,ref:'Business',required:true,index:true},draft:{type:mongoose.Schema.Types.ObjectId,ref:'ContentDraft'},title:{type:String,required:true,trim:true,maxlength:100},startsAt:{type:Date,required:true},endsAt:Date,status:{type:String,enum:['PLANNED','PUBLISHED','CANCELLED'],default:'PLANNED'},createdBy:{type:mongoose.Schema.Types.ObjectId,ref:'User',required:true},updatedBy:{type:mongoose.Schema.Types.ObjectId,ref:'User',required:true}},{timestamps:true});
schema.index({workspace:1,startsAt:1});
export default mongoose.model('CalendarEntry',schema);
