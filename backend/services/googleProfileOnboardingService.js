import { randomUUID } from 'node:crypto';
import { normalizeProviderError } from './googleBusinessProfileClient.js';

const allowedTypes = new Set(['STOREFRONT', 'SERVICE_AREA', 'HYBRID']);
const clean = (value, max = 500) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const matchingRequestSummary = (location, pageSize) => ({
  pageSize,
  locationKeys: Object.keys(location || {}).sort(),
  titleLength: typeof location?.title === 'string' ? location.title.length : 0,
  categoryResourceNames: [location?.categories?.primaryCategory?.name, ...(location?.categories?.additionalCategories || []).map((item) => item?.name)].filter(Boolean),
  addressKeys: Object.keys(location?.storefrontAddress || {}).sort(),
  hasServiceArea: Boolean(location?.serviceArea),
  hasPhone: Boolean(location?.phoneNumbers?.primaryPhone),
  hasWebsite: Boolean(location?.websiteUri),
  hasProfileDescription: Boolean(location?.profile?.description),
});
const safeError = (error) => normalizeProviderError(error);

export function validateBusinessInfo(input = {}) {
  const businessName = clean(input.businessName, 160);
  const categoryId = clean(input.categoryId, 200);
  const languageCode = clean(input.languageCode || 'en', 20);
  const businessType = clean(input.businessType, 40).toUpperCase();
  const regionCode = clean(input.regionCode, 2).toUpperCase();
  if (!businessName || !categoryId || !/^categories\/[A-Za-z0-9_.:-]+$/.test(categoryId) || !regionCode || !allowedTypes.has(businessType)) return { error: 'Business name, a Google category resource, region code and a supported business type are required.' };
  if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(languageCode)) return { error: 'Language code must be a valid BCP-47 language tag.' };
  if (businessType !== 'SERVICE_AREA' && (!input.address || !Array.isArray(input.address.addressLines) || !input.address.addressLines.length)) return { error: 'A storefront address is required for this business type.' };
  if (input.websiteUri && !/^https:\/\//i.test(input.websiteUri)) return { error: 'Website must use HTTPS.' };
  return { value: {
    title: businessName,
    languageCode,
    categories: {
      primaryCategory: { name: categoryId },
      ...(Array.isArray(input.additionalCategoryIds) && input.additionalCategoryIds.length ? { additionalCategories: input.additionalCategoryIds.slice(0, 9).map((name) => clean(name, 200)).filter((name) => /^categories\/[A-Za-z0-9_.:-]+$/.test(name)).map((name) => ({ name })) } : {}),
    },
    ...(businessType !== 'SERVICE_AREA' ? { storefrontAddress: input.address } : {}),
    ...(input.serviceArea ? { serviceArea: input.serviceArea } : {}),
    ...(input.phone ? { phoneNumbers: { primaryPhone: clean(input.phone, 40) } } : {}),
    ...(input.websiteUri ? { websiteUri: clean(input.websiteUri, 2048) } : {}),
    ...(input.description ? { profile: { description: clean(input.description, 750) } } : {}),
    ...(input.regularHours ? { regularHours: input.regularHours } : {}),
    ...(input.specialHours ? { specialHours: input.specialHours } : {}),
  } };
}

const diagnosticRequestSummary = (request) => {
  const location = request.location;
  return {
    pageSize: request.pageSize,
    query: request.query ? { redacted: true, length: request.query.length } : undefined,
    location: location ? {
      title: { redacted: true, length: location.title?.length || 0 },
      languageCode: location.languageCode,
      categoryResourceNames: [location.categories?.primaryCategory?.name, ...(location.categories?.additionalCategories || []).map((item) => item?.name)].filter(Boolean),
      storefrontAddress: location.storefrontAddress ? { regionCode: location.storefrontAddress.regionCode, addressLineCount: location.storefrontAddress.addressLines?.length || 0, hasLocality: Boolean(location.storefrontAddress.locality), hasPostalCode: Boolean(location.storefrontAddress.postalCode) } : undefined,
      optionalFields: Object.keys(location).filter((key) => !['title', 'languageCode', 'categories', 'storefrontAddress'].includes(key)).sort(),
    } : undefined,
  };
};

export function buildMatchingDiagnosticRequests(input = {}) {
  const validation = validateBusinessInfo(input);
  if (validation.error) return { error: validation.error };
  const location = validation.value;
  const minimal = { title: location.title, languageCode: location.languageCode, ...(location.storefrontAddress ? { storefrontAddress: location.storefrontAddress } : {}) };
  const queryParts = [location.title, location.storefrontAddress?.addressLines?.join(', '), location.storefrontAddress?.locality, location.storefrontAddress?.regionCode].filter(Boolean);
  const requests = [{ name: 'query-only', request: { pageSize: 10, query: queryParts.join(', ') } }, { name: 'structured-minimal', request: { pageSize: 10, location: minimal } }];
  const optionalFields = ['categories', 'phoneNumbers', 'websiteUri', 'profile', 'serviceArea', 'regularHours', 'specialHours'];
  for (const field of optionalFields) if (location[field] !== undefined) requests.push({ name: `structured-plus-${field}`, request: { pageSize: 10, location: { ...minimal, [field]: location[field] } } });
  return { requests };
}

export const summarizeDiagnosticRequest = diagnosticRequestSummary;

