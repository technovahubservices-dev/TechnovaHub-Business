import { getWorkspaceAccess } from '../services/workspaceAuthorization.js';
export async function requireActiveWorkspace(req,res,next){const access=await getWorkspaceAccess(req.user?.activeWorkspace,req.user?._id);if(!access)return res.status(403).json({error:'An active workspace membership is required.',code:'workspace_access_denied'});req.workspace=access;next();}
