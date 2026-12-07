import { getWorkspaceAccess, hasLocationAccess } from '../services/workspaceAuthorization.js';
export async function requireActiveWorkspace(req,res,next){
  const access=await getWorkspaceAccess(req.user?.activeWorkspace,req.user?._id);
  if(!access)return res.status(403).json({error:'An active workspace membership is required.',code:'workspace_access_denied'});
  const locationId=req.params?.locationId||req.query?.locationId||req.body?.locationId;
  if(!hasLocationAccess(access,locationId))return res.status(403).json({error:'You do not have access to this Google location.',code:'location_access_denied'});
  req.workspace=access;next();
}
