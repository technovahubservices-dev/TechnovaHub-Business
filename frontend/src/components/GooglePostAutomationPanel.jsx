/* eslint-disable react-hooks/exhaustive-deps */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CalendarClock, Plus, RefreshCw, Save, X } from 'lucide-react';
import { Badge, Notice } from './ui';
import PostTargetFields from './PostTargetFields';
import { apiMessage, googlePostAutomationApi, instagramApi } from '../services/api';
import { googleId, googlePosts } from '../services/googlePosts';
import { formatConfiguredTime, formatZonedDateTime, timePartsFrom24Hour, timeTo24Hour } from '../services/googlePostTime';
import GooglePostMediaLibrary from './GooglePostMediaLibrary';
import GooglePostMediaPicker from './GooglePostMediaPicker';

const weekdays = [
  ['0', 'Sunday'], ['1', 'Monday'], ['2', 'Tuesday'], ['3', 'Wednesday'],
  ['4', 'Thursday'], ['5', 'Friday'], ['6', 'Saturday'],
];

const developmentWeeklySchedulerBypass = import.meta.env.DEV
  && import.meta.env.VITE_TECHNOVAHUB_DEV_WEEKLY_SCHEDULER_BYPASS === 'true';
const developmentWeeklyAutomationTestEnabled = import.meta.env.DEV
  && import.meta.env.VITE_TECHNOVAHUB_DEV_WEEKLY_AUTOMATION_TEST === 'true';
const productionWeeklyAutomationTestEnabled = import.meta.env.VITE_TECHNOVAHUB_PROD_WEEKLY_AUTOMATION_TEST === 'true';
const minimumGenerationLeadTimeMinutes = developmentWeeklySchedulerBypass ? 1 : 15;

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

function formFromSettings(value = {}) {
  return {
    publishToGoogle: value.publishToGoogle !== false,
    publishToInstagram: value.publishToInstagram === true,
    instagramConnection: value.instagramConnection ? String(value.instagramConnection) : '',
    automaticPostsEnabled: value.automaticPostsEnabled === true,
    imageAutomationEnabled: value.imageAutomationEnabled === true,
    postMode: value.postMode ?? 'SUGGESTIONS_ONLY',
    postingFrequency: value.postingFrequency ?? 'WEEKLY',
    preferredPostingDays: Array.isArray(value.preferredPostingDays) ? value.preferredPostingDays.map(String) : [],
    preferredPostingTimes: Array.isArray(value.preferredPostingTimes) && value.preferredPostingTimes.length ? value.preferredPostingTimes : ['10:00'],
    generationLeadTimeMinutes: Number.isInteger(Number(value.generationLeadTimeMinutes)) ? Number(value.generationLeadTimeMinutes) : 1440,
    timezone: value.timezone ?? 'UTC',
    enabledContentCategories: Array.isArray(value.enabledContentCategories) ? value.enabledContentCategories : [],
  };
}

