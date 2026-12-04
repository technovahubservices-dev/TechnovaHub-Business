import mongoose from 'mongoose';
import ContentDraft from '../models/ContentDraft.js';
import { resolveGooglePostScope } from '../services/googlePostScope.js';
export function createGooglePostDraftGetController(){return async(req,res)=>{if(!mongoose.isObjectIdOrHexString(req.params.id))return res.status(400).json({error:'Invalid draft ID.'});const d=await ContentDraft.findOne({_id:req.params.id,workspace:req.tenant.businessId}).lean();if(!d)return res.status(404).json({error:'Draft not found.'});const target=await resolveGooglePostScope({workspace:req.tenant.businessId,googleConnection:d.googleConnection,accountId:d.accountId,locationId:d.locationId});return target?res.json({draft:d}):res.status(403).json({error:'The draft location is no longer linked.'});};}
