import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../config/db.js';
import GoogleReview from '../models/GoogleReview.js';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });

const reviewId = 'AbFvOqm5oDn0XizXQtKwBwHbRdiB9nHiyAqZ7mFTCI78C4GhUxCb74nOYPdphEMWfNzUA2zbOOfBQQ';

let connectionAttempted = false;
const connectTimeoutMs = 15_000;
const timeout = (ms) => new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('connection_timeout'), { code: 'mongo_connection_timeout' })), ms));

async function collectionsFor(database) {
  const db = mongoose.connection.getClient().db(database);
  const collections = await db.listCollections({}, { nameOnly: true }).toArray();
  const result = [];
  for (const { name } of collections) {
    const entry = { name };
    if (database === 'technovahub_business' || /review/i.test(name)) {
      entry.documentCount = await db.collection(name).countDocuments();
    }
    result.push(entry);
  }
  return result;
}

try {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not configured.');
  connectionAttempted = true;
  await Promise.race([connectDatabase(process.env.MONGODB_URI), timeout(connectTimeoutMs)]);

  const inventory = { databases: [], databaseListingError: null, currentDatabase: mongoose.connection.name };
  let databaseNames = [];
  try {
    const listed = await mongoose.connection.db.admin().listDatabases({ nameOnly: true });
    databaseNames = (listed.databases ?? []).map(({ name }) => name).filter(Boolean);
  } catch (error) {
    inventory.databaseListingError = { name: error?.name, code: error?.code ?? 'database_listing_denied' };
  }
  const names = [...new Set([...databaseNames, mongoose.connection.name, 'technovahub_business'])];
  for (const name of names) {
    try {
      inventory.databases.push({ name, collections: await collectionsFor(name) });
    } catch (error) {
      inventory.databases.push({ name, error: { name: error?.name, code: error?.code ?? 'collection_listing_failed' } });
    }
  }

  const diagnostics = {
    mongodbUriPresent: Boolean(process.env.MONGODB_URI),
    readyState: mongoose.connection.readyState,
    databaseName: mongoose.connection.name,
    collectionName: GoogleReview.collection.name,
    documentCount: await GoogleReview.countDocuments(),
  };

  const review = await GoogleReview.findOne({ reviewId })
    .select('_id reviewerName reviewText workspace reviewId')
    .lean();

  if (!review) {
    console.log(JSON.stringify({ inventory, review: null }));
  } else {
    console.log(JSON.stringify({ inventory, review: {
        _id: review._id,
        reviewerName: review.reviewerName ?? null,
        comment: review.reviewText ?? null,
        workspace: review.workspace,
        reviewId: review.reviewId,
      } }));
  }
} catch (error) {
  console.error('Google review lookup failed', {
    name: error?.name,
    code: error?.code ?? (error?.name === 'MongooseServerSelectionError' ? 'mongo_server_selection_timeout' : 'lookup_failed'),
  });
  process.exitCode = 1;
} finally {
  if (connectionAttempted) {
    try { await disconnectDatabase(); } catch (error) {
      console.error('MongoDB disconnect failed', { name: error?.name });
      process.exitCode = 1;
    }
  }
}