export default function GooglePostAutomationPanel({ workspaceId, target, setTarget, connection, selectedConnectionId, workspaceRole, onChanged }) {
  const targetAccountId = googleId(target?.account);
  const targetLocationId = googleId(target?.location);
  const complete = Boolean(workspaceId && connection?.connected === true && selectedConnectionId && targetAccountId && targetLocationId);
  const [settings, setSettings] = useState(null);
  const [form, setForm] = useState({ publishToGoogle: true, publishToInstagram: false, instagramConnection: '', automaticPostsEnabled: false, imageAutomationEnabled: false, postMode: 'SUGGESTIONS_ONLY', postingFrequency: 'WEEKLY', preferredPostingDays: [], preferredPostingTimes: ['10:00'], generationLeadTimeMinutes: 1440, timezone: 'UTC', enabledContentCategories: [] });
  const [instagramState, setInstagramState] = useState({ loading: false, error: '', connections: [] });
  const [state, setState] = useState({ loading: false, saving: false, generating: false, recovering: false, weeklyTesting: false, error: '', errorCode: '', message: '' });
  const [recoveryResponse, setRecoveryResponse] = useState(null);
  const testGenerationInFlight = useRef(false);
  const [consent, setConsent] = useState(false);
  const [oneTimeSchedules, setOneTimeSchedules] = useState([]);
  const [oneTime, setOneTime] = useState({ localDate: '', localTime: '', category: 'STANDARD', instructions: '', mediaId: '' });
  const settingsLoadRef = useRef({ sequence: 0, controller: null });
  const selectOneTimeMedia = useCallback((mediaId) => setOneTime((current) => ({ ...current, mediaId })), []);
  const scope = useMemo(() => scopeFor({ workspaceId, target, connection: { ...connection, connectionId: selectedConnectionId } }), [workspaceId, targetAccountId, targetLocationId, selectedConnectionId]);
  const instagramConnections = instagramState.connections.filter((item) => item.status === 'CONNECTED' && item.instagramAccountId);
  const selectedInstagramConnection = instagramConnections.find((item) => item.connectionId === form.instagramConnection) || instagramConnections[0];

  async function load() {
    const sequence = settingsLoadRef.current.sequence + 1;
    settingsLoadRef.current.sequence = sequence;
    settingsLoadRef.current.controller?.abort();
    if (!complete) { settingsLoadRef.current.controller = null; setSettings(null); return; }
    const controller = new AbortController();
    settingsLoadRef.current.controller = controller;
    setState((current) => ({ ...current, loading: true, error: '', errorCode: '' }));
    try {
      const [result, scheduleResult] = await Promise.all([googlePostAutomationApi.settings(scope, controller.signal), googlePostAutomationApi.oneTimeSchedules(scope, controller.signal)]);
      if (controller.signal.aborted || settingsLoadRef.current.sequence !== sequence) return;
      const value = result.settings ?? {};
      setSettings(value);
      setOneTimeSchedules(scheduleResult.schedules ?? []);
      setForm(formFromSettings(value));
      setConsent(value.consentStatus === 'GRANTED' && value.consentVersion === 'v1');
      setState((current) => ({ ...current, loading: false }));
    } catch (error) {
      if (controller.signal.aborted || settingsLoadRef.current.sequence !== sequence) return;
      setState((current) => ({ ...current, loading: false, error: apiMessage(error, 'Unable to load Google Posts automation settings.'), errorCode: error.response?.data?.code || '' }));
    } finally {
      if (!controller.signal.aborted && settingsLoadRef.current.sequence === sequence) settingsLoadRef.current.controller = null;
    }
  }

  async function linkSelectedLocation() {
    setState((current) => ({ ...current, saving: true, error: '', errorCode: '', message: '' }));
    try {
      await googlePosts.link(target, selectedConnectionId);
      setState((current) => ({ ...current, saving: false, message: 'Google location linked to this workspace connection.' }));
      await load();
    } catch (error) {
      setState((current) => ({ ...current, saving: false, error: apiMessage(error, 'Unable to link the selected Google location.'), errorCode: error.response?.data?.code || '' }));
    }
  }

  useEffect(() => {
    void load();
    if (!complete) return undefined;
    const timer = setInterval(() => { void load(); }, 30_000);
    return () => {
      clearInterval(timer);
      settingsLoadRef.current.sequence += 1;
      settingsLoadRef.current.controller?.abort();
      settingsLoadRef.current.controller = null;
    };
  }, [complete, scope.businessId, scope.connectionId, scope.accountId, scope.locationId]);

  useEffect(() => {
    if (!complete) { setInstagramState({ loading: false, error: '', connections: [] }); return undefined; }
    const controller = new AbortController();
    setInstagramState((current) => ({ ...current, loading: true, error: '' }));
    instagramApi.status(controller.signal).then((value) => {
      const connections = Array.isArray(value?.connections) ? value.connections : [];
      setInstagramState({ loading: false, error: '', connections });
      setForm((current) => current.instagramConnection || !connections.length ? current : ({ ...current, instagramConnection: connections.find((item) => item.status === 'CONNECTED')?.connectionId || '' }));
    }).catch((error) => {
      if (error?.code === 'ERR_CANCELED' || error?.name === 'CanceledError' || controller.signal.aborted) return;
      setInstagramState({ loading: false, error: apiMessage(error, 'Unable to load Instagram connection status.'), connections: [] });
    });
    return () => controller.abort();
  }, [complete, workspaceId]);

  function update(field, value) { setForm((current) => ({ ...current, [field]: value })); }

  function updatePostingTime(index, part, value) {
    setForm((current) => {
      const times = [...current.preferredPostingTimes];
      const parts = timePartsFrom24Hour(times[index]) ?? { hour: '10', minute: '00', period: 'AM' };
      const updated = { ...parts, [part]: value };
      const internalTime = timeTo24Hour(updated);
      if (internalTime) times[index] = internalTime;
      return { ...current, preferredPostingTimes: times };
    });
  }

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
    if (form.publishToInstagram && (!selectedInstagramConnection || !form.publishToGoogle)) {
      setState((current) => ({ ...current, error: !form.publishToGoogle ? 'Instagram publishing requires Google Business Profile publishing to remain enabled for the shared Drive media.' : 'Connect an Instagram Professional account before enabling Instagram publishing.', message: '' }));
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
         generationLeadTimeMinutes: Number(form.generationLeadTimeMinutes),
        enabledContentCategories: form.enabledContentCategories,
        imageAutomationEnabled: form.imageAutomationEnabled,
         publishToGoogle: form.publishToGoogle,
         publishToInstagram: form.publishToInstagram,
         instagramConnection: form.publishToInstagram ? (form.instagramConnection || selectedInstagramConnection?.connectionId) : form.instagramConnection,
        consent,
      });
      let persisted = result.settings ?? null;
      let refreshError = '';
      try {
        const refreshed = await googlePostAutomationApi.settings(scope);
        persisted = refreshed.settings ?? persisted;
      } catch (error) {
        refreshError = apiMessage(error, 'Settings were saved, but the latest scheduler status could not be refreshed.');
      }
      if (persisted) {
        setSettings(persisted);
        setForm(formFromSettings(persisted));
        setConsent(persisted.consentStatus === 'GRANTED' && persisted.consentVersion === 'v1');
      }
      setState((current) => ({ ...current, saving: false, error: refreshError, message: refreshError ? 'Settings saved. Scheduler information may be out of date.' : 'Automation settings saved.' }));
      onChanged?.(persisted);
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

  async function generateTestDraft() {
    if (testGenerationInFlight.current || state.generating || state.loading) return;
    if (!window.confirm('Generate one test draft? This may consume your daily Gemini and image-generation quota.')) return;
    testGenerationInFlight.current = true;
    setState((current) => ({ ...current, generating: true, error: '', message: '' }));
    try {
      const result = await googlePostAutomationApi.generateTest(scope);
      setState((current) => ({ ...current, generating: false, message: result.deduplicated ? 'The one-time test draft already exists; no additional generation was performed.' : 'One-time test draft generated successfully and is ready for review.' }));
      onChanged?.(settings);
    } catch (error) {
      setState((current) => ({ ...current, generating: false, error: apiMessage(error, 'Unable to generate the one-time test draft.') }));
    } finally {
      testGenerationInFlight.current = false;
    }
  }

  async function runWeeklyAutomationTest() {
    if (!(developmentWeeklyAutomationTestEnabled || productionWeeklyAutomationTestEnabled) || state.weeklyTesting || state.loading || workspaceRole !== 'business_owner') return;
    const productionTest = productionWeeklyAutomationTestEnabled;
    const confirmation = productionTest
      ? 'Run the authorized production weekly automation test? It will generate one caption and one branded image, auto-approve only this test draft after validation, and schedule Google and Instagram publishing using the existing consent and connected-account settings.'
      : 'Run the development weekly automation test? It will generate one caption and one branded image as a draft for review. Nothing will be published automatically.';
    if (!window.confirm(confirmation)) return;
    setState((current) => ({ ...current, weeklyTesting: true, error: '', errorCode: '', message: '' }));
    setRecoveryResponse(null);
    try {
      const result = productionWeeklyAutomationTestEnabled
        ? await googlePostAutomationApi.runProductionWeeklyAutomationTest(scope)
        : await googlePostAutomationApi.runWeeklyAutomationTest(scope);
      setRecoveryResponse(result);
      const message = result.deduplicated
        ? 'The weekly automation test already exists; no duplicate generation or publication schedule was created.'
        : productionTest
          ? `Production weekly automation test queued (${result.status || 'QUEUED'}). Google and Instagram publication are scheduled through the existing workers; provider publication is not yet confirmed.`
          : 'Development weekly automation test completed. The draft and branded image are ready for review; nothing was published.';
      setState((current) => ({ ...current, weeklyTesting: false, message }));
      await load();
      onChanged?.(settings);
    } catch (error) {
      setState((current) => ({ ...current, weeklyTesting: false, error: apiMessage(error, 'The weekly automation test could not be completed.'), errorCode: error.response?.data?.code || '' }));
      setRecoveryResponse(error.response?.data || null);
    }
  }

  async function scheduleOneTime(event) {
    event.preventDefault();
    if (!oneTime.localDate || !oneTime.localTime) { setState((current) => ({ ...current, error: 'Choose a publication date and time.' })); return; }
    setState((current) => ({ ...current, saving: true, error: '', message: '' }));
    try {
      const result = await googlePostAutomationApi.createOneTimeSchedule({ ...scope, timezone: form.timezone, ...oneTime, ...(oneTime.mediaId ? { mediaId: oneTime.mediaId } : {}) });
      setOneTimeSchedules((current) => [...current, result.schedule].filter(Boolean));
      setState((current) => ({ ...current, saving: false, message: result.deduplicated ? 'This one-time schedule already exists.' : 'One-time automatic post scheduled.' }));
    } catch (error) { setState((current) => ({ ...current, saving: false, error: apiMessage(error, 'Unable to create one-time schedule.') })); }
  }

  async function cancelOneTime(schedule) {
    if (!window.confirm('Cancel this one-time automatic post?')) return;
    try { const result = await googlePostAutomationApi.cancelOneTimeSchedule(schedule._id, scope); setOneTimeSchedules((current) => current.map((item) => item._id === schedule._id ? result.schedule : item)); } catch (error) { setState((current) => ({ ...current, error: apiMessage(error, 'Unable to cancel one-time schedule.') })); }
  }

  if (!complete) return <section className="card post-automation-panel" aria-label="Google Posts automation"><div className="section-intro"><h2>Google Posts Automation</h2><p>Select a connected Google account and location to configure automation.</p></div><PostTargetFields target={target} onChange={setTarget} /><GooglePostMediaLibrary workspaceId={workspaceId} target={target} selectedConnectionId={selectedConnectionId} workspaceRole={workspaceRole} /></section>;
  const automatic = form.automaticPostsEnabled && form.postMode === 'AUTOMATIC';
  const inconsistent = form.automaticPostsEnabled !== (form.postMode === 'AUTOMATIC') || (automatic && !consent);
  return <section className="card post-automation-panel" aria-label="Google Posts automation">
    <div className="post-automation-heading"><div className="section-intro"><h2>Google Posts Automation</h2><p>{automatic ? 'AI drafts are scheduled for background publishing after validation and consent.' : 'Suggestions only: AI drafts are prepared for your review and are not published automatically.'}</p></div><Badge tone={automatic ? 'success' : 'neutral'}>{automatic ? 'Automatic publishing' : 'Suggestions only'}</Badge></div>
    {inconsistent && <Notice tone="warning">Automatic publishing is not active until the mode, consent and connection settings are all valid.</Notice>}
    {state.error && <Notice tone="error" action={state.errorCode === 'location_not_linked' && target?.business?.isOwner ? <button type="button" className="button button-secondary button-small" onClick={() => void linkSelectedLocation()} disabled={state.saving}>Link selected location</button> : undefined}>{state.error}</Notice>}{state.message && <Notice tone="success">{state.message}</Notice>}
    {settings?.generationStatus && <div className="post-scheduler-card" aria-live="polite"><div className="post-scheduler-heading"><div><strong>Background scheduler</strong><span>Times shown in {form.timezone}</span></div><Badge tone={settings.generationStatus.lastResult === 'SUCCESS' ? 'success' : settings.generationStatus.lastResult === 'FAILED' ? 'warning' : 'neutral'}>{settings.generationStatus.lastResult === 'NO_DUE_SLOTS' ? 'No due slot' : settings.generationStatus.lastResult || 'Waiting'}</Badge></div>{settings.weeklyAllowance && <p className="muted">This week: {settings.weeklyAllowance.textRemaining} Gemini allowance and {settings.weeklyAllowance.imageRemaining} image allowance remaining.</p>}<dl className="post-scheduler-grid">
      <div><dt>Last run</dt><dd>{settings.generationStatus.lastRunAt ? formatZonedDateTime(settings.generationStatus.lastRunAt, form.timezone) : 'Not run yet'}</dd></div>
      <div><dt>Result</dt><dd>{settings.generationStatus.lastResult || 'Waiting'}</dd></div>
      <div><dt>Last successful run</dt><dd>{settings.generationStatus.lastSuccessAt ? formatZonedDateTime(settings.generationStatus.lastSuccessAt, form.timezone) : 'None yet'}</dd></div>
      <div><dt>Next check</dt><dd>{settings.generationStatus.nextExpectedRunAt ? formatZonedDateTime(settings.generationStatus.nextExpectedRunAt, form.timezone) : 'Not scheduled'}</dd></div>
      <div><dt>Next configured generation</dt><dd>{(settings.generationStatus.nextConfiguredGenerationAt ?? settings.generationStatus.nextGenerationAt) ? formatZonedDateTime(settings.generationStatus.nextConfiguredGenerationAt ?? settings.generationStatus.nextGenerationAt, form.timezone) : 'No generation slot configured'}</dd></div>
      <div><dt>Next configured publication</dt><dd>{settings.generationStatus.nextConfiguredPublicationAt ? formatZonedDateTime(settings.generationStatus.nextConfiguredPublicationAt, form.timezone) : 'No configured publication slot'}</dd></div>
      <div><dt>Earliest queued publication</dt><dd>{(settings.generationStatus.earliestQueuedPublicationAt ?? settings.generationStatus.nextPublicationAt) ? formatZonedDateTime(settings.generationStatus.earliestQueuedPublicationAt ?? settings.generationStatus.nextPublicationAt, form.timezone) : 'None queued'}</dd></div>
    </dl>{settings.generationStatus.lastError && <Notice tone="error">{settings.generationStatus.lastError}</Notice>}</div>}
    <form onSubmit={save} className="post-automation-form">
      <div className="post-automation-fields">
        <label className="field"><span>Mode</span><select value={form.postMode} onChange={(event) => update('postMode', event.target.value)}><option value="SUGGESTIONS_ONLY">Suggestions only</option><option value="AUTOMATIC">Automatic publishing</option></select></label>
        <label className="field"><span>Posting frequency</span><select value={form.postingFrequency} onChange={(event) => update('postingFrequency', event.target.value)}><option value="WEEKLY">Weekly</option>{form.postingFrequency === 'CUSTOM' && <option value="CUSTOM" disabled>Custom (unsupported for recurring AI)</option>}</select></label>
        <label className="field"><span>IANA timezone</span><input value={form.timezone} onChange={(event) => update('timezone', event.target.value)} placeholder="America/New_York" /></label>
        <label className="field"><span>Generation lead time (minutes)</span><input type="number" min={minimumGenerationLeadTimeMinutes} max="1440" step="1" value={form.generationLeadTimeMinutes} onChange={(event) => update('generationLeadTimeMinutes', event.target.value)} /><small>Default: 1440 minutes (24 hours). Minimum: {minimumGenerationLeadTimeMinutes} minute{minimumGenerationLeadTimeMinutes === 1 ? '' : 's'}{developmentWeeklySchedulerBypass ? ' (development scheduler test mode).' : '.'}</small></label>
        <div className="field post-times-field"><span>Posting times <small>({form.timezone} local time)</small></span><div className="post-time-list">{form.preferredPostingTimes.map((value, index) => {
          const parts = timePartsFrom24Hour(value) ?? { hour: '10', minute: '00', period: 'AM' };
          return <div className="post-time-row" key={`posting-time-${index}`}>
            <select aria-label={`Posting time ${index + 1} hour`} value={parts.hour} onChange={(event) => updatePostingTime(index, 'hour', event.target.value)}>{Array.from({ length: 12 }, (_, hour) => String(hour + 1).padStart(2, '0')).map((hour) => <option key={hour} value={hour}>{hour}</option>)}</select>
            <span className="post-time-colon" aria-hidden="true">:</span>
            <select aria-label={`Posting time ${index + 1} minute`} value={parts.minute} onChange={(event) => updatePostingTime(index, 'minute', event.target.value)}>{Array.from({ length: 60 }, (_, minute) => String(minute).padStart(2, '0')).map((minute) => <option key={minute} value={minute}>{minute}</option>)}</select>
            <select aria-label={`Posting time ${index + 1} AM or PM`} value={parts.period} onChange={(event) => updatePostingTime(index, 'period', event.target.value)}><option value="AM">AM</option><option value="PM">PM</option></select>
            <span className="post-time-display">{formatConfiguredTime(value, form.timezone)}</span>
            <button type="button" className="button button-quiet button-small post-time-remove" aria-label={`Remove posting time ${index + 1}`} disabled={automatic || form.preferredPostingTimes.length <= 1} onClick={() => update('preferredPostingTimes', form.preferredPostingTimes.filter((_, currentIndex) => currentIndex !== index))}><X size={15} /></button>
          </div>;
        })}</div><button type="button" className="button button-quiet button-small post-time-add" disabled={automatic} onClick={() => update('preferredPostingTimes', [...form.preferredPostingTimes, '10:00'])}><Plus size={15} /> Add time</button></div>
      </div>
      <fieldset className="post-weekday-field"><legend>Posting weekday{automatic ? '' : 's'}</legend><div className="post-weekday-grid">{weekdays.map(([value, label]) => <label className="post-weekday-option" key={value}><input type={automatic ? 'radio' : 'checkbox'} name={automatic ? 'automatic-weekday' : undefined} checked={form.preferredPostingDays.includes(value)} onChange={(event) => update('preferredPostingDays', automatic ? [value] : (event.target.checked ? [...form.preferredPostingDays, value] : form.preferredPostingDays.filter((day) => day !== value)))} /><span>{label}</span></label>)}</div></fieldset>
      <label className="field post-categories-field"><span>Content categories</span><input value={form.enabledContentCategories.join(', ')} onChange={(event) => update('enabledContentCategories', event.target.value.split(',').map((value) => value.trim()).filter(Boolean))} placeholder="Updates, Events, Offers" /></label>
      <div className="post-automation-options">
         <label className="post-checkbox-row"><input type="checkbox" checked={form.automaticPostsEnabled} onChange={(event) => update('automaticPostsEnabled', event.target.checked)} /><span><strong>Enable Automatic Publishing</strong><small>Requires explicit consent and a valid linked Google location.</small></span></label>
         <label className="post-checkbox-row"><input type="checkbox" checked={form.publishToGoogle} onChange={(event) => update('publishToGoogle', event.target.checked)} /><span><strong>Publish to Google Business Profile</strong><small>Keep the existing Google publication destination enabled.</small></span></label>
         <label className="post-checkbox-row"><input type="checkbox" checked={form.publishToInstagram} onChange={(event) => update('publishToInstagram', event.target.checked)} /><span><strong>Also publish to Instagram</strong><small>Uses the same approved caption and eligible JPEG Drive image; requires a connected Professional account.</small></span></label>
         {form.publishToInstagram && <div className="post-automation-instagram-option">{instagramConnections.length > 1 && <label className="field"><span>Instagram account</span><select value={form.instagramConnection || selectedInstagramConnection?.connectionId || ''} onChange={(event) => update('instagramConnection', event.target.value)}><option value="">Select an Instagram account</option>{instagramConnections.map((item) => <option value={item.connectionId} key={item.connectionId}>@{item.instagramUsername || item.instagramAccountId}</option>)}</select></label>}{instagramState.error && <Notice tone="error">{instagramState.error}</Notice>}{!instagramState.loading && !instagramState.error && !selectedInstagramConnection && <Notice tone="warning">Connect an Instagram Professional account before enabling this option.</Notice>}</div>}
        <label className="post-checkbox-row"><input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} /><span><strong>Consent to automatic Google Post publishing</strong><small>Consent version: {settings?.consentVersion ?? 'not recorded'}</small></span></label>
        <label className="post-checkbox-row"><input type="checkbox" checked={form.imageAutomationEnabled} onChange={(event) => update('imageAutomationEnabled', event.target.checked)} /><span><strong>Use rotating Drive images</strong><small>Requires a batch of at least 10 images and an approved HTTPS media proxy.</small></span></label>
      </div>
      <div className="post-automation-actions"><button className="button button-primary" type="submit" disabled={state.saving || state.loading}><Save size={16} /> {state.saving ? 'Saving...' : 'Save settings'}</button><button className="button button-secondary" type="button" onClick={generateWeekly} disabled={state.generating || state.loading}><CalendarClock size={16} /> {state.generating ? 'Generating...' : 'Generate weekly drafts'}</button><button className="button button-quiet" type="button" onClick={generateTestDraft} disabled={state.generating || state.loading}>Generate one test draft</button>{(developmentWeeklyAutomationTestEnabled || productionWeeklyAutomationTestEnabled) && workspaceRole === 'business_owner' && <button className="button button-secondary" type="button" onClick={() => void runWeeklyAutomationTest()} disabled={state.weeklyTesting || state.loading}><RefreshCw size={16} /> {state.weeklyTesting ? 'Running Weekly Automation Test…' : 'Run Weekly Automation Test'}</button>}{consent && <button className="button button-quiet" type="button" onClick={revoke} disabled={state.saving}><RefreshCw size={16} /> Revoke consent</button>}</div>
      {recoveryResponse && <details className="post-recovery-response"><summary>Weekly recovery response</summary><pre>{JSON.stringify(recoveryResponse, null, 2)}</pre></details>}
    </form>
    <GooglePostMediaLibrary workspaceId={workspaceId} target={target} selectedConnectionId={selectedConnectionId} workspaceRole={workspaceRole} />
    <form onSubmit={scheduleOneTime} className="post-automation-form" aria-label="Schedule one-time Google Post">
      <div className="section-intro"><h3>Schedule one-time post</h3><p>Automatic Publishing and recorded consent are required. AI content is generated immediately after scheduling.</p></div>
      <GooglePostMediaPicker workspaceId={workspaceId} value={oneTime.mediaId} onChange={selectOneTimeMedia} disabled={state.saving || state.loading} />
      <div className="post-automation-fields"><label className="field"><span>Publication date</span><input type="date" value={oneTime.localDate} onChange={(event) => setOneTime((current) => ({ ...current, localDate: event.target.value }))} /></label><label className="field"><span>Publication time</span><input type="time" value={oneTime.localTime} onChange={(event) => setOneTime((current) => ({ ...current, localTime: event.target.value }))} /></label><label className="field"><span>Content category</span><select value={oneTime.category} onChange={(event) => setOneTime((current) => ({ ...current, category: event.target.value }))}><option value="STANDARD">Updates</option><option value="EVENT">Events</option><option value="OFFER">Offers</option></select></label><label className="field"><span>AI instructions (optional)</span><input maxLength={1000} value={oneTime.instructions} onChange={(event) => setOneTime((current) => ({ ...current, instructions: event.target.value }))} /></label></div>
      <button className="button button-secondary" type="submit" disabled={state.saving || state.loading}>Schedule one-time post</button>
      {oneTimeSchedules.length > 0 && <div className="activity-list">{oneTimeSchedules.map((schedule) => <div className="inline-title" key={schedule._id}><span>{schedule.publicationAt ? formatZonedDateTime(schedule.publicationAt, form.timezone) : '—'} · {schedule.category}</span><Badge tone={schedule.status === 'PUBLISHED' ? 'success' : schedule.status === 'FAILED' ? 'warning' : 'neutral'}>{schedule.status}</Badge>{['SCHEDULED', 'DRAFT_READY'].includes(schedule.status) && <button className="button button-quiet button-small" type="button" onClick={() => cancelOneTime(schedule)}>Cancel</button>}</div>)}</div>}
    </form>
  </section>;
}
