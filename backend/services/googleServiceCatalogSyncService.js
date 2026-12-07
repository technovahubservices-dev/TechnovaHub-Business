const transientStatus = (error) => [408, 429, 500, 502, 503, 504].includes(Number(error?.response?.status));
const labelOf = (item) => item?.freeFormServiceItem?.label?.displayName || item?.structuredServiceItem?.service?.displayName || '';
const normalize = (value) => String(value || '').trim().toLocaleLowerCase();

export class GoogleServiceSyncError extends Error {
  constructor(code, message, status = 502) { super(message); this.code = code; this.status = status; }
}

function categoryId(category) {
  const value = String(category || '').trim();
  return value || 'other';
}

export async function syncServiceToGoogleLocation({ service, locationId, connectionService, profileClient, userId, workspaceId, link, logger = console }) {
  if (!service || service.kind !== 'SERVICE') throw new GoogleServiceSyncError('service_required', 'Select an internal service to sync.', 400);
  if (!link || link.status !== 'linked') return { status: 'NOT_CONNECTED', locationId, locationResource: `accounts/${link?.accountId || ''}/locations/${locationId}` };
  if (String(link.workspace) !== String(workspaceId)) throw new GoogleServiceSyncError('workspace_mismatch', 'The selected location is not part of this workspace.', 403);
  const operation = async (access) => {
    let current = await profileClient.serviceItems(access, locationId);
    if (current?.metadata?.canModifyServiceList !== true) return { status: 'NOT_ELIGIBLE', locationId, locationResource: link.locationResource };
    const existing = Array.isArray(current?.serviceItems) ? current.serviceItems : [];
    const target = normalize(service.name);
    const found = existing.some((item) => normalize(labelOf(item)) === target);
    if (!found) {
      const item = { freeFormServiceItem: { categoryId: categoryId(service.category), label: { displayName: service.name } } };
      if (service.description) item.freeFormServiceItem.label.description = service.description;
      await profileClient.updateServiceItems(access, locationId, [...existing, item]);
    }
    current = await profileClient.serviceItems(access, locationId);
    const verified = (current?.serviceItems ?? []).some((item) => normalize(labelOf(item)) === target);
    if (!verified) throw new GoogleServiceSyncError('google_update_unconfirmed', 'Google did not confirm the service list update.');
    return { status: 'SYNCED', locationId, locationResource: link.locationResource, alreadyPresent: found, syncedAt: new Date().toISOString() };
  };

  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let result;
    try { result = await connectionService.withAccessToken(userId, operation, { workspace: workspaceId, connectionId: link.googleConnection }); }
    catch (error) { result = { providerError: error }; }
    if (result?.data) return result.data;
    if (result?.connectionStatus) return { status: 'NOT_CONNECTED', locationId, locationResource: link.locationResource, error: result.connectionStatus };
    lastError = result?.providerError;
    if (!transientStatus(lastError) || attempt === 1) break;
  }
  logger.warn?.('Google service synchronization failed', { workspaceId: String(workspaceId), locationResource: link.locationResource, code: lastError?.response?.status || lastError?.code || 'provider_error' });
  return { status: 'FAILED', locationId, locationResource: link.locationResource, error: 'Google did not confirm this service synchronization.' };
}
