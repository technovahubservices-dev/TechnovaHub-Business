const transientStatus = (error) => [408, 429, 500, 502, 503, 504].includes(Number(error?.response?.status));
const labelOf = (item) => item?.freeFormServiceItem?.label?.displayName || item?.structuredServiceItem?.service?.displayName || '';
const normalize = (value) => String(value || '').trim().toLocaleLowerCase();
const providerErrorDetails = (error) => {
  const response = error?.response;
  const body = response?.data?.error || response?.data;
  const status = Number(response?.status || body?.code || 0) || null;
  const code = body?.status || body?.reason || error?.code || null;
  const message = body?.message || error?.message || 'Google rejected the service update.';
  const details = Array.isArray(body?.details) ? body.details.map((detail) => detail?.reason || detail?.fieldViolations?.map((violation) => violation?.description).filter(Boolean).join('; ')).filter(Boolean).join('; ') : '';
  return { status, code: code ? String(code).slice(0, 80) : null, message: String(message).replace(/\s+/g, ' ').slice(0, 300), details: details.slice(0, 300) };
};
const googleCategoryId = (location, existing) => {
  const primary = location?.categories?.primaryCategory?.name || location?.categories?.primaryCategory?.category;
  const existingCategory = existing.find((item) => item?.freeFormServiceItem?.category)?.freeFormServiceItem?.category;
  const value = primary || existingCategory;
  if (!value) return null;
  const id = String(value).replace(/^categories\//, '').trim();
  return /^gcid:[A-Za-z0-9_.:-]+$/.test(id) ? id : null;
};
const serializeServiceItem = (item) => {
  if (!item || typeof item !== 'object') return item;
  const result = { ...item };
  delete result.isOffered;
  if (item.freeFormServiceItem) {
    const freeForm = { ...item.freeFormServiceItem };
    const category = freeForm.category || freeForm.categoryId;
    delete freeForm.categoryId;
    if (category) freeForm.category = category;
    result.freeFormServiceItem = freeForm;
  }
  return result;
};

export class GoogleServiceSyncError extends Error {
  constructor(code, message, status = 502) { super(message); this.code = code; this.status = status; }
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
      const category = googleCategoryId(current, existing);
      if (!category) {
        logger.warn?.('Google service synchronization skipped: no valid Google category ID', { operation: 'locations.patch.serviceItems', workspaceId: String(workspaceId), locationId: String(locationId), reason: 'primary_category_unavailable' });
        return { status: 'FAILED', locationId, locationResource: link.locationResource, error: 'Google primary category could not be resolved to a valid category ID for this location.' };
      }
      const item = { freeFormServiceItem: { category, label: { displayName: service.name } } };
      if (service.description) item.freeFormServiceItem.label.description = service.description;
      await profileClient.updateServiceItems(access, locationId, [...existing.map(serializeServiceItem), item]);
    }
    current = await profileClient.serviceItems(access, locationId);
    const verified = (current?.serviceItems ?? []).some((item) => normalize(labelOf(item)) === target);
    if (!verified) throw new GoogleServiceSyncError('google_update_unconfirmed', 'Google accepted the update but the service was not present in the verification response.');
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
  const details = providerErrorDetails(lastError);
  logger.warn?.('Google service synchronization failed', {
    operation: 'locations.patch.serviceItems',
    workspaceId: String(workspaceId),
    locationId: String(locationId),
    locationResource: link.locationResource,
    httpStatus: details.status,
    googleCode: details.code,
    googleMessage: details.message,
    detail: details.details,
  });
  const actionable = details.status ? `Google rejected the service update (${details.status}${details.code ? ` ${details.code}` : ''}): ${details.message}${details.details ? ` ${details.details}` : ''}` : `Google service synchronization failed: ${details.message}`;
  return { status: 'FAILED', locationId, locationResource: link.locationResource, error: actionable.slice(0, 500), errorCode: details.code, httpStatus: details.status };
}
