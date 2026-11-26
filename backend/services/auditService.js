import AuditEvent from '../models/AuditEvent.js';
export function recordAudit({ workspace, actor, action, resourceType, resourceId, metadata }) {
  return AuditEvent.create({ workspace, actor, action, resourceType, resourceId, metadata });
}
