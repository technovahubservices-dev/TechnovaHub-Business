import mongoose from 'mongoose';
const schema=new mongoose.Schema({workspace:{type:mongoose.Schema.Types.ObjectId,ref:'Business',required:true,index:true},url:{type:String,required:true},status:{type:String,enum:['COMPLETED','FAILED'],required:true},findings:[{code:String,severity:{type:String,enum:['INFO','WARNING','ERROR']},message:String}],recommendations:[String],checkedAt:{type:Date,default:Date.now},error:String},{timestamps:true});
schema.index({workspace:1,createdAt:-1});export default mongoose.model('SeoAudit',schema);
