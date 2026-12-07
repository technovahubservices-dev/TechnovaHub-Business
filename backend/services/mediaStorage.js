import {mkdir,writeFile,readFile,unlink} from 'node:fs/promises';
import path from 'node:path'; import crypto from 'node:crypto';
const root=()=>process.env.MEDIA_STORAGE_DIR?.trim();
const signingSecretError='MEDIA_SIGNING_SECRET must be configured with at least 32 characters in production.';
export function validateMediaSigningSecret(env=process.env){if(env.NODE_ENV==='production'&&(!env.MEDIA_SIGNING_SECRET||env.MEDIA_SIGNING_SECRET.length<32))throw new Error(signingSecretError);return true;}
export const storageConfigured=()=>Boolean(root()); const secret=()=>{if(process.env.NODE_ENV==='production')validateMediaSigningSecret();return process.env.MEDIA_SIGNING_SECRET||'development-only';}; const safe=(key)=>path.join(root()??'',key);
export async function putObject(key,buffer){if(!root())throw new Error('MEDIA_STORAGE_NOT_CONFIGURED');await mkdir(path.dirname(safe(key)),{recursive:true});await writeFile(safe(key),buffer,{flag:'wx'});}
export async function getObject(key){if(!root())throw new Error('MEDIA_STORAGE_NOT_CONFIGURED');return readFile(safe(key));} export async function deleteObject(key){if(!root())throw new Error('MEDIA_STORAGE_NOT_CONFIGURED');try{await unlink(safe(key));}catch(e){if(e.code!=='ENOENT')throw e;}}
export function signedUrl(key,seconds=300){if(!root())return null;const exp=Math.floor(Date.now()/1000)+Math.min(Math.max(seconds,30),900);const sig=crypto.createHmac('sha256',secret()).update(`${key}:${exp}`).digest('base64url');return `/api/media/file?key=${encodeURIComponent(key)}&expires=${exp}&signature=${sig}`;}
export function validSignature(key,expires,signature){if(!root()||!Number.isSafeInteger(Number(expires))||Number(expires)<Math.floor(Date.now()/1000))return false;const expected=crypto.createHmac('sha256',secret()).update(`${key}:${expires}`).digest('base64url');return expected===String(signature);}
