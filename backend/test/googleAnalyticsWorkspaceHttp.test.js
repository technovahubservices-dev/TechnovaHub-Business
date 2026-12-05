import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import mongoose from 'mongoose';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { signAccessToken } from '../config/jwt.js';
import User from '../models/User.js';
import Business from '../models/Business.js';
import WorkspaceMembership from '../models/WorkspaceMembership.js';
import GoogleConnection from '../models/GoogleConnection.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import GooglePostAutomationSettings from '../models/GooglePostAutomationSettings.js';
import createGoogleRoutes from '../routes/googleRoutes.js';
import { encryptToken } from '../utils/tokenEncryption.js';

test('workspace-aware Analytics HTTP routes select exact connections and isolate workspaces', async (t) => {
  const oldReady = mongoose.connection.readyState; mongoose.connection.readyState = 1; t.after(() => { mongoose.connection.readyState = oldReady; });
  const key = randomBytes(32); const jwtConfig = { secret: randomBytes(32), expiresIn: 300 };
  const ids = ['507f1f77bcf86cd799439051','507f1f77bcf86cd799439052','507f1f77bcf86cd799439053','507f1f77bcf86cd799439054','507f1f77bcf86cd799439055','507f1f77bcf86cd799439056','507f1f77bcf86cd799439057'].map((id) => new mongoose.Types.ObjectId(id));
  const [aUser,bUser,aWs,bWs,aConn,bConn,bOther] = ids;
  const users = [{ _id:aUser, activeWorkspace:aWs, isActive:true }, { _id:bUser, activeWorkspace:bWs, isActive:true }];
  const makeConnection = (id,user,workspace,access,expires=Date.now()+3600000) => ({ _id:id,user,workspace,credentials:{ access:encryptToken(access,key,`google:${user}:access`), refresh:encryptToken(`refresh-${access}`,key,`google:${user}:refresh`), expiresAt:new Date(expires) } });
  const connections = [makeConnection(aConn,aUser,aWs,'analytics-a'),makeConnection(bConn,aUser,aWs,'analytics-b'),makeConnection(bOther,bUser,bWs,'analytics-other')];
  const memberships = new Set([`${aWs}:${aUser}`,`${bWs}:${bUser}`]); const links = new Map([[`${aWs}:100`,aConn],[`${aWs}:101`,bConn],[`${bWs}:200`,bOther]]);
  const chain = (value) => { const q={select:()=>q,sort:()=>q,lean:()=>q,setOptions:()=>q,then:(resolve,reject)=>Promise.resolve(value).then(resolve,reject)}; return q; };
  t.mock.method(User.collection,'findOne',async ({_id}) => users.find((u)=>u._id.equals(_id)) ?? null);
  t.mock.method(Business,'findById',(id)=>chain(users.some((u)=>String(u.activeWorkspace)===String(id))?{_id:id,owner:users.find((u)=>String(u.activeWorkspace)===String(id))._id}:null));
  t.mock.method(Business,'exists',async ({_id,owner})=>String(_id)===String(aWs)&&String(owner)===String(aUser));
  t.mock.method(WorkspaceMembership,'exists',async ({workspace,user})=>memberships.has(`${workspace}:${user}`));
  t.mock.method(GoogleConnection,'find',(filter)=>chain(connections.filter((c)=>(!filter._id||String(c._id)===String(filter._id))&&(!filter.workspace||String(c.workspace)===String(filter.workspace)))));
  t.mock.method(GoogleConnection,'findOne',(filter)=>chain(connections.find((c)=>(!filter._id||String(c._id)===String(filter._id))&&(!filter.user||String(c.user)===String(filter.user))&&(!filter.workspace||String(c.workspace)===String(filter.workspace)))));
  t.mock.method(GoogleConnection,'findOneAndUpdate',(filter,update)=>{const row=connections.find((c)=>String(c._id)===String(filter._id)|| (String(c.user)===String(filter.user)&&String(c.workspace)===String(filter.workspace)));if(row)Object.assign(row,update.$set??{});return chain(row);});
  t.mock.method(GoogleConnection,'updateOne',async(filter,update)=>{const row=connections.find((c)=>String(c._id)===String(filter._id));if(row)Object.assign(row,update.$set??{});return {matchedCount:row?1:0};});
  t.mock.method(GoogleLocationLink,'findOne',(filter)=>{const id=String(filter.locationResource).split('/').at(-1);const c=links.get(`${filter.workspace}:${id}`);return chain(c?{googleConnection:c}:null);});
  t.mock.method(GoogleConnection,'exists',async({ _id,workspace })=>connections.some((c)=>String(c._id)===String(_id)&&String(c.workspace)===String(workspace)));
  t.mock.method(GooglePostPublicationOperation,'aggregate',async()=>[]);
  t.mock.method(GooglePostAutomationSettings,'findOne',()=>chain({ timezone: 'Asia/Kolkata' }));
  const calls=[]; const performance={
    multi:async(token,location,metrics)=>{calls.push(['multi',token,location]);return {multiDailyMetricTimeSeries:[{dailyMetric:metrics[0],timeSeries:{datedValues:[{date:{year:2026,month:11,day:1},value:{value:7}}]}}]};},
    series:async(token,location,metric)=>{calls.push(['series',token]);return {timeSeries:{datedValues:[{date:{year:2026,month:11,day:1},value:{value:3}}]}};},
    keywords:async(token,location,start,end,page)=>{calls.push(['keywords',token]);return {searchKeywordsCounts:[{searchKeyword:'coffee',insightsValue:{value:4}}],nextPageToken:null};},
  };
  let refreshFail=false; const refresh=async(token)=>{if(refreshFail)throw {response:{data:{error:'invalid_grant'}}};calls.push(['refresh',token]);return {access_token:'analytics-a-refreshed',expiry_date:Date.now()+3600000};};
  const app=express();app.use(express.json());app.use('/api/google',createGoogleRoutes(jwtConfig,{encryptionKey:key},{refresh},undefined,undefined,undefined,undefined,performance));
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>new Promise((resolve)=>server.close(resolve)));
  const request=(user,workspace,location,connectionId,path,extra='')=>fetch(`http://127.0.0.1:${server.address().port}/api/google/analytics/${path}?businessId=${workspace}&accountId=100&locationId=${location}&connectionId=${connectionId??''}&startDate=2026-11-01&endDate=2026-11-02${extra}`,{headers:{Authorization:`Bearer ${signAccessToken(user,jwtConfig)}`}});
  for (const path of ['overview','timeseries','search-keywords']) { const response=await request(aUser,aWs,path==='search-keywords'?'100':'100',aConn,path,path==='timeseries'?'&metric=WEBSITE_CLICKS':''); assert.equal(response.status,200); const body=await response.text(); assert.doesNotMatch(body,/analytics-a|refresh-|access_token|client_secret/); }
  assert.equal(calls.some((c)=>c[1]==='analytics-a'),true);
  assert.equal((await request(aUser,aWs,'101',bConn,'overview')).status,200); assert.equal(calls.at(-1)[1],'analytics-b');
  assert.equal((await request(bUser,bWs,'200',bOther,'overview')).status,200); assert.equal(calls.at(-1)[1],'analytics-other');
  assert.equal((await request(aUser,aWs,'200',bOther,'overview')).status,404); assert.equal((await request(aUser,aWs,'100','', 'overview')).status,409); assert.equal((await request(aUser,aWs,'101',aConn,'overview')).status,409);
  connections[0].credentials.expiresAt=new Date(Date.now()-1000); assert.equal((await request(aUser,aWs,'100',aConn,'timeseries','&metric=WEBSITE_CLICKS')).status,200); assert.equal(calls.at(-1)[1],'analytics-a-refreshed'); assert.equal(connections[1].credentials.access.includes('analytics-b'),false);
  refreshFail=true;connections[0].credentials.expiresAt=new Date(Date.now()-1000);assert.equal((await request(aUser,aWs,'100',aConn,'overview')).status,409);
  memberships.delete(`${aWs}:${aUser}`);assert.equal((await request(aUser,aWs,'100',aConn,'overview')).status,403);memberships.add(`${aWs}:${aUser}`);connections[0].credentials=undefined;assert.equal((await request(aUser,aWs,'100',aConn,'overview')).status,409);connections[0].credentials={access:'x',refresh:'x',expiresAt:new Date(Date.now()+3600000)};connections[0].reconnectRequired=true;assert.equal((await request(aUser,aWs,'100',aConn,'overview')).status,409);
  assert.equal((await request(aUser,aWs,'100',aConn,'overview','&startDate=invalid')).status,400);
});
