import { randomUUID } from 'node:crypto';
import GoogleProfileOnboarding from '../models/GoogleProfileOnboarding.js';
import GoogleLocationLink from '../models/GoogleLocationLink.js';
import { resolveWorkspaceConnection, ConnectionResolutionError } from '../services/googleConnectionResolver.js';
import { buildMatchingDiagnosticRequests, createGoogleProfileOnboarding, safeError, summarizeDiagnosticRequest } from '../services/googleProfileOnboardingService.js';

const workspace = (req) => req.workspace.workspace._id;
const ownerOrAdmin = (req) => ['business_owner', 'administrator', 'admin'].includes(String(req.workspace.role));
const connectionError = (res, error) => res.status(error.status || 409).json({ error: error.message, code: error.code });

export function createGoogleProfileOnboardingController({ connectionService, profileClient, model = GoogleProfileOnboarding, logger = console } = {}) {
  const links = async (req, res) => res.json({ locations: await GoogleLocationLink.find({ workspace: workspace(req), status: 'linked' }).select('googleConnection accountResource locationResource displayName address').lean() });
  const resolve = async (req, connectionId) => resolveWorkspaceConnection({ userId: req.user._id, workspaceId: workspace(req), connectionId });
  async function accounts(req, res) {
    if (!connectionService) return res.status(503).json({ error: 'Google OAuth is not configured.' });
    let selected; try { selected = await resolve(req, req.query.connectionId); } catch (error) { return error instanceof ConnectionResolutionError ? connectionError(res, error) : res.status(502).json({ error: 'Unable to resolve Google connection.' }); }
    const result = await connectionService.withAccessToken(req.user._id, (token) => profileClient.accounts(token, { pageSize: 100 }), { workspace: selected.workspaceId, connectionId: selected.connectionId });
    if (result.connectionStatus) return res.status(409).json({ error: 'Google connection is unavailable.', code: result.connectionStatus });
    if (result.providerError) return res.status(502).json({ error: 'Unable to load Google accounts.' });
    return res.json({ accounts: (result.data?.accounts || []).map((item) => ({ id: item.name, name: item.accountName || item.name })) });
  }
  async function categories(req, res) {
    if (!connectionService) return res.status(503).json({ error: 'Google OAuth is not configured.' });
    let selected; try { selected = await resolve(req, req.query.connectionId); } catch (error) { return error instanceof ConnectionResolutionError ? connectionError(res, error) : res.status(502).json({ error: 'Unable to resolve Google connection.' }); }
    const result = await connectionService.withAccessToken(req.user._id, (token) => profileClient.categories(token, { regionCode: req.query.regionCode, languageCode: req.query.languageCode || 'en' }), { workspace: selected.workspaceId, connectionId: selected.connectionId });
    if (result.connectionStatus) return res.status(409).json({ error: 'Google connection is unavailable.', code: result.connectionStatus });
    if (result.providerError) return res.status(502).json({ error: 'Unable to load Google categories.' });
    return res.json({ categories: result.data?.categories || [], nextPageToken: result.data?.nextPageToken || null });
  }
  async function matchingDiagnostic(req, res) {
    if (!ownerOrAdmin(req)) return res.status(403).json({ error: 'Owner or administrator access is required.', code: 'diagnostic_admin_required' });
    if (!connectionService) return res.status(503).json({ error: 'Google OAuth is not configured.', code: 'google_not_configured' });
    const requestId = randomUUID();
    let selected;
    try { selected = await resolve(req, req.body?.connectionId); } catch (error) { return error instanceof ConnectionResolutionError ? connectionError(res, error) : res.status(502).json({ error: 'Unable to resolve Google connection.', code: 'connection_resolution_failed', requestId }); }
    const built = buildMatchingDiagnosticRequests(req.body || {});
    if (built.error) return res.status(400).json({ error: built.error, code: 'invalid_matching_diagnostic', requestId });
    const run = async (token) => {
      const results = [];
      for (const item of built.requests) {
        const startedAt = new Date().toISOString();
        const result = await profileClient.searchGoogleLocationsDiagnostic(token, item.request);
        results.push({ name: item.name, request: summarizeDiagnosticRequest(item.request), startedAt, durationMs: result.durationMs, ok: result.ok, httpStatus: result.status, responseHeaders: result.headers || {}, responseCount: result.ok ? (result.data?.googleLocations?.length || 0) : undefined, error: result.error || null });
      }
      return results;
    };
    const result = await connectionService.withAccessToken(req.user._id, run, { workspace: selected.workspaceId, connectionId: selected.connectionId });
    if (result.connectionStatus) return res.status(409).json({ error: 'Google connection is unavailable.', code: result.connectionStatus, requestId });
    if (result.providerError) { const details = safeError(result.providerError); logger.warn?.('Google profile matching diagnostic failed', { requestId, operation: 'googleLocations.search', stage: 'diagnostic', httpStatus: details.status, googleCode: details.code, googleMessage: details.message, googleDetails: details.details }); return res.status(502).json({ error: 'Google matching diagnostics could not run.', code: details.code, requestId, diagnostics: { httpStatus: details.status, googleCode: details.code, googleMessage: details.message, googleDetails: details.details } }); }
    logger.info?.('Google profile matching diagnostic completed', { requestId, connectionId: String(selected.connectionId), operation: 'googleLocations.search', requestCount: result.data.length, outcomes: result.data.map((item) => ({ name: item.name, httpStatus: item.httpStatus, ok: item.ok, responseCount: item.responseCount })) });
    return res.json({ requestId, connectionId: String(selected.connectionId), endpoint: 'https://mybusinessbusinessinformation.googleapis.com/v1/googleLocations:search', apiVersion: 'v1', results: result.data });
  }
  async function create(req, res) {
    if (!ownerOrAdmin(req)) return res.status(403).json({ error: 'Owner or administrator access is required.' });
    const body = req.body || {};
    const requestId = typeof body.requestId === 'string' && body.requestId.trim() ? body.requestId.trim() : randomUUID();
    if (body.confirm !== true && body.validateOnly !== true) return res.status(400).json({ error: 'Confirm that no matching Google profile exists, or validate the information first.', code: 'confirmation_required' });
    let selected; try { selected = await resolve(req, body.connectionId); } catch (error) { return error instanceof ConnectionResolutionError ? connectionError(res, error) : res.status(502).json({ error: 'Unable to resolve Google connection.' }); }
    let result;
    try {
      result = await createGoogleProfileOnboarding({ input: body, workspaceId: workspace(req), userId: req.user._id, connectionId: selected.connectionId, accountResource: body.accountResource, model, linkModel: GoogleLocationLink, connectionService, profileClient, confirm: body.confirm === true, validateOnly: body.validateOnly !== false, requestId, logger });
    } catch (error) {
      const details = safeError(error);
      logger.warn?.('Google profile onboarding controller failed', { workspaceId: String(workspace(req)), requestId, stage: 'controller', endpoint: details.endpoint, httpStatus: details.status, googleCode: details.code, googleMessage: details.message });
      return res.status(502).json({ error: details.message, code: details.code, stage: 'controller', requestId, diagnostics: { httpStatus: details.status, googleCode: details.code, googleMessage: details.message, googleDetails: details.details, providerCause: details.cause } });
    }
    if (result.status === 'INVALID') return res.status(400).json({ error: result.errorMessage, code: result.errorCode });
    if (result.status === 'FAILED') return res.status(502).json({ error: result.errorMessage || 'Google profile onboarding failed.', code: result.errorCode || 'provider_error', stage: result.errorStage || 'onboarding', requestId: result.requestId || requestId, onboarding: result });
    return res.status(200).json({ onboarding: result });
  }
  async function get(req, res) {
    const item = await model.findOne({ _id: req.params.id, workspace: workspace(req) }).lean();
    return item ? res.json({ onboarding: item }) : res.status(404).json({ error: 'Onboarding request not found.' });
  }
  async function verification(req, res) {
    if (!connectionService) return res.status(503).json({ error: 'Google OAuth is not configured.' });
    const item = await model.findOne({ _id: req.params.id, workspace: workspace(req) }).lean();
    if (!item) return res.status(404).json({ error: 'Onboarding request not found.' });
    if (!item.locationResource) return res.status(409).json({ error: 'Create the Google location before checking verification.' });
    let selected; try { selected = await resolve(req, String(item.googleConnection)); } catch (error) { return error instanceof ConnectionResolutionError ? connectionError(res, error) : res.status(502).json({ error: 'Unable to resolve Google connection.' }); }
    const result = await connectionService.withAccessToken(req.user._id, async (token) => ({ state: await profileClient.voiceOfMerchantState(token, item.locationResource), verifications: await profileClient.verifications(token, item.locationResource) }), { workspace: selected.workspaceId, connectionId: selected.connectionId });
    if (result.connectionStatus) return res.status(409).json({ error: 'Google connection is unavailable.', code: result.connectionStatus });
    if (result.providerError) return res.status(502).json({ error: 'Unable to load Google verification state.' });
    const state = result.data?.state?.state || result.data?.state?.voiceOfMerchantState || 'UNKNOWN';
    const status = state === 'VERIFIED' || state === 'COMPLETED' ? 'VERIFIED' : 'PENDING_VERIFICATION';
    const updated = await model.findOneAndUpdate({ _id: item._id, workspace: workspace(req) }, { $set: { verificationState: state, status } }, { new: true }).lean();
    return res.json({ onboarding: updated, state: result.data.state, verifications: result.data.verifications?.verifications || [] });
  }
  async function options(req, res) {
    if (!connectionService) return res.status(503).json({ error: 'Google OAuth is not configured.' });
    const item = await model.findOne({ _id: req.params.id, workspace: workspace(req) }).lean();
    if (!item?.locationResource) return res.status(404).json({ error: 'Created Google location not found.' });
    let selected; try { selected = await resolve(req, String(item.googleConnection)); } catch (error) { return error instanceof ConnectionResolutionError ? connectionError(res, error) : res.status(502).json({ error: 'Unable to resolve Google connection.' }); }
    const result = await connectionService.withAccessToken(req.user._id, (token) => profileClient.verificationOptions(token, item.locationResource, req.body?.languageCode || 'en'), { workspace: selected.workspaceId, connectionId: selected.connectionId });
    if (result.connectionStatus) return res.status(409).json({ error: 'Google connection is unavailable.', code: result.connectionStatus });
    if (result.providerError) return res.status(502).json({ error: 'Unable to load Google verification options.' });
    const verificationOptions = result.data?.options || result.data?.verificationOptions || [];
    const updated = await model.findOneAndUpdate({ _id: item._id, workspace: workspace(req) }, { $set: { verificationOptions } }, { new: true }).lean();
    return res.json({ onboarding: updated, options: verificationOptions });
  }
  async function startVerification(req, res) {
    if (!connectionService) return res.status(503).json({ error: 'Google OAuth is not configured.' });
    const item = await model.findOne({ _id: req.params.id, workspace: workspace(req) }).lean();
    if (!item?.locationResource) return res.status(404).json({ error: 'Created Google location not found.' });
    const method = req.body?.method;
    if (!method || typeof method !== 'object') return res.status(400).json({ error: 'Choose a verification method returned by Google.', code: 'verification_method_required' });
    let selected; try { selected = await resolve(req, String(item.googleConnection)); } catch (error) { return error instanceof ConnectionResolutionError ? connectionError(res, error) : res.status(502).json({ error: 'Unable to resolve Google connection.' }); }
    const result = await connectionService.withAccessToken(req.user._id, (token) => profileClient.verifyLocation(token, item.locationResource, method), { workspace: selected.workspaceId, connectionId: selected.connectionId });
    if (result.connectionStatus) return res.status(409).json({ error: 'Google connection is unavailable.', code: result.connectionStatus });
    if (result.providerError) return res.status(502).json({ error: 'Google could not start verification.' });
    const verificationResource = result.data?.name || result.data?.verification?.name;
    const updated = await model.findOneAndUpdate({ _id: item._id, workspace: workspace(req) }, { $set: { verificationResource, status: 'PENDING_VERIFICATION' } }, { new: true }).lean();
    return res.json({ onboarding: updated, verification: result.data });
  }
  async function completeVerification(req, res) {
    if (!connectionService) return res.status(503).json({ error: 'Google OAuth is not configured.' });
    const item = await model.findOne({ _id: req.params.id, workspace: workspace(req) }).lean();
    if (!item?.verificationResource) return res.status(409).json({ error: 'No pending Google verification was found.' });
    let selected; try { selected = await resolve(req, String(item.googleConnection)); } catch (error) { return error instanceof ConnectionResolutionError ? connectionError(res, error) : res.status(502).json({ error: 'Unable to resolve Google connection.' }); }
    const result = await connectionService.withAccessToken(req.user._id, (token) => profileClient.completeVerification(token, item.verificationResource), { workspace: selected.workspaceId, connectionId: selected.connectionId });
    if (result.connectionStatus) return res.status(409).json({ error: 'Google connection is unavailable.', code: result.connectionStatus });
    if (result.providerError) return res.status(502).json({ error: 'Google could not complete verification.' });
    const updated = await model.findOneAndUpdate({ _id: item._id, workspace: workspace(req) }, { $set: { verificationState: result.data?.state || 'PENDING', status: result.data?.state === 'VERIFIED' ? 'VERIFIED' : 'PENDING_VERIFICATION', verifiedAt: result.data?.state === 'VERIFIED' ? new Date() : undefined } }, { new: true }).lean();
    return res.json({ onboarding: updated, verification: result.data });
  }
  return { accounts, categories, matchingDiagnostic, create, get, verification, options, startVerification, completeVerification, links };
}
