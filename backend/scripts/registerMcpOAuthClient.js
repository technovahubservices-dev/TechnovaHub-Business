import 'dotenv/config';
import mongoose from 'mongoose';
import OAuthClient from '../models/OAuthClient.js';

const uri = String(process.env.MONGODB_URI || '').trim();
const clientId = String(process.env.MCP_OAUTH_CLIENT_ID || '').trim();
const name = String(process.env.MCP_OAUTH_CLIENT_NAME || 'ChatGPT GMBOT Image Transfer').trim();
const redirectUris = String(process.env.MCP_OAUTH_REDIRECT_URIS || '').split(',').map((value) => value.trim()).filter(Boolean);

if (!uri || !clientId || !redirectUris.length) throw new Error('Set MONGODB_URI, MCP_OAUTH_CLIENT_ID and MCP_OAUTH_REDIRECT_URIS before running this one-time registration script.');
if (redirectUris.some((value) => !/^https:\/\//i.test(value))) throw new Error('Every MCP OAuth redirect URI must be an exact HTTPS URI.');

await mongoose.connect(uri);
try {
  await OAuthClient.updateOne({ clientId }, { $set: { name, redirectUris, allowedScopes: ['gmbot:media.upload'], active: true } }, { upsert: true });
  console.log(`Registered MCP OAuth client ${clientId} with ${redirectUris.length} exact redirect URI(s).`);
} finally {
  await mongoose.disconnect();
}
