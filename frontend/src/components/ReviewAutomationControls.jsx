import { useState } from 'react';
import { aiSettingsApi, apiMessage } from '../services/api';

export default function ReviewAutomationControls({ settings, onSaved }) {
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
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
    <p>Configure workspace review synchronization and AI draft generation.</p>
    <label className="consent-box"><input type="checkbox" checked={settings.syncEnabled === true} disabled={saving} onChange={(e) => update({ syncEnabled: e.target.checked })} /><span>Automatic Review Sync <small>Checks linked locations on the configured schedule.</small></span></label>
    <label className="consent-box"><input type="checkbox" checked={settings.aiDraftGenerationEnabled !== false} disabled={saving} onChange={(e) => update({ aiDraftGenerationEnabled: e.target.checked })} /><span>AI Reply Generation <small>Creates suggestions for eligible synced reviews.</small></span></label>
    <p className="field-help">Automatic publishing is disabled; generated replies remain drafts for manual approval.</p>
    {message && <p role="status" className="ai-settings-success">{message}</p>}{error && <p role="alert" className="ai-settings-alert">{error}</p>}
  </section>;
}
