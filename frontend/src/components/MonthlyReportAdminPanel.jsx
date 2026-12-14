import { useEffect, useState } from 'react';
import { Mail, Save, Send, Settings2 } from 'lucide-react';
import { apiMessage, catalogApi, reportsApi } from '../services/api';
import { Notice } from './ui';

const defaultSettings = { enabled: false, recipientEmail: '', timezone: 'Asia/Kolkata' };
function previousMonthInput(timezone = 'Asia/Kolkata', now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit' }).formatToParts(now);
  const values = Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]));
  const month = values.month === 1 ? 12 : values.month - 1;
  const year = values.month === 1 ? values.year - 1 : values.year;
  return `${year}-${String(month).padStart(2, '0')}`;
}

export default function MonthlyReportAdminPanel({ onChanged }) {
  const [settings, setSettings] = useState(defaultSettings);
  const [locations, setLocations] = useState([]);
  const [reports, setReports] = useState([]);
  const [location, setLocation] = useState(null);
  const [month, setMonth] = useState(previousMonthInput);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState(null);

  useEffect(() => {
    let active = true;
    Promise.all([reportsApi.settings(), catalogApi.googleLocations(), reportsApi.list()])
      .then(([settingsResult, locationResult, reportResult]) => {
        if (!active) return;
        const nextSettings = { ...defaultSettings, ...(settingsResult.settings ?? {}) };
        setSettings(nextSettings);
        setMonth(previousMonthInput(nextSettings.timezone));
        const nextLocations = locationResult.locations ?? [];
        setLocations(nextLocations);
        setLocation(nextLocations[0] ?? null);
        setReports(reportResult.reports ?? []);
      })
      .catch((error) => {
        if (active) setMessage({ tone: 'error', text: apiMessage(error, 'Unable to load monthly report settings.') });
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  async function saveSettings(event) {
    event.preventDefault();
    setBusy('save'); setMessage(null);
    try {
      const result = await reportsApi.updateSettings(settings);
      setSettings({ ...defaultSettings, ...(result.settings ?? {}) });
      setMessage({ tone: 'success', text: 'Monthly report settings saved.' });
      onChanged?.();
    } catch (error) {
      setMessage({ tone: 'error', text: apiMessage(error, 'Unable to save monthly report settings.') });
    } finally { setBusy(''); }
  }

  async function sendTestEmail() {
    setBusy('test'); setMessage(null);
    try {
      await reportsApi.testEmail();
      setMessage({ tone: 'success', text: 'Test report email accepted by the email provider.' });
    } catch (error) {
      setMessage({ tone: 'error', text: apiMessage(error, 'Test report email could not be sent.') });
    } finally { setBusy(''); }
  }

  async function sendReport(event) {
    event.preventDefault();
    if (!location) {
      setMessage({ tone: 'error', text: 'Choose a linked Google location first.' });
      return;
    }
    setBusy('send'); setMessage(null);
    try {
      const result = await reportsApi.send(month, { accountId: location.accountId, locationId: location.locationId, connectionId: location.connectionId });
      const refreshed = await reportsApi.list();
      setReports(refreshed.reports ?? []);
      const status = result.result?.status;
      setMessage({ tone: status === 'SENT' ? 'success' : 'warning', text: status === 'SENT' ? `Email accepted by Resend${result.result?.messageId ? ` (${result.result.messageId})` : ''}.` : status === 'ALREADY_SENT' ? 'This report was already sent; no duplicate email was submitted.' : 'Monthly report delivery is being processed.' });
      onChanged?.();
    } catch (error) {
      setMessage({ tone: 'error', text: apiMessage(error, 'Monthly report delivery failed.') });
    } finally { setBusy(''); }
  }

  async function retryReport(report) {
    setBusy(`retry-${report._id}`); setMessage(null);
    try {
      const result = await reportsApi.retry(report._id);
      setMessage({ tone: result.result?.status === 'SENT' ? 'success' : 'info', text: result.result?.status === 'SENT' ? 'Report email sent.' : 'Report retry is being processed.' });
      const refreshed = await reportsApi.list();
      setReports(refreshed.reports ?? []);
    } catch (error) {
      setMessage({ tone: 'error', text: apiMessage(error, 'Report retry failed.') });
    } finally { setBusy(''); }
  }

  return <section className="card form-card" aria-labelledby="monthly-report-admin-title">
    <div className="card-heading"><div><h2 id="monthly-report-admin-title"><Settings2 size={18} /> Automated monthly reports</h2><p className="detail-text">PDF reports use stored workspace activity and Google Performance API data where available. Unavailable metrics remain unavailable.</p></div></div>
    {message && <Notice tone={message.tone}>{message.text}</Notice>}
    {loading ? <p role="status">Loading monthly report settings…</p> : <>
      <form className="form-grid" onSubmit={saveSettings}>
        <label className="field"><span>Report recipient email</span><input type="email" value={settings.recipientEmail} onChange={(event) => setSettings({ ...settings, recipientEmail: event.target.value })} placeholder="reports@example.com" /></label>
        <label className="field"><span>Reporting timezone</span><input value={settings.timezone} onChange={(event) => setSettings({ ...settings, timezone: event.target.value })} placeholder="Asia/Kolkata" /></label>
        <label className="field"><span><input type="checkbox" checked={settings.enabled} onChange={(event) => setSettings({ ...settings, enabled: event.target.checked })} /> Enable automatic reports</span></label>
        <div className="button-row"><button className="button button-primary" disabled={busy === 'save'}><Save size={16} />{busy === 'save' ? 'Saving…' : 'Save settings'}</button><button type="button" className="button button-secondary" disabled={busy === 'test' || !settings.recipientEmail} onClick={sendTestEmail}><Mail size={16} />{busy === 'test' ? 'Sending…' : 'Send test email'}</button></div>
      </form>
      <form className="form-grid" onSubmit={sendReport}>
        <label className="field"><span>Location for manual send</span><select value={location ? `${location.connectionId}:${location.locationId}` : ''} onChange={(event) => setLocation(locations.find((item) => `${item.connectionId}:${item.locationId}` === event.target.value) ?? null)}><option value="">Choose a linked location</option>{locations.map((item) => <option key={`${item.connectionId}:${item.locationId}`} value={`${item.connectionId}:${item.locationId}`}>{item.name || item.displayName || item.locationId}{item.address ? ` · ${item.address}` : ''}</option>)}</select></label>
        <label className="field"><span>Report month</span><input type="month" value={month} onChange={(event) => setMonth(event.target.value)} required /></label>
        <div className="button-row"><button className="button button-secondary" disabled={busy === 'send' || !location}><Send size={16} />{busy === 'send' ? 'Sending…' : 'Generate and email report'}</button></div>
      </form>
      {!locations.length && <p className="detail-text">No linked Google locations are available for manual delivery.</p>}
      <div className="table-scroll" aria-label="Monthly report delivery history"><h3>Delivery history</h3>{reports.length ? <table><thead><tr><th>Month</th><th>Location</th><th>Status</th><th>Attempts</th><th>Action</th></tr></thead><tbody>{reports.map((report) => <tr key={report._id}><td>{report.month}</td><td>{report.locationName || report.locationId || 'Workspace report'}</td><td>{report.deliveryStatus || 'NOT_REQUESTED'}{report.deliveryError ? <div className="detail-text">{report.deliveryError}</div> : null}</td><td>{report.deliveryAttempts ?? 0}</td><td>{['FAILED', 'UNCERTAIN'].includes(report.deliveryStatus) && report.locationId && <button type="button" className="button button-quiet button-small" disabled={busy === `retry-${report._id}`} onClick={() => retryReport(report)}>{busy === `retry-${report._id}` ? 'Retrying…' : 'Retry'}</button>}</td></tr>)}</tbody></table> : <p className="detail-text">No monthly delivery history yet.</p>}</div>
    </>}
  </section>;
}
