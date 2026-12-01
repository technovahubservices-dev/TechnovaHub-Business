const ratingEnums = new Map([['ONE', 1], ['TWO', 2], ['THREE', 3], ['FOUR', 4], ['FIVE', 5]]);

export function normalizeGoogleRating(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 1 && value <= 5 ? value : undefined;
  if (typeof value === 'string') return ratingEnums.get(value.trim().toUpperCase());
  return undefined;
}
