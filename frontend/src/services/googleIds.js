export const googleId = (resource) => {
  const value = typeof resource === 'string' ? resource : resource?.id;
  return typeof value === 'string' ? value.split('/').at(-1) : undefined;
};
