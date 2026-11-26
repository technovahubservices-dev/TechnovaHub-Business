import Notification from '../models/Notification.js';
import Business from '../models/Business.js';
import User from '../models/User.js';
import WorkspaceMembership from '../models/WorkspaceMembership.js';
export class NotificationValidationError extends Error { constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; } }
const types = new Set(['REVIEW','POST_PUBLISHED','POST_FAILED','CALENDAR_REMINDER','DRAFT_APPROVAL','TEAM_INVITATION','TEAM_MEMBERSHIP']);
export async function createNotification(input){
  if (!input?.workspace || !await Business.findById(input.workspace).select('_id').lean()) throw new NotificationValidationError('workspace_not_found', 'The notification workspace does not exist.', 404);
  if (!input.recipient || !await User.collection.findOne({ _id: input.recipient, isActive: true })) throw new NotificationValidationError('recipient_not_found', 'The notification recipient is not available.', 404);
  if (!await WorkspaceMembership.findOne({ workspace: input.workspace, user: input.recipient, status: 'active' }).lean()) throw new NotificationValidationError('recipient_not_member', 'The recipient is not an active member of this workspace.', 403);
  if (!types.has(input.type)) throw new NotificationValidationError('invalid_notification_type', 'The notification type is invalid.', 400);
  for (const field of ['title','message']) if (typeof input[field] !== 'string' || !input[field].trim()) throw new NotificationValidationError('invalid_notification_fields', 'Notification title and message are required.', 400);
  if (input.relatedResourceType && input.relatedResourceId) { const existing = await Notification.findOne({ workspace: input.workspace, recipient: input.recipient, type: input.type, relatedResourceType: input.relatedResourceType, relatedResourceId: input.relatedResourceId }).lean(); if (existing) return existing; }
  return Notification.create(input);
}
export function notifySafely(input) { return createNotification(input).catch((error) => { console.warn('Notification creation failed', { code: error.code ?? 'notification_failed', type: input?.type }); return null; }); }
export const notificationEvents={review:(x)=>createNotification({...x,type:'REVIEW'}),postPublished:(x)=>createNotification({...x,type:'POST_PUBLISHED'}),postFailed:(x)=>createNotification({...x,type:'POST_FAILED'}),calendarReminder:(x)=>createNotification({...x,type:'CALENDAR_REMINDER'}),draftApproval:(x)=>createNotification({...x,type:'DRAFT_APPROVAL'}),teamInvitation:(x)=>createNotification({...x,type:'TEAM_INVITATION'}),teamMembership:(x)=>createNotification({...x,type:'TEAM_MEMBERSHIP'})};
