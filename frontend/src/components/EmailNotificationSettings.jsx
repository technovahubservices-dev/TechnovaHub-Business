import { BellRing, Save } from 'lucide-react';
import { useEffect, useState } from 'react';
import { apiMessage, reportsApi } from '../services/api';
import { Badge, Notice } from './ui';

const defaultSettings = { recipientEmail: '', postPublishedEmailEnabled: false, enabled: false, timezone: 'Asia/Kolkata' };

export default function EmailNotificationSettings({ canManage = true }) {
  const [settings, setSettings] = useState(defaultSettings);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);

  useEffect(() => {
    let active = true;
    reportsApi.settings()
      .then((result) => { if (active) setSettings({ ...defaultSettings, ...(result.settings ?? {}) }); })
      .catch((error) => { if (active) setMessage({ tone: 'error', text: apiMessage(error, 'Unable to load email notification settings.') }); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  async function save(event) {
    event.preventDefault();
    setBusy(true); setMessage(null);
    try {
      const result = await reportsApi.updatePostPublishedEmailSettings({ recipientEmail: settings.recipientEmail, enabled: settings.postPublishedEmailEnabled });
      setSettings((current) => ({ ...current, ...(result.settings ?? {}) }));
      setMessage({ tone: 'success', text: 'Email notification settings saved.' });
    } catch (error) {
      setMessage({ tone: 'error', text: apiMessage(error, 'Unable to save email notification settings.') });
    } finally { setBusy(false); }
  }

  return <section className="card form-card email-notification-settings" aria-labelledby="email-notifications-title">
    <div className="card-heading"><div><h2 id="email-notifications-title"><BellRing size={18} /> Notifications · Email notifications</h2><p>Use the existing workspace recipient for monthly reports and post-published alerts.</p></div>{settings.postPublishedEmailEnabled ? <Badge tone="success">Post alerts enabled</Badge> : <Badge tone="neutral">Post alerts disabled</Badge>}</div>
    {message && <Notice tone={message.tone}>{message.text}</Notice>}
    {loading ? <p role="status">Loading email notification settings…</p> : <form className="stack-form" onSubmit={save}>
      <label className="field"><span>Email recipient</span><input type="email" value={settings.recipientEmail} onChange={(event) => setSettings({ ...settings, recipientEmail: event.target.value })} maxLength={254} disabled={!canManage || busy} /><small>This workspace-scoped address is also used by monthly report emails.</small></label>
      <label className="post-checkbox"><input type="checkbox" checked={settings.postPublishedEmailEnabled} onChange={(event) => setSettings({ ...settings, postPublishedEmailEnabled: event.target.checked })} disabled={!canManage || busy} /> Email me when a Google Business Profile post is successfully published.</label>
      <div className="email-notification-report-status"><span>Monthly report email</span><Badge tone={settings.enabled ? 'success' : 'neutral'}>{settings.enabled ? 'Enabled' : 'Disabled'}</Badge><small>Monthly report scheduling and delivery remain configured separately under SEO &amp; performance reports.</small></div>
      {canManage ? <button className="button button-primary" disabled={busy}><Save size={16} />{busy ? 'Saving…' : 'Save email settings'}</button> : <p className="detail-text">Workspace administrator access is required to change email notifications.</p>}
    </form>}
  </section>;
}
