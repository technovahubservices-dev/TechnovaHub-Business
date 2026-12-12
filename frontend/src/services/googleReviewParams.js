const googleId = (resource) => {
  const value = typeof resource === 'string' ? resource : resource?.id;
  return typeof value === 'string' ? value.split('/').at(-1) : undefined;
};

export const reviewSyncParams = ({ business, account, location }, connectionId) => ({
  businessId: business.id,
  accountId: googleId(account),
  locationId: googleId(location),
  connectionId,
});
