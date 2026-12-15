import { googleId } from './googleIds.js';

export function googleProfileLocationPath(target) {
  const businessId = encodeURIComponent(String(target.business.id));
  const accountId = encodeURIComponent(String(googleId(target.account)));
  const locationId = encodeURIComponent(String(googleId(target.location)));
  return `/google/businesses/${businessId}/accounts/${accountId}/locations/${locationId}`;
}
