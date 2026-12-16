import { GeminiInvalidKeyError, GeminiModelError, GeminiMissingKeyError, GeminiQuotaError, GeminiRateLimitError, GeminiResponseError, GeminiTimeoutError, createGeminiService } from '../services/geminiService.js';
import { selectRelevantGoogleKeywords } from '../services/googlePostGenerationService.js';

const types = new Set(['Business update', 'Offer announcement', 'Event promotion', 'Review reply']);
const tones = new Set(['Professional', 'Friendly', 'Conversational', 'Enthusiastic']);
const maxDescription = 2000;
export function promptFor({ description, contentType, tone, relevantKeywords = [] }) {
  const keywordInstruction = relevantKeywords.length
    ? ` Relevant Google search phrases from the selected location's Analytics data: ${JSON.stringify(relevantKeywords)}. Use at most one or two phrases naturally when they fit the business brief and content type; do not list, repeat, or force them, and omit any that do not fit. These phrases are context cues, not facts or claims.`
    : '';
  return `Return ONLY valid JSON with exactly these keys: content (string), suggestedCta (string or null). Write a Google Business Profile ${contentType.toLowerCase()} for this business. Tone: ${tone}. Business brief: ${description}. Follow Google Business Profile content requirements: be accurate, useful, concise, avoid prohibited or misleading content, and do not invent prices, dates, claims, links, or facts. Keep content under 1,500 characters. Use suggestedCta only when a suitable CTA is natural; otherwise null.${keywordInstruction}`;
}
export function createAiController(config, service = createGeminiService(config), dependencies = {}) {
  return { generate: async (req, res) => {
    const { description, contentType, tone } = req.body ?? {};
    if (typeof description !== 'string' || !description.trim() || description.trim().length > maxDescription || !types.has(contentType) || !tones.has(tone)) return res.status(400).json({ error: 'Provide a business description up to 2,000 characters, a supported content type, and tone.' });
    const requestedScope = { connectionId: req.body?.connectionId, accountId: req.body?.accountId, locationId: req.body?.locationId };
    const hasScope = Object.values(requestedScope).some(Boolean);
    let relevantKeywords = [];
    if (hasScope) {
      if (Object.values(requestedScope).some((value) => typeof value !== 'string' || !value.trim())) return res.status(400).json({ error: 'A complete Google connection, account and location selection is required for keyword context.', code: 'invalid_google_scope' });
      const workspace = req.workspace?.workspace?._id ?? req.tenant?.businessId ?? req.user?.activeWorkspace;
      const scope = { workspace, googleConnection: requestedScope.connectionId, accountId: requestedScope.accountId, locationId: requestedScope.locationId };
      if (!workspace || typeof dependencies.resolveScope !== 'function' || !await dependencies.resolveScope(scope)) return res.status(403).json({ error: 'The selected Google location is not linked to this workspace.', code: 'location_not_linked' });
      if (dependencies.keywordContextLoader) {
        try {
          const rows = await dependencies.keywordContextLoader({ userId: req.user._id, ...scope, timezone: req.body?.timezone || 'UTC' });
          relevantKeywords = selectRelevantGoogleKeywords(rows, [description.trim(), contentType, tone]);
        } catch (error) {
          dependencies.logger?.warn?.('AI Studio keyword context unavailable', { workspace: String(workspace), locationId: requestedScope.locationId, code: error?.code ?? 'keyword_context_unavailable' });
        }
      }
    }
    let raw;
    try { raw = await service.generate(promptFor({ description: description.trim(), contentType, tone, relevantKeywords }), req.signal); }
    catch (error) {
      if (error instanceof GeminiMissingKeyError) return res.status(503).json({ error: 'Gemini AI is not configured on the backend.', code: 'ai_missing_key' });
      if (error instanceof GeminiInvalidKeyError) return res.status(502).json({ error: 'Gemini rejected the configured API key.', code: 'ai_invalid_key' });
      if (error instanceof GeminiQuotaError) return res.status(429).json({ error: 'Gemini free-tier quota is exhausted. Try again later or review your Gemini quota.', code: 'ai_quota_exhausted' });
      if (error instanceof GeminiRateLimitError) return res.status(429).json({ error: 'Gemini rate limit reached. Try again shortly.', code: 'ai_rate_limited' });
      if (error instanceof GeminiModelError) return res.status(503).json({ error: 'The configured Gemini model is unavailable.', code: 'ai_model_unavailable' });
      if (error instanceof GeminiTimeoutError) return res.status(504).json({ error: 'Gemini took too long to generate content.', code: 'ai_timeout' });
      if (error instanceof GeminiResponseError) return res.status(502).json({ error: 'Gemini returned an invalid generation. Try again.', code: 'ai_malformed_response' });
      return res.status(502).json({ error: 'AI generation failed. Try again.', code: 'ai_failed' });
    }
    let result; try { result = JSON.parse(raw); } catch { return res.status(502).json({ error: 'Gemini returned an invalid generation. Try again.', code: 'ai_malformed_response' }); }
    if (typeof result?.content !== 'string' || !result.content.trim() || result.content.length > 1500 || (result.suggestedCta !== null && typeof result.suggestedCta !== 'string')) return res.status(502).json({ error: 'Gemini returned an invalid generation. Try again.', code: 'ai_malformed_response' });
    return res.json({ content: result.content.trim(), suggestedCta: result.suggestedCta?.trim() || null, contentType, tone });
  } };
}
