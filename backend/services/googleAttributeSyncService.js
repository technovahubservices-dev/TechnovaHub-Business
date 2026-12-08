const transient = (error) => [408, 429, 500, 502, 503, 504].includes(Number(error?.response?.status));
const safeDetails = (error) => {
  const body = error?.response?.data?.error || error?.response?.data;
  return {
    status: Number(error?.response?.status || body?.code || 0) || null,
    code: body?.status || body?.reason || error?.code || null,
    message: String(body?.message || error?.message || 'Google attribute synchronization failed.').replace(/\s+/g, ' ').slice(0, 300),
  };
};
const attributeName = (value) => {
  const text = String(value || '').trim();
  if (!text) return '';
  return text.startsWith('attributes/') ? text : `attributes/${text}`;
};
const metadataName = (item) => attributeName(item?.attributeId || item?.name);
const metadataFor = (metadata, key) => {
  const target = attributeName(key);
  return (metadata || []).find((item) => metadataName(item) === target || String(item?.attributeId || '') === String(key)) || null;
};
const valuesFor = (item) => Array.isArray(item?.values) ? item.values : [];
const normalizeValue = (value) => JSON.stringify(value === undefined ? null : value);

export function normalizeAttributeMetadata(response) {
  const values = Array.isArray(response) ? response : response?.attributeMetadata || response?.attributes || response?.items || [];
  const supportedTypes = new Set(['BOOL', 'ENUM', 'REPEATED_ENUM', 'URL']);
  return values.map((item) => {
    if (!item || typeof item !== 'object' || typeof item.parent !== 'string' || !item.parent.trim()) return null;
    const googleType = String(item.valueType || '').toUpperCase();
    if (!supportedTypes.has(googleType)) return null;
    const parent = item.parent.trim();
    return {
      ...item,
      parent,
      attributeId: parent,
      name: parent,
      googleValueType: googleType,
      valueType: googleType === 'BOOL' ? 'BOOLEAN' : googleType,
      displayName: item.displayName || parent,
      groupDisplayName: item.groupDisplayName || '',
      repeatable: Boolean(item.repeatable),
      valueMetadata: Array.isArray(item.valueMetadata) ? item.valueMetadata : [],
      deprecated: Boolean(item.deprecated),
    };
  }).filter(Boolean);
}

export function attributeMetadataShape(response) {
  const candidates = [
    ['attributeMetadata', response?.attributeMetadata],
    ['attributes', response?.attributes],
    ['items', response?.items],
    ['root', response],
  ];
  const detected = candidates.find(([, value]) => Array.isArray(value));
  return {
    topLevelKeys: response && typeof response === 'object' && !Array.isArray(response) ? Object.keys(response).slice(0, 20) : [],
    metadataPath: detected?.[0] || null,
    rawMetadataCount: detected ? detected[1].length : 0,
  };
}

function toGoogleAttribute(metadata, value) {
  const name = metadataName(metadata);
  const type = String(metadata?.valueType || '').toUpperCase();
  if (!name) return null;
  if (type === 'BOOL' || type === 'BOOLEAN') return { name, values: [Boolean(value)] };
  if (type === 'URL' || type === 'URI') return { name, uriValues: [{ uri: String(value) }] };
  if (type === 'REPEATED_ENUM') return { name, repeatedEnumValue: { setValues: (Array.isArray(value) ? value : [value]).map(String) } };
  if (type === 'ENUM' || type === 'STRING') return { name, values: [String(value)] };
  return null;
}

function confirmedValue(attribute) {
  if (attribute?.repeatedEnumValue?.setValues) return attribute.repeatedEnumValue.setValues;
  if (attribute?.uriValues?.[0]?.uri !== undefined) return attribute.uriValues[0].uri;
  if (Array.isArray(attribute?.values)) return attribute.values.length === 1 ? attribute.values[0] : attribute.values;
  return undefined;
}

export async function syncGoogleAttributes({ values, locationId, link, workspaceId, userId, connectionService, profileClient, logger = console }) {
  if (!link || link.status !== 'linked') return { status: 'NOT_CONNECTED', locationId, locationResource: link?.locationResource };
  if (String(link.workspace) !== String(workspaceId)) return { status: 'NOT_CONNECTED', locationId, error: 'The selected location is not part of this workspace.' };
  const operation = async (accessToken) => {
    const metadataResponse = await profileClient.attributeMetadata(accessToken, locationId);
    const metadata = normalizeAttributeMetadata(metadataResponse).filter((item) => !item.deprecated);
    const current = await profileClient.getAttributes(accessToken, locationId);
    const currentAttributes = Array.isArray(current?.attributes) ? current.attributes : [];
    const requested = Object.entries(values || {});
    const unsupported = requested.filter(([key]) => !metadataFor(metadata, key));
    const updates = requested.map(([key, value]) => {
      const item = metadataFor(metadata, key);
      return item ? toGoogleAttribute(item, value) : null;
    }).filter(Boolean);
    if (!updates.length) return { status: 'NOT_SUPPORTED', locationId, locationResource: link.locationResource, unsupported: unsupported.map(([key]) => key) };
    const changed = updates.filter((next) => {
      const existing = currentAttributes.find((item) => attributeName(item?.name) === next.name);
      return normalizeValue(confirmedValue(existing)) !== normalizeValue(confirmedValue(next));
    });
    if (changed.length) await profileClient.updateAttributes(accessToken, locationId, changed, changed.map((item) => item.name));
    const verified = await profileClient.getAttributes(accessToken, locationId);
    const verifiedAttributes = Array.isArray(verified?.attributes) ? verified.attributes : [];
    const mismatch = changed.find((next) => normalizeValue(confirmedValue(verifiedAttributes.find((item) => attributeName(item?.name) === next.name))) !== normalizeValue(confirmedValue(next)));
    if (mismatch) return { status: 'FAILED', locationId, locationResource: link.locationResource, error: `Google did not confirm attribute ${mismatch.name}.` };
    return { status: 'SYNCED', locationId, locationResource: link.locationResource, changed: changed.length, unsupported: unsupported.map(([key]) => key), googleValues: Object.fromEntries(verifiedAttributes.map((item) => [item.name, confirmedValue(item)])) };
  };
  let lastError;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await connectionService.withAccessToken(userId, operation, { workspace: workspaceId, connectionId: link.googleConnection });
      if (result?.data) return result.data;
      if (result?.connectionStatus) return { status: 'NOT_CONNECTED', locationId, locationResource: link.locationResource, error: result.connectionStatus };
      lastError = result?.providerError;
    } catch (error) { lastError = error; }
    if (!transient(lastError) || attempt === 1) break;
  }
  const details = safeDetails(lastError);
  logger.warn?.('Google attribute synchronization failed', { operation: 'locations.updateAttributes', workspaceId: String(workspaceId), locationId: String(locationId), httpStatus: details.status, googleCode: details.code, googleMessage: details.message });
  return { status: 'FAILED', locationId, locationResource: link.locationResource, error: `${details.status ? `Google rejected the attribute update (${details.status}${details.code ? ` ${details.code}` : ''}): ` : ''}${details.message}`.slice(0, 500) };
}

export { metadataName, toGoogleAttribute };
