export const LEGACY_GENERATION_KEY_INDEX_NAME = 'workspace_1_generationKey_1';
export const GENERATION_KEY_INDEX_NAME = 'workspace_1_generationKey_1_nonempty';

// MongoDB partial indexes support $type and range predicates. This excludes
// missing fields, null, and the empty string while retaining uniqueness for
// every non-empty string generation key.
export const GENERATION_KEY_PARTIAL_FILTER = Object.freeze({
  generationKey: Object.freeze({ $type: 'string', $gt: '' }),
});

export const GOOGLE_DRIVE_MEDIA_GENERATION_INDEX = Object.freeze({
  name: GENERATION_KEY_INDEX_NAME,
  key: Object.freeze({ workspace: 1, generationKey: 1 }),
  unique: true,
  partialFilterExpression: GENERATION_KEY_PARTIAL_FILTER,
});
