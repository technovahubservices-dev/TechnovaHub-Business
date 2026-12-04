import ScheduledAction from '../models/ScheduledAction.js';
import { enqueueAction } from './jobQueue.js';

export class ScheduledActionError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

export async function createScheduledAction(input) {
  const date = new Date(input.scheduledAt);
  const operationVersion = Number(input.operationVersion);
  if (Number.isNaN(date.valueOf()) || date <= new Date()) throw new ScheduledActionError('invalid_scheduled_at', 'scheduledAt must be a future date.');
  if (!Number.isInteger(operationVersion) || operationVersion < 1) throw new ScheduledActionError('invalid_operation_version', 'operationVersion is required.');
  if (typeof input.timezone !== 'string' || !input.timezone.trim()) throw new ScheduledActionError('invalid_timezone', 'A timezone is required.');
  if (await ScheduledAction.findOne({ workspace: input.workspace, resourceType: input.resourceType, resourceId: input.resourceId, actionType: input.actionType })) throw new ScheduledActionError('duplicate_action', 'An action already exists for this resource.', 409);
  const action = await ScheduledAction.create({ ...input, operationVersion, scheduledAt: date, status: 'SCHEDULED', attempts: 0 });
  try {
    const job = await enqueueAction(action);
    if (!job) throw new ScheduledActionError('queue_unavailable', 'Unable to enqueue scheduled action.', 503);
    return await ScheduledAction.findOneAndUpdate({ _id: action._id, operationVersion }, { $set: { status: 'QUEUED', queueJobId: job.id } }, { new: true }).lean();
  } catch (error) {
    await ScheduledAction.updateOne({ _id: action._id, operationVersion }, { $set: { status: 'FAILED', lastError: 'Queue enqueue failed.' } }).catch(() => {});
    throw error;
  }
}

export async function cancelScheduledAction(id, workspace) {
  return ScheduledAction.findOneAndUpdate({ _id: id, workspace, status: { $in: ['SCHEDULED', 'QUEUED'] } }, { $set: { status: 'CANCELLED' }, $inc: { operationVersion: 1 } }, { new: true }).lean();
}

export async function rescheduleScheduledAction(id, workspace, scheduledAt, timezone, operationVersion) {
  const date = new Date(scheduledAt);
  if (Number.isNaN(date.valueOf()) || date <= new Date()) throw new ScheduledActionError('invalid_scheduled_at', 'scheduledAt must be a future date.');
  if (!Number.isInteger(Number(operationVersion)) || Number(operationVersion) < 1) throw new ScheduledActionError('invalid_operation_version', 'operationVersion is required.');
  return ScheduledAction.findOneAndUpdate({ _id: id, workspace, operationVersion: Number(operationVersion), status: { $in: ['SCHEDULED', 'QUEUED'] } }, { $set: { scheduledAt: date, timezone, status: 'SCHEDULED', operationVersion: Number(operationVersion) } }, { new: true }).lean();
}