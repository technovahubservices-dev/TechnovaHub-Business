export const attributeKey = (item) => {
  const raw = typeof item === 'string' ? item : item?.attributeId || item?.name || '';
  if (!raw) return '';
  const text = String(raw);
  if (text.includes('/attributes/')) return `attributes/${text.split('/attributes/').pop()}`;
  return text.startsWith('attributes/') ? text : `attributes/${text}`;
};

export const updateAttributeValue = (values, key, value) => ({ ...values, [attributeKey(key)]: value });
export const isGoogleBooleanChecked = (value) => value === true;

const scalarValue = (item) => {
  if (item?.repeatedEnumValue?.setValues) return item.repeatedEnumValue.setValues;
  if (item?.uriValues?.[0]?.uri !== undefined) return item.uriValues[0].uri;
  if (!Array.isArray(item?.values)) return item?.values;
  return item.values.length === 1 ? item.values[0] : item.values;
};

export const googleValueFromAttribute = (item, metadata = {}) => {
  const type = String(metadata.valueType || '').toUpperCase();
  const value = scalarValue(item);
  if (value === undefined) return undefined;
  if (type === 'BOOL' || type === 'BOOLEAN') {
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    return undefined;
  }
  if (type === 'REPEATED_ENUM') return (Array.isArray(value) ? value : [value]).filter((entry) => typeof entry === 'string');
  if (type === 'URL' || type === 'URI') return typeof value === 'string' ? value : '';
  if (type === 'ENUM' || type === 'STRING') return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  return value;
};

export const normalizeGoogleAttributes = (attributes = [], metadata = []) => {
  const metadataByKey = Object.fromEntries(metadata.map((item) => [attributeKey(item), item]));
  return Object.fromEntries(attributes.map((item) => {
    const key = attributeKey(item);
    return [key, googleValueFromAttribute(item, metadataByKey[key] || {})];
  }).filter(([key, value]) => key && value !== undefined));
};

export const uniqueGoogleMetadata = (metadata = []) => {
  const seen = new Set();
  return metadata.filter((item) => {
    const key = attributeKey(item);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

export const changedGoogleValues = (values = {}, savedValues = {}) => Object.fromEntries(
  Object.entries(values).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(savedValues[key])
    && value !== undefined && value !== '' && !(Array.isArray(value) && !value.length)),
);
