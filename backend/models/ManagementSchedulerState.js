import mongoose from 'mongoose';
const schema=new mongoose.Schema({schedulerId:{type:String,unique:true,default:'management-tasks'},lastRun:Date,lastSuccess:Date,lastResult:{type:String,enum:['COMPLETED','FAILED'],default:null},lastError:{type:String,default:null},nextRun:Date},{timestamps:true});export default mongoose.model('ManagementSchedulerState',schema);
