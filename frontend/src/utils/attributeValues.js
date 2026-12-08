export const attributeKey = (item) => {
  const raw = typeof item === 'string' ? item : item?.attributeId || item?.name || '';
  return raw ? (raw.startsWith('attributes/') ? raw : `attributes/${raw}`) : '';
};

export const updateAttributeValue = (values, key, value) => ({ ...values, [attributeKey(key)]: value });
