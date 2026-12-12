const identityFields = ['workspace', 'googleConnection', 'accountId', 'locationId', 'reviewId'];

const queryValue = async (value) => {
  if (value && typeof value.lean === 'function') return value.lean();
  return value;
};

const sameDate = (left, right) => left?.getTime?.() === right?.getTime?.();

function changed(existing, values) {
  return !sameDate(existing?.updateTime, values.updateTime)
    || existing?.reviewText !== values.reviewText
    || existing?.reply?.comment !== values.reply?.comment
    || existing?.rating !== values.rating;
}

function identityFilter(values) {
  return Object.fromEntries(identityFields.map((field) => [field, values[field]]));
}

function valuesForExisting(existing, values) {
  // Google omits reviewReply when a reply is not present. Do not erase a
  // previously confirmed reply merely because that optional field was absent
  // from a later provider response.
  return values.reply == null && existing?.reply ? { ...values, reply: existing.reply } : values;
}

function isDuplicateKey(error) {
  return Number(error?.code) === 11000;
}

/**
 * Persist one provider review without allowing concurrent sync workers to
 * turn the unique identity index into a failed synchronization. A duplicate
 * key is recoverable only when the complete connection-scoped identity can be
 * read back; otherwise it is rethrown so legacy-index conflicts and unrelated
 * data problems remain visible to the caller.
 */
export async function upsertGoogleReview({ model, values }) {
  const filter = identityFilter(values);
  const existing = await queryValue(model.findOne(filter));
  if (existing) {
    const updateValues = valuesForExisting(existing, values);
    const wasChanged = changed(existing, updateValues);
    await model.updateOne({ _id: existing._id }, { $set: updateValues });
    return { record: { ...existing, ...updateValues }, created: false, changed: wasChanged, raced: false };
  }

  try {
    const record = await model.create(values);
    return { record, created: true, changed: true, raced: false };
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    const raced = await queryValue(model.findOne(filter));
    if (!raced) throw error;
    const updateValues = valuesForExisting(raced, values);
    const wasChanged = changed(raced, updateValues);
    await model.updateOne({ _id: raced._id }, { $set: updateValues });
    return { record: { ...raced, ...updateValues }, created: false, changed: wasChanged, raced: true };
  }
}

export { identityFilter, isDuplicateKey };
