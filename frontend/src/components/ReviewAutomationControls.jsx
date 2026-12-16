import { useEffect, useState } from 'react';
import { aiSettingsApi, apiMessage } from '../services/api';
import { reviewReplyModeState } from '../services/reviewReplySettings';

export default function ReviewAutomationControls({ settings, onSaved }) {
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [publishing, setPublishing] = useState(null);
  const modeState = reviewReplyModeState(settings);
  useEffect(() => { let active = true; aiSettingsApi.getPublishingStatus().then((value) => { if (active) setPublishing(value); }).catch(() => {}); return () => { active = false; }; }, [settings.updatedAt]);
  const update = async (changes) => {
    setSaving(true); setMessage(''); setError('');
    try {
      const response = await aiSettingsApi.updateReviewReplies({
        reviewReplyMode: 'SUGGESTIONS_ONLY',
        syncEnabled: settings.syncEnabled ?? false,
        aiDraftGenerationEnabled: settings.aiDraftGenerationEnabled !== false,
        ...changes,
      });
      onSaved(response.settings); setMessage('Saved.');
    } catch (e) { setError(apiMessage(e, 'Unable to save review automation settings.')); }
    finally { setSaving(false); }
  };
  return <section className="card automation-controls" aria-labelledby="review-automation-title">
    <h2 id="review-automation-title">Review Automation</h2>
    <p>Configure workspace review synchronization, AI drafts, and reply publishing.</p>
    <label className="consent-box"><input type="checkbox" checked={settings.syncEnabled === true} disabled={saving} onChange={(e) => update({ syncEnabled: e.target.checked })} /><span>Automatic Review Sync <small>Checks linked locations on the configured schedule.</small></span></label>
    <label className="consent-box"><input type="checkbox" checked={settings.aiDraftGenerationEnabled !== false} disabled={saving} onChange={(e) => update({ aiDraftGenerationEnabled: e.target.checked })} /><span>AI Reply Generation <small>Creates suggestions for eligible synced reviews.</small></span></label>
    <label className="consent-box"><input type="checkbox" checked={settings.reviewReplyMode === 'AUTOMATIC' && settings.automaticRepliesEnabled === true} disabled={saving} onChange={(e) => update(e.target.checked ? { reviewReplyMode: 'AUTOMATIC', automaticRepliesEnabled: true, consent: true } : { reviewReplyMode: 'SUGGESTIONS_ONLY', automaticRepliesEnabled: false })} /><span>Automatic Replies <small>Publishes only eligible replies after explicit consent. The server flag must also be enabled.</small></span></label>
    <p className="field-help">Status: {modeState.badge}{settings.consentStatus === 'GRANTED' && settings.consentVersion ? ` · Consent ${settings.consentVersion}` : ' · Consent not valid'}{publishing && ` · Latest operation: ${publishing.status.toLowerCase()}`}</p>
    {modeState.warning && <p role="alert" className="ai-settings-alert">{modeState.warning}</p>}
    {publishing?.historicalFailures > 0 && <p role="status" className="field-help">{publishing.historicalFailures} historical publishing failure{publishing.historicalFailures === 1 ? '' : 's'}.</p>}
    {publishing?.recovered > 0 && <p role="status" className="field-help">{publishing.recovered} later confirmed repl{publishing.recovered === 1 ? 'y' : 'ies'}.</p>}
    {publishing?.notFound > 0 && <p role="status" className="field-help">{publishing.notFound} historical failure{publishing.notFound === 1 ? '' : 's'} were not found by Google.</p>}
    {publishing?.actionableUnresolvedVerified === true && <p role="status" className="field-help">Currently actionable unresolved replies: {publishing.actionableUnresolved}.</p>}
    {publishing?.actionableUnresolvedVerified === false && <p role="status" className="field-help">Currently actionable unresolved replies: unavailable.</p>}
    {publishing?.uncertain > 0 && <p role="alert" className="ai-settings-alert">{publishing.uncertain} uncertain publishing operation{publishing.uncertain === 1 ? '' : 's'} require reconciliation.</p>}
    {message && <p role="status" className="ai-settings-success">{message}</p>}{error && <p role="alert" className="ai-settings-alert">{error}</p>}
  </section>;
}