export async function createGoogleProfileOnboarding({ input, workspaceId, userId, connectionId, accountResource, model, linkModel, connectionService, profileClient, confirm = false, validateOnly = true, requestId = randomUUID(), logger = console }) {
  const validation = validateBusinessInfo(input);
  if (validation.error) return { status: 'INVALID', errorCode: 'invalid_business_info', errorMessage: validation.error };
  if (!/^accounts\/[A-Za-z0-9_-]+$/.test(accountResource || '')) return { status: 'INVALID', errorCode: 'invalid_account', errorMessage: 'Choose a valid Google account.' };
  const existing = await model.findOne({ workspace: workspaceId, requestId }).lean();
  if (existing && ['CREATED', 'PENDING_VERIFICATION', 'VERIFIED', 'MATCH_FOUND'].includes(existing.status)) return existing;
  const row = existing || await model.create({ workspace: workspaceId, user: userId, googleConnection: connectionId, accountResource, requestId, businessInfo: validation.value, status: 'DRAFT', updatedBy: userId });
  if (!confirm && !validateOnly) return row;
  let stage = 'matching';
  const operation = async (accessToken) => {
    stage = 'matching';
    // googleLocations.search accepts pageSize and exactly one search union
    // (location or query). Account ownership is enforced by the OAuth token
    // and must not be sent as an unknown request-body field.
    const matchingRequest = { location: validation.value, pageSize: 10 };
    logger.info?.('Google profile matching request', { workspaceId: String(workspaceId), requestId: String(requestId), stage: 'matching', operation: 'googleLocations.search', endpoint: 'https://mybusinessbusinessinformation.googleapis.com/v1/googleLocations:search', request: matchingRequestSummary(matchingRequest.location, matchingRequest.pageSize) });
    const matches = await profileClient.searchGoogleLocations(accessToken, matchingRequest, {
      onAttempt: (details) => {
        const log = details.retryDecision === 'success' ? logger.info : logger.warn;
        log?.('Google profile matching attempt', { workspaceId: String(workspaceId), requestId: String(requestId), stage: 'matching', operation: 'googleLocations.search', attempt: details.attempt, maxAttempts: details.maxAttempts, httpStatus: details.httpStatus, googleCode: details.googleCode, googleMessage: details.googleMessage, googleDetails: details.googleDetails, providerCause: details.providerCause, elapsedMs: details.elapsedMs, retryDecision: details.retryDecision });
      },
      onRetry: (details) => logger.warn?.('Google profile matching retry scheduled', { workspaceId: String(workspaceId), requestId: String(requestId), stage: 'matching', operation: 'googleLocations.search', attempt: details.attempt, nextAttempt: details.nextAttempt, maxAttempts: details.maxAttempts, httpStatus: details.httpStatus, googleCode: details.googleCode, googleMessage: details.googleMessage, googleDetails: details.googleDetails, providerCause: details.providerCause, retryDelayMs: details.delayMs }),
      onFinalFailure: (details) => logger.warn?.('Google profile matching final failure', { workspaceId: String(workspaceId), requestId: String(requestId), stage: 'matching', operation: 'googleLocations.search', attempt: details.attempt, maxAttempts: details.maxAttempts, httpStatus: details.httpStatus, googleCode: details.googleCode, googleMessage: details.googleMessage, googleDetails: details.googleDetails, providerCause: details.providerCause }),
    });
    const possibleMatches = matches?.googleLocations || matches?.locations || [];
    if (possibleMatches.length) return { matches: possibleMatches, status: 'MATCH_FOUND' };
    stage = validateOnly ? 'creation_validation' : 'creation';
    return { created: await profileClient.createLocation(accessToken, accountResource, validation.value, { validateOnly, requestId }), status: validateOnly ? 'VALIDATED' : 'CREATED' };
  };
  try {
    const result = await connectionService.withAccessToken(userId, operation, { workspace: workspaceId, connectionId });
    if (result?.connectionStatus) return model.findOneAndUpdate({ _id: row._id }, { $set: { status: 'FAILED', errorCode: result.connectionStatus, errorMessage: 'Google connection is unavailable.', errorStage: stage } }, { new: true }).lean();
    if (result?.providerError) throw result.providerError;
    const data = result.data;
    const update = data.status === 'MATCH_FOUND' ? { status: data.status, matches: data.matches, validatedAt: new Date(), errorCode: null, errorMessage: null, errorStage: null } : { status: data.status, locationResource: data.created?.name, locationId: data.created?.name?.split('/').pop(), createdAtGoogle: data.status === 'CREATED' ? new Date() : undefined, validatedAt: new Date(), errorCode: null, errorMessage: null, errorStage: null };
    const saved = await model.findOneAndUpdate({ _id: row._id }, { $set: update }, { new: true }).lean();
    if (data.status === 'CREATED' && data.created?.name && linkModel) {
      await linkModel.updateOne({ workspace: workspaceId, locationResource: data.created.name }, { $set: { googleConnection: connectionId, accountResource, displayName: validation.value.title, address: validation.value.storefrontAddress, linkedBy: userId, status: 'linked', unlinkedAt: null } }, { upsert: true });
    }
    return saved;
  } catch (error) {
    const details = safeError(error);
    const operation = stage === 'matching' ? 'googleLocations.search' : 'accounts.locations.create';
    const endpoint = details.endpoint || (stage === 'matching' ? 'https://mybusinessbusinessinformation.googleapis.com/v1/googleLocations:search' : 'https://mybusinessbusinessinformation.googleapis.com/v1/{account}/locations');
    const diagnostic = { httpStatus: details.status, googleCode: details.code, googleMessage: details.message, googleDetails: details.details, providerCause: details.cause };
    logger.warn?.('Google profile onboarding failed', { workspaceId: String(workspaceId), requestId: String(requestId), stage, operation, endpoint, ...diagnostic });
    const saved = await model.findOneAndUpdate({ _id: row._id }, { $set: { status: 'FAILED', errorCode: details.code, errorMessage: details.message, errorStage: stage } }, { new: true }).lean();
    return { ...saved, diagnostics: diagnostic };
  }
}

export { safeError };
