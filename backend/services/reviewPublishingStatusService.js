function timestamp(value) {
  const parsed = value ? new Date(value).getTime() : 0;
  return Number.isFinite(parsed) ? parsed : 0;
}

export function reviewPublishingIdentity(value) {
  return [value?.workspace, value?.accountId, value?.locationId, value?.reviewId].map((part) => String(part ?? '')).join('|');
}

function hasReply(review) {
  return Boolean(review?.reply?.comment || review?.reply?.state);
}

function latestByIdentity(rows) {
  const latest = new Map();
  for (const row of rows ?? []) {
    const key = reviewPublishingIdentity(row);
    const previous = latest.get(key);
    if (!previous || timestamp(row.lastSyncedAt ?? row.updatedAt ?? row.updateTime) >= timestamp(previous.lastSyncedAt ?? previous.updatedAt ?? previous.updateTime)) latest.set(key, row);
  }
  return latest;
}

function isNotFound(operation) {
  return Number(operation?.providerStatus) === 404 || String(operation?.providerCode ?? '').toUpperCase() === 'NOT_FOUND';
}

export function classifyPublishingFailures({ failedOperations = [], reviews = [], processing = [] } = {}) {
  const latestReviews = latestByIdentity(reviews);
  const latestProcessing = latestByIdentity(processing);
  let recovered = 0;
  let notFound = 0;
  let unverified = 0;

  for (const operation of failedOperations) {
    const review = latestReviews.get(reviewPublishingIdentity(operation));
    const later = latestProcessing.get(reviewPublishingIdentity(operation));
    const laterThanFailure = later && timestamp(later.updatedAt) > timestamp(operation.updatedAt);
    const reviewEvidenceLater = review && Math.max(timestamp(review.lastSyncedAt), timestamp(review.reply?.updateTime), timestamp(review.updatedAt)) > timestamp(operation.updatedAt);
    if (later?.status === 'PUBLISHED' && laterThanFailure && hasReply(review) && reviewEvidenceLater) recovered += 1;
    else if (isNotFound(operation)) notFound += 1;
    else unverified += 1;
  }

  const historicalFailures = failedOperations.length;
  const actionableUnresolved = unverified === 0 ? 0 : null;
  return {
    historicalFailures,
    recovered,
    notFound,
    actionableUnresolved,
    actionableUnresolvedVerified: actionableUnresolved !== null,
  };
}
