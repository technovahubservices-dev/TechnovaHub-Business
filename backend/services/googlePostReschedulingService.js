import GooglePostPublicationOperation from '../models/GooglePostPublicationOperation.js';
import ScheduledAction from '../models/ScheduledAction.js';
import { getJobQueue, enqueueAction } from './jobQueue.js';
const activeStatuses = ['SCHEDULED', 'QUEUED'];
export async function rescheduleGooglePostOperation({ operationId, workspaceId, scheduledAt, timezone, queue }) {
  const date = new Date(scheduledAt);
  if (!Number.isFinite(date.getTime()) || date <= new Date()) return { status: 'BLOCKED', reasonCode: 'invalid_scheduled_at' };
  const before = await GooglePostPublicationOperation.findOne({ _id: operationId, workspace: workspaceId, status: { $in: activeStatuses } }).lean();
  if (!before) return { status: 'BLOCKED', reasonCode: 'operation_not_reschedulable' };
  const current = await GooglePostPublicationOperation.findOneAndUpdate({ _id: operationId, workspace: workspaceId, version: before.version, status: { $in: activeStatuses } }, { $inc: { version: 1 }, $set: { scheduledAt: date, status: 'SCHEDULED', queueJobId: null } }, { new: true }).lean();
  if (!current) return { status: 'DUPLICATE', reasonCode: 'reschedule_race' };
  if (before.operationType === 'MANUAL_CREATE') {
    await GooglePostPublicationOperation.updateOne({ _id: current._id, version: current.version }, { $set: { errorReason: null } });
    return { status: 'RESCHEDULED', version: current.version, queueJobId: null, manualAuthorizationRequired: true };
  }
  const action = await ScheduledAction.findOneAndUpdate({ resourceId: String(operationId), workspace: workspaceId, actionType: 'GOOGLE_POST_PUBLICATION', status: { $in: activeStatuses } }, { $set: { scheduledAt: date, timezone, status: 'SCHEDULED', operationVersion: current.version, queueJobId: null } }, { new: true }).lean();
  if (!action) return { status: 'BLOCKED', reasonCode: 'scheduled_action_missing', version: current.version };
  const q = queue || await getJobQueue();
  try {
    const oldJob = before.queueJobId && q?.getJob ? await q.getJob(before.queueJobId) : null;
    await oldJob?.remove?.();
    const job = await enqueueAction({ ...action, operationVersion: current.version, scheduledAt: date });
    if (!job) throw Object.assign(new Error('Queue unavailable.'), { code: 'queue_unavailable' });
    await ScheduledAction.updateOne({ _id: action._id, operationVersion: current.version }, { $set: { status: 'QUEUED', queueJobId: job.id } });
    await GooglePostPublicationOperation.updateOne({ _id: current._id, version: current.version }, { $set: { status: 'QUEUED', queueJobId: job.id } });
    return { status: 'RESCHEDULED', version: current.version, queueJobId: job.id };
  } catch (error) {
    await GooglePostPublicationOperation.updateOne({ _id: current._id, version: current.version }, { $set: { status: 'SCHEDULED', errorReason: 'queue_replacement_failed' } }).catch(() => {});
    return { status: 'SCHEDULED', version: current.version, reasonCode: 'queue_replacement_failed' };
  }
}
export async function cancelGooglePostOperation({ operationId, workspaceId, queue }) {
  const current = await GooglePostPublicationOperation.findOneAndUpdate({ _id: operationId, workspace: workspaceId, status: { $in: activeStatuses } }, { $inc: { version: 1 }, $set: { status: 'BLOCKED', errorReason: 'cancelled', queueJobId: null } }, { new: true }).lean();
  if (!current) return null;
  if (current.operationType === 'MANUAL_CREATE') {
    await ScheduledAction.updateOne({ resourceId: String(operationId), workspace: workspaceId, actionType: 'GOOGLE_POST_PUBLICATION' }, { $set: { status: 'CANCELLED', operationVersion: current.version, queueJobId: null } });
    return current;
  }
  const actionBeforeCancel = await ScheduledAction.findOne({ resourceId: String(operationId), workspace: workspaceId, actionType: 'GOOGLE_POST_PUBLICATION', status: { $in: activeStatuses } }).select('queueJobId').lean();
  await ScheduledAction.updateOne({ resourceId: String(operationId), workspace: workspaceId, actionType: 'GOOGLE_POST_PUBLICATION', status: { $in: activeStatuses } }, { $set: { status: 'CANCELLED', operationVersion: current.version, queueJobId: null } });
  const q = queue || await getJobQueue();
  if (actionBeforeCancel?.queueJobId && q?.getJob) { const oldJob = await q.getJob(actionBeforeCancel.queueJobId); await oldJob?.remove?.(); }
  return current;
}
