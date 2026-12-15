import mongoose from 'mongoose';
const schema=new mongoose.Schema({workspace:{type:mongoose.Schema.Types.ObjectId,ref:'Business',required:true,index:true},uploadedBy:{type:mongoose.Schema.Types.ObjectId,ref:'User',required:true},originalFilename:{type:String,required:true,maxlength:255},objectKey:{type:String,required:true,unique:true},mimeType:{type:String,enum:['image/jpeg','image/png','image/webp'],required:true},size:{type:Number,required:true,max:5*1024*1024},width:Number,height:Number,status:{type:String,enum:['uploading','ready','failed','deleted'],default:'ready'}},{timestamps:true});
schema.index({workspace:1,createdAt:-1});
export default mongoose.model('MediaAsset',schema);
