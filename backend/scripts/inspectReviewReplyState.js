import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { fileURLToPath } from 'node:url';
import { connectDatabase, disconnectDatabase } from '../config/db.js';
import ReviewReplyDraft from '../models/ReviewReplyDraft.js';
import AutomaticReviewPublishingOperation from '../models/AutomaticReviewPublishingOperation.js';
import AutomaticReviewReplyProcessing from '../models/AutomaticReviewReplyProcessing.js';

dotenv.config({ path: fileURLToPath(new URL('../.env', import.meta.url)), quiet: true });

function fail(code, message, exitCode = 2) {
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
  process.exitCode = exitCode;
}

function argumentsFrom(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    if (!['--workspace', '--draft', '--review'].includes(name)) return { error: `Unknown argument: ${name}` };
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) return { error: `A value is required for ${name}.` };
    values[name.slice(2)] = value.trim();
    index += 1;
  }
  return values;
}

function validateArgs(values) {
  if (!values.workspace || !mongoose.isObjectIdOrHexString(values.workspace)) return 'workspace must be a valid MongoDB ObjectId.';
  if (!values.draft || !mongoose.isObjectIdOrHexString(values.draft)) return 'draft must be a valid MongoDB ObjectId.';
  if (!values.review || values.review.length > 300) return 'review must be a non-empty review identifier of at most 300 characters.';
  return null;
}

async function main() {
  const values = argumentsFrom(process.argv.slice(2));
  if (values.error) return fail('invalid_arguments', values.error);
  const validationError = validateArgs(values);
  if (validationError) return fail('invalid_arguments', validationError);
  if (!process.env.MONGODB_URI?.trim()) return fail('database_unavailable', 'MONGODB_URI is not configured.', 3);

  try {
    await connectDatabase(process.env.MONGODB_URI.trim());
    const draft = await ReviewReplyDraft.findOne({ _id: values.draft, workspace: values.workspace, reviewId: values.review }).select({
      _id: 1, workspace: 1, googleConnection: 1, accountId: 1, locationId: 1, reviewId: 1,
      status: 1, createdBy: 1, approvedBy: 1, approvedAt: 1, publishingBy: 1,
      publishingStartedAt: 1, publishedAt: 1, failureCode: 1,
      createdAt: 1, updatedAt: 1,
    }).lean();

    if (!draft) {
      process.stdout.write(`${JSON.stringify({ workspaceId: values.workspace, reviewId: values.review, draft: null, operations: [], processingHistory: [] })}\n`);
      return;
    }

    const [operations, processingHistory] = await Promise.all([
      AutomaticReviewPublishingOperation.find({
        workspace: values.workspace, reviewId: values.review, draft: draft._id,
        accountId: draft.accountId, locationId: draft.locationId,
      }).select({
        _id: 1, workspace: 1, googleConnection: 1, accountId: 1, locationId: 1,
        reviewId: 1, draft: 1, operationKey: 1, policyVersion: 1, status: 1,
        attemptCount: 1, errorCode: 1, reservationExpiresAt: 1, completedAt: 1,
        createdAt: 1, updatedAt: 1,
      }).sort({ createdAt: -1 }).lean(),
      AutomaticReviewReplyProcessing.find({
        workspace: values.workspace, accountId: draft.accountId,
        locationId: draft.locationId, reviewId: values.review,
      }).select({
        _id: 1, workspace: 1, accountId: 1, locationId: 1, reviewId: 1,
        mode: 1, status: 1, reasonCode: 1, draft: 1, createdAt: 1, updatedAt: 1,
      }).sort({ createdAt: -1 }).lean(),
    ]);

    process.stdout.write(`${JSON.stringify({ workspaceId: values.workspace, reviewId: values.review, draft, operations, processingHistory })}\n`);
  } catch (error) {
    fail('diagnostic_failed', error?.name === 'MongooseError' ? 'The database query could not be completed.' : 'The read-only diagnostic could not be completed.', 1);
  } finally {
    await disconnectDatabase().catch(() => {});
  }
}

void main();
