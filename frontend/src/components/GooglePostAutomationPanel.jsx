/* eslint-disable react-hooks/exhaustive-deps */
import { useEffect, useMemo, useState } from 'react';
import { CalendarClock, RefreshCw, Save } from 'lucide-react';
import { Badge, Notice } from './ui';
import PostTargetFields from './PostTargetFields';
import { apiMessage, googlePostAutomationApi } from '../services/api';
import { googleId } from '../services/googlePosts';

const weekdays = [
  ['0', 'Sunday'], ['1', 'Monday'], ['2', 'Tuesday'], ['3', 'Wednesday'],
  ['4', 'Thursday'], ['5', 'Friday'], ['6', 'Saturday'],
];

function scopeFor({ workspaceId, target, connection }) {
  return {
    businessId: workspaceId,
    connectionId: connection?.connectionId,
    accountId: googleId(target?.account),
    locationId: googleId(target?.location),
  };
}

function validTimezone(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}

export default function GooglePostAutomationPanel({ workspaceId, target, setTarget, connection, selectedConnectionId, onChanged }) {
  const complete = Boolean(workspaceId && connection?.connected === true && selectedConnectionId && target?.account?.id && target?.location?.id);
  const [settings, setSettings] = useState(null);
  const [form, setForm] = useState({ automaticPostsEnabled: false, postMode: 'SUGGESTIONS_ONLY', postingFrequency: 'WEEKLY', preferredPostingDays: [], preferredPostingTimes: ['10:00'], timezone: 'UTC', enabledContentCategories: [] });
  const [state, setState] = useState({ loading: false, saving: false, generating: false, error: '', message: '' });
  const [consent, setConsent] = useState(false);
  const scope = useMemo(() => scopeFor({ workspaceId, target, connection: { ...connection, connectionId: selectedConnectionId } }), [workspaceId, target?.account?.id, target?.location?.id, selectedConnectionId]);

  async function load() {
    if (!complete) { setSettings(null); return; }
    setState((current) => ({ ...current, loading: true, error: '' }));
    try {
      const result = await googlePostAutomationApi.settings(scope);
      const value = result.settings ?? {};
      setSettings(value);
      setForm({
        automaticPostsEnabled: value.automaticPostsEnabled === true,
        postMode: value.postMode ?? 'SUGGESTIONS_ONLY',
        postingFrequency: value.postingFrequency ?? 'WEEKLY',
        preferredPostingDays: Array.isArray(value.preferredPostingDays) ? value.preferredPostingDays.map(String) : [],
        preferredPostingTimes: Array.isArray(value.preferredPostingTimes) && value.preferredPostingTimes.length ? value.preferredPostingTimes : ['10:00'],
        timezone: value.timezone ?? 'UTC',
        enabledContentCategories: Array.isArray(value.enabledContentCategories) ? value.enabledContentCategories : [],
      });
      setConsent(value.consentStatus === 'GRANTED' && value.consentVersion === 'v1');
      setState((current) => ({ ...current, loading: false }));
    } catch (error) {
      setState((current) => ({ ...current, loading: false, error: apiMessage(error, 'Unable to load Google Posts automation settings.') }));
    }
  }

  useEffect(() => {
    void load();
    if (!complete) return undefined;
    const timer = setInterval(() => { void load(); }, 30_000);
    return () => clearInterval(timer);
  }, [complete, scope.businessId, scope.connectionId, scope.accountId, scope.locationId]);

  function update(field, value) { setForm((current) => ({ ...current, [field]: value })); }

  async function save(event) {
    event.preventDefault();
    if (!validTimezone(form.timezone)) {
      setState((current) => ({ ...current, error: 'Enter a valid IANA timezone, such as Asia/Kolkata.', message: '' }));
      return;
    }
    if (form.automaticPostsEnabled && !consent) {
      setState((current) => ({ ...current, error: 'Explicit consent is required before enabling Automatic publishing.', message: '' }));
      return;
    }
    setState((current) => ({ ...current, saving: true, error: '', message: '' }));
    try {
      const needsConsent = form.automaticPostsEnabled && !(settings?.consentStatus === 'GRANTED' && settings?.consentVersion === 'v1');
      if (needsConsent) await googlePostAutomationApi.consentSettings({ ...scope, consent: true, consentVersion: 'v1' });
      const result = await googlePostAutomationApi.updateSettings({
        ...scope,
        ...form,
        preferredPostingDays: form.preferredPostingDays.map(Number),
        preferredPostingTimes: form.preferredPostingTimes,
        enabledContentCategories: form.enabledContentCategories,
        consent,
      });
      setSettings(result.settings);
      setState((current) => ({ ...current, saving: false, message: 'Automation settings saved.' }));
      onChanged?.(result.settings);
    } catch (error) {
      setState((current) => ({ ...current, saving: false, error: apiMessage(error, 'Unable to save automation settings.') }));
    }
  }

  async function revoke() {
    setState((current) => ({ ...current, saving: true, error: '', message: '' }));
    try {
      const result = await googlePostAutomationApi.revokeSettings(scope);
      setSettings(result.settings);
      setForm((current) => ({ ...current, automaticPostsEnabled: false, postMode: 'SUGGESTIONS_ONLY' }));
      setConsent(false);
      setState((current) => ({ ...current, saving: false, message: 'Automatic publishing disabled and consent revoked.' }));
      onChanged?.(result.settings);
    } catch (error) {
      setState((current) => ({ ...current, saving: false, error: apiMessage(error, 'Unable to revoke consent.') }));
    }
  }

  async function generateWeekly() {
    setState((current) => ({ ...current, generating: true, error: '', message: '' }));
    try {
      const result = await googlePostAutomationApi.generateWeekly(scope);
      setState((current) => ({ ...current, generating: false, message: `${result.drafts?.length ?? 0} weekly draft(s) generated.` }));
      onChanged?.(settings);
    } catch (error) {
      setState((current) => ({ ...current, generating: false, error: apiMessage(error, 'Unable to generate weekly drafts.') }));
    }
  }

  if (!complete) return <section className="card post-automation-panel" aria-label="Google Posts automation"><div className="section-intro"><h2>Google Posts Automation</h2><p>Select a connected Google account and location to configure automation.</p></div><PostTargetFields target={target} onChange={setTarget} /></section>;
  const automatic = form.automaticPostsEnabled && form.postMode === 'AUTOMATIC';
  const inconsistent = form.automaticPostsEnabled !== (form.postMode === 'AUTOMATIC') || (automatic && !consent);
  return <section className="card post-automation-panel" aria-label="Google Posts automation">
    <div className="post-automation-heading"><div className="section-intro"><h2>Google Posts Automation</h2><p>{automatic ? 'AI drafts are scheduled for background publishing after validation and consent.' : 'Suggestions only: AI drafts are prepared for your review and are not published automatically.'}</p></div><Badge tone={automatic ? 'success' : 'neutral'}>{automatic ? 'Automatic publishing' : 'Suggestions only'}</Badge></div>
    {inconsistent && <Notice tone="warning">Automatic publishing is not active until the mode, consent and connection settings are all valid.</Notice>}
    {state.error && <Notice tone="error">{state.error}</Notice>}{state.message && <Notice tone="success">{state.message}</Notice>}
    {settings?.generationStatus && <div className="post-scheduler-card" aria-live="polite"><div className="post-scheduler-heading"><div><strong>Background scheduler</strong><span>Latest generation activity and upcoming work</span></div><Badge tone={settings.generationStatus.lastResult === 'SUCCESS' ? 'success' : settings.generationStatus.lastResult === 'FAILED' ? 'warning' : 'neutral'}>{settings.generationStatus.lastResult || 'Waiting'}</Badge></div><dl className="post-scheduler-grid">
      <div><dt>Last run</dt><dd>{settings.generationStatus.lastRunAt ? new Date(settings.generationStatus.lastRunAt).toLocaleString() : 'Not run yet'}</dd></div>
      <div><dt>Result</dt><dd>{settings.generationStatus.lastResult || 'Waiting'}</dd></div>
      <div><dt>Last successful run</dt><dd>{settings.generationStatus.lastSuccessAt ? new Date(settings.generationStatus.lastSuccessAt).toLocaleString() : 'None yet'}</dd></div>
      <div><dt>Next check</dt><dd>{settings.generationStatus.nextExpectedRunAt ? new Date(settings.generationStatus.nextExpectedRunAt).toLocaleString() : 'Not scheduled'}</dd></div>
      <div><dt>Next generation</dt><dd>{settings.generationStatus.nextGenerationAt ? new Date(settings.generationStatus.nextGenerationAt).toLocaleString() : 'No draft scheduled'}</dd></div>
      <div><dt>Next publication</dt><dd>{settings.generationStatus.nextPublicationAt ? new Date(settings.generationStatus.nextPublicationAt).toLocaleString() : 'None queued'}</dd></div>
    </dl>{settings.generationStatus.lastError && <Notice tone="error">{settings.generationStatus.lastError}</Notice>}</div>}
    <form onSubmit={save} className="post-automation-form">
      <div className="post-automation-fields">
        <label className="field"><span>Mode</span><select value={form.postMode} onChange={(event) => update('postMode', event.target.value)}><option value="SUGGESTIONS_ONLY">Suggestions only</option><option value="AUTOMATIC">Automatic publishing</option></select></label>
        <label className="field"><span>Posting frequency</span><select value={form.postingFrequency} onChange={(event) => update('postingFrequency', event.target.value)}><option value="WEEKLY">Weekly</option><option value="CUSTOM">Custom</option></select></label>
        <label className="field"><span>IANA timezone</span><input value={form.timezone} onChange={(event) => update('timezone', event.target.value)} placeholder="America/New_York" /></label>
        <label className="field"><span>Posting times</span><input value={form.preferredPostingTimes.join(', ')} onChange={(event) => update('preferredPostingTimes', event.target.value.split(',').map((value) => value.trim()).filter(Boolean))} placeholder="10:00, 15:30" /></label>
      </div>
      <fieldset className="post-weekday-field"><legend>Posting weekdays</legend><div className="post-weekday-grid">{weekdays.map(([value, label]) => <label className="post-weekday-option" key={value}><input type="checkbox" checked={form.preferredPostingDays.includes(value)} onChange={(event) => update('preferredPostingDays', event.target.checked ? [...form.preferredPostingDays, value] : form.preferredPostingDays.filter((day) => day !== value))} /><span>{label}</span></label>)}</div></fieldset>
      <label className="field post-categories-field"><span>Content categories</span><input value={form.enabledContentCategories.join(', ')} onChange={(event) => update('enabledContentCategories', event.target.value.split(',').map((value) => value.trim()).filter(Boolean))} placeholder="Updates, Events, Offers" /></label>
      <div className="post-automation-options">
        <label className="post-checkbox-row"><input type="checkbox" checked={form.automaticPostsEnabled} onChange={(event) => update('automaticPostsEnabled', event.target.checked)} /><span><strong>Enable Automatic Publishing</strong><small>Requires explicit consent and a valid linked Google location.</small></span></label>
        <label className="post-checkbox-row"><input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} /><span><strong>Consent to automatic Google Post publishing</strong><small>Consent version: {settings?.consentVersion ?? 'not recorded'}</small></span></label>
      </div>
      <div className="post-automation-actions"><button className="button button-primary" type="submit" disabled={state.saving || state.loading}><Save size={16} /> {state.saving ? 'Saving...' : 'Save settings'}</button><button className="button button-secondary" type="button" onClick={generateWeekly} disabled={state.generating || state.loading}><CalendarClock size={16} /> {state.generating ? 'Generating...' : 'Generate weekly drafts'}</button>{consent && <button className="button button-quiet" type="button" onClick={revoke} disabled={state.saving}><RefreshCw size={16} /> Revoke consent</button>}</div>
    </form>
  </section>;
}
