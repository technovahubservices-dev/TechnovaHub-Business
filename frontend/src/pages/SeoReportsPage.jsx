import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, BarChart3, CircleAlert, Search } from 'lucide-react';
import { seoApi, reportsApi, catalogApi, apiMessage } from '../services/api';
import { Badge, EmptyState, Notice, PageHeading } from '../components/ui';
import MonthlyReportAdminPanel from '../components/MonthlyReportAdminPanel';

function previousMonthInput(timezone = 'Asia/Kolkata') {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit' }).formatToParts(new Date());
  const values = Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]));
  const month = values.month === 1 ? 12 : values.month - 1;
  const year = values.month === 1 ? values.year - 1 : values.year;
  return `${year}-${String(month).padStart(2, '0')}`;
}

const locationKey = (location) => location ? `${location.connectionId}:${location.accountId}:${location.locationId}` : '';
const locationLabel = (location) => location ? `${location.name || location.displayName || location.locationId}${location.address ? ` · ${location.address}` : ''}` : '';
const scoreLabel = (value) => value === null || value === undefined ? 'Not measured' : `${value}/100`;
const issueTone = (severity) => ({ ERROR: 'error', WARNING: 'warning', INFO: 'neutral' }[severity] || 'neutral');

function ScoreCard({ label, value, note }) {
  return <article className="seo-score-card"><span>{label}</span><strong>{scoreLabel(value)}</strong><small>{note}</small></article>;
}

export default function SeoReportsPage() {
  const [url, setUrl] = useState('');
  const [audits, setAudits] = useState([]);
  const [reports, setReports] = useState([]);
  const [locations, setLocations] = useState([]);
  const [schedules, setSchedules] = useState([]);
  const [selectedLocation, setSelectedLocation] = useState(null);
  const [selected, setSelected] = useState(null);
  const [comparison, setComparison] = useState(null);
  const [compareIds, setCompareIds] = useState({ leftId: '', rightId: '' });
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(false);
  const [updatingFinding, setUpdatingFinding] = useState('');
  const [scheduleFrequency, setScheduleFrequency] = useState('WEEKLY');
  const [scheduleTimezone, setScheduleTimezone] = useState('Asia/Kolkata');
  const [scheduleBusy, setScheduleBusy] = useState(false);
  const monthInitialized = useRef(false);
  const auditSubmission = useRef(false);
  const [month, setMonth] = useState(previousMonthInput);

  const load = useCallback(async () => {
    try {
      const [auditResult, reportResult, locationResult, settingsResult, scheduleResult] = await Promise.all([seoApi.list(), reportsApi.list(), catalogApi.googleLocations(), reportsApi.settings(), seoApi.listSchedules()]);
      const nextLocations = locationResult.locations || [];
      setAudits(auditResult.audits || []);
      setReports(reportResult.reports || []);
      setLocations(nextLocations);
      setSchedules(scheduleResult.schedules || []);
      setSelectedLocation((current) => current && nextLocations.some((item) => locationKey(item) === locationKey(current)) ? current : null);
      if (!monthInitialized.current) {
        setMonth(previousMonthInput(settingsResult.settings?.timezone || 'Asia/Kolkata'));
        setScheduleTimezone(settingsResult.settings?.timezone || 'Asia/Kolkata');
        monthInitialized.current = true;
      }
    } catch (error) {
      setMessage({ tone: 'error', text: apiMessage(error, 'Unable to load SEO and reports.') });
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => { void load(); }, 0);
    return () => clearTimeout(timer);
  }, [load]);

  async function waitForQueuedAudit(auditId) {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      const result = await seoApi.get(auditId);
      setSelected(result.audit);
      if (result.audit.status === 'COMPLETED') return result.audit;
      if (['FAILED', 'CANCELLED'].includes(result.audit.status)) throw new Error(result.audit.error || `The SEO audit was ${result.audit.status.toLowerCase()}.`);
    }
    throw new Error('The SEO audit is still running. Refresh the audit history to check its status.');
  }

  async function run(event) {
    event.preventDefault();
    if (auditSubmission.current) return;
    if (!selectedLocation) {
      setMessage({ tone: 'error', text: 'Choose a linked Google location before running a location-scoped SEO audit.' });
      return;
    }
    auditSubmission.current = true;
    setBusy(true);
    setMessage(null);
    const idempotencyKey = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try {
      const result = await seoApi.run(url.trim(), selectedLocation?.locationId, idempotencyKey);
      setSelected(result.audit || null);
      setUrl('');
      if (result.queued && result.audit?._id) {
        setMessage({ tone: 'info', text: 'SEO audit queued. The audit will update here after the background crawl finishes.' });
        await waitForQueuedAudit(result.audit._id);
      }
      await load();
      setMessage({ tone: 'success', text: 'SEO audit completed with measured technical and on-page findings.' });
    } catch (error) {
      setMessage({ tone: 'error', text: apiMessage(error, 'SEO audit could not be completed.') });
    } finally {
      auditSubmission.current = false;
      setBusy(false);
    }
  }

  async function openAudit(id) {
    setBusy(true); setMessage(null);
    try { setSelected((await seoApi.get(id)).audit); }
    catch (error) { setMessage({ tone: 'error', text: apiMessage(error, 'Unable to load audit details. Try again.') }); }
    finally { setBusy(false); }
  }

  async function cancelAudit() {
    if (!selected?._id) return;
    setBusy(true);
    try { setSelected((await seoApi.cancel(selected._id)).audit); setMessage({ tone: 'info', text: 'Cancellation requested. The worker will stop at the next safe crawl boundary.' }); }
    catch (error) { setMessage({ tone: 'error', text: apiMessage(error, 'Unable to cancel the SEO audit.') }); }
    finally { setBusy(false); }
  }

  async function createSchedule() {
    if (!selectedLocation || !url.trim()) { setMessage({ tone: 'error', text: 'Choose a linked location and enter a website URL before scheduling recurring audits.' }); return; }
    setScheduleBusy(true);
    try { await seoApi.createSchedule({ url: url.trim(), locationId: selectedLocation.locationId, frequency: scheduleFrequency, timezone: scheduleTimezone }); await load(); setMessage({ tone: 'success', text: `Recurring ${scheduleFrequency.toLowerCase()} SEO audit enabled.` }); }
    catch (error) { setMessage({ tone: 'error', text: apiMessage(error, 'The recurring SEO audit could not be scheduled.') }); }
    finally { setScheduleBusy(false); }
  }

  async function disableSchedule(id) {
    setScheduleBusy(true);
    try { await seoApi.removeSchedule(id); await load(); setMessage({ tone: 'info', text: 'Recurring SEO audit disabled.' }); }
    catch (error) { setMessage({ tone: 'error', text: apiMessage(error, 'The recurring SEO audit could not be disabled.') }); }
    finally { setScheduleBusy(false); }
  }

  async function compareAudits() {
    if (!compareIds.leftId || !compareIds.rightId) return;
    setBusy(true);
    try { setComparison((await seoApi.compare(compareIds.leftId, compareIds.rightId)).comparison); }
    catch (error) { setMessage({ tone: 'error', text: apiMessage(error, 'Unable to compare these audits.') }); }
    finally { setBusy(false); }
  }

  async function updateFinding(finding, status) {
    if (!selected?._id) return;
    const key = `${finding.code}:${finding.url || ''}`;
    setUpdatingFinding(key);
    try {
      const result = await seoApi.updateFindingStatus(selected._id, { findingId: finding._id, code: finding.code, url: finding.url, status });
      setSelected(result.audit);
    } catch (error) { setMessage({ tone: 'error', text: apiMessage(error, 'Unable to update the SEO finding.') }); }
    finally { setUpdatingFinding(''); }
  }

  async function downloadAuditPdf() {
    if (!selected?._id) return;
    setBusy(true); setMessage(null);
    try {
      const response = await seoApi.export(selected._id, 'pdf');
      const blob = response.data;
      if (!(blob instanceof Blob) || blob.size === 0) throw new Error('The SEO report file was empty.');
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = `seo-audit-${selected._id}.pdf`;
      document.body.appendChild(anchor); anchor.click(); anchor.remove(); URL.revokeObjectURL(objectUrl);
      setMessage({ tone: 'success', text: 'SEO audit PDF downloaded.' });
    } catch (error) { setMessage({ tone: 'error', text: apiMessage(error, 'SEO audit PDF download failed.') }); }
    finally { setBusy(false); }
  }

  const reportTarget = (location) => location ? { accountId: location.accountId, locationId: location.locationId, connectionId: location.connectionId } : {};

  async function report() {
    if (!selectedLocation) { setMessage({ tone: 'error', text: 'Choose a linked Google location before generating a report.' }); return; }
    setBusy(true);
    try { await reportsApi.generate(month, reportTarget(selectedLocation)); await load(); setMessage({ tone: 'success', text: 'Report generated with Google performance data where available.' }); }
    catch (error) { setMessage({ tone: 'error', text: apiMessage(error, 'Report could not be generated.') }); }
    finally { setBusy(false); }
  }

  async function downloadReport(reportItem, format) {
    const item = typeof reportItem === 'string' ? { month: reportItem, ...reportTarget(selectedLocation) } : reportItem;
    if (!item.accountId || !item.locationId || !item.connectionId) { setMessage({ tone: 'error', text: 'Choose the report location before downloading this report.' }); return; }
    setBusy(true); setMessage(null);
    try {
      const response = await reportsApi.export(item.month, format, reportTarget(item));
      const blob = response.data;
      if (!(blob instanceof Blob) || blob.size === 0) throw new Error('The report file was empty.');
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = `report-${item.month}.${format === 'xlsx' ? 'xlsx' : 'pdf'}`;
      document.body.appendChild(anchor); anchor.click(); anchor.remove(); URL.revokeObjectURL(objectUrl);
      setMessage({ tone: 'success', text: `${format === 'xlsx' ? 'Excel' : 'PDF'} report downloaded.` });
    } catch (error) { setMessage({ tone: 'error', text: apiMessage(error, 'Report download failed. Try generating the report again.') }); }
    finally { setBusy(false); }
  }

  const findingList = selected?.findings || [];
  const breakdown = selected?.scoreBreakdown || {};
  const progress = selected?.progress || {};
  const inProgress = ['QUEUED', 'RUNNING'].includes(selected?.status);
  const openFindings = findingList.filter((finding) => !['FIXED', 'IGNORED'].includes(finding.status));

  return <>
    <MonthlyReportAdminPanel onChanged={load} />
    <PageHeading title="SEO & performance reports" description="Measure technical SEO and on-page quality from real website responses. External ranking, Search Console, backlink and Core Web Vitals metrics remain unavailable until their providers are configured." />
    {message && <Notice tone={message.tone}>{message.text}</Notice>}

    <section className="card form-card seo-schedule-panel"><div className="card-heading"><div><h2>Recurring audits</h2><p>Opt in to workspace-scoped audits at 03:00 in the selected business timezone.</p></div><Badge tone="neutral">Administrator controlled</Badge></div><div className="form-grid"><label className="field"><span>Frequency</span><select value={scheduleFrequency} onChange={(event) => setScheduleFrequency(event.target.value)}><option value="WEEKLY">Weekly</option><option value="MONTHLY">Monthly</option></select></label><label className="field"><span>Timezone</span><input value={scheduleTimezone} onChange={(event) => setScheduleTimezone(event.target.value)} placeholder="Asia/Kolkata" /></label><button type="button" className="button button-secondary" onClick={createSchedule} disabled={scheduleBusy || busy || !selectedLocation || !url.trim()}>Enable recurring audit</button></div>{schedules.length ? <div className="stack-form" aria-label="Recurring SEO audits">{schedules.map((schedule) => <div className="audit-history-row" key={String(schedule._id)}><div><strong>{schedule.url}</strong><span>{schedule.frequency} · {schedule.timezone} · {schedule.enabled ? `Next ${new Date(schedule.nextRunAt).toLocaleString()}` : 'Disabled'}</span></div>{schedule.enabled && <button type="button" className="button button-secondary" onClick={() => disableSchedule(schedule._id)} disabled={scheduleBusy}>Disable</button>}</div>)}</div> : <p className="detail-text">No recurring SEO audits are enabled.</p>}</section>

    <section className="card form-card seo-audit-launcher">
      <div className="card-heading"><div><h2><Search size={18} /> Website SEO audit</h2><p>Choose the authorized location, then crawl the public website with safe page, robots and sitemap limits.</p></div><Badge tone="purple">Measured crawl</Badge></div>
      <form className="form-grid" onSubmit={run}>
        <label className="field"><span>Google location</span><select value={locationKey(selectedLocation)} onChange={(event) => setSelectedLocation(locations.find((item) => locationKey(item) === event.target.value) || null)} required><option value="">Choose a linked location</option>{locations.map((location) => <option key={locationKey(location)} value={locationKey(location)}>{locationLabel(location)}</option>)}</select></label>
        <label className="field"><span>Website URL</span><input required type="url" placeholder="https://example.com" value={url} onChange={(event) => setUrl(event.target.value)} /></label>
        <div className="button-row"><button className="button button-primary" disabled={busy || !selectedLocation}><Search size={16} /> {busy ? 'Auditing…' : 'Run audit'}</button></div>
      </form>
      {!locations.length && <p className="detail-text">No linked Google locations are available. Link a location before running a location-scoped audit.</p>}
    </section>

    <section className="card form-card"><div className="card-heading"><div><h2><Activity size={18} /> Audit history</h2><p>Every audit is workspace-scoped and retained as a dated measurement snapshot.</p></div></div>{audits.length ? <div className="stack-form" aria-label="SEO audit history">{audits.map((audit) => <div className="audit-history-row" key={String(audit._id)}><div><strong>{audit.url}</strong><span>{audit.status || 'COMPLETED'} · {audit.score === null || audit.score === undefined ? 'Score unavailable' : `${audit.score}/100`} · {audit.findings?.length || 0} findings · {audit.createdAt ? new Date(audit.createdAt).toLocaleDateString() : 'Date unavailable'}</span></div><button type="button" className="button button-secondary" onClick={() => openAudit(audit._id)} disabled={busy}>View details</button></div>)}</div> : <EmptyState icon={BarChart3} title="No audits yet" description="Run a measured crawl to create the first SEO snapshot." />}</section>

    {selected && <section className="card form-card seo-audit-details" aria-live="polite"><div className="card-heading"><div><h2>SEO health snapshot</h2><p>{selected.url} · {selected.createdAt ? new Date(selected.createdAt).toLocaleString() : 'Date unavailable'}</p></div><div className="button-row"><Badge tone={selected.status === 'COMPLETED' ? 'success' : ['FAILED', 'CANCELLED'].includes(selected.status) ? 'error' : 'warning'}>{selected.status || 'UNKNOWN'}</Badge>{['QUEUED', 'RUNNING'].includes(selected.status) && <button type="button" className="button button-secondary" onClick={cancelAudit} disabled={busy}>Cancel</button>}{selected.status === 'COMPLETED' && <button type="button" className="button button-secondary" onClick={downloadAuditPdf} disabled={busy}>Download PDF</button>}<button type="button" className="button button-secondary" onClick={() => setSelected(null)}>Close</button></div></div>
      <div className="seo-score-grid"><ScoreCard label="Overall health" value={breakdown.overall ?? selected.score} note={`Scoring ${selected.scoreVersion || breakdown.scoringVersion || 'version unavailable'}`} /><ScoreCard label="Technical SEO" value={breakdown.technical} note="Crawl, status, indexability and delivery" /><ScoreCard label="On-page SEO" value={breakdown.onPage} note="Titles, headings, links and images" /><ScoreCard label="Indexability" value={breakdown.indexability} note="Robots, canonical and crawl signals" /><ScoreCard label="Content quality" value={breakdown.contentQuality} note="Measured page content signals" /><ScoreCard label="Structured data" value={breakdown.structuredData} note="Syntax and semantic JSON-LD review" /><ScoreCard label="Performance" value={breakdown.performance} note="Measured HTML delivery only" /><ScoreCard label="Local SEO" value={breakdown.local} note="Requires verified local data" /></div>
      <div className="metrics-grid seo-audit-metrics"><div><strong>{selected.pagesCrawled ?? progress.pagesCrawled ?? 'Not available'}</strong><span>Pages crawled</span></div><div><strong>{openFindings.length}</strong><span>Open findings</span></div><div><strong>{selected.brokenLinks?.length ?? 0}</strong><span>Broken internal links</span></div><div><strong>{selected.brokenExternalLinks?.length ?? 0}</strong><span>Broken external links</span></div><div><strong>{selected.coverage?.percentage ?? breakdown.coverage?.percentage ?? 'Not measured'}{selected.coverage ? '%' : ''}</strong><span>Audit coverage</span></div><div><strong>{selected.renderStatus || progress.renderStatus || 'Not measured'}</strong><span>Rendered DOM</span></div><div><strong>{selected.robotsStatus || 'Not checked'}</strong><span>robots.txt</span></div><div><strong>{selected.sitemapStatus || 'Not checked'}</strong><span>XML sitemap</span></div><div><strong>{selected.httpsStatus || 'Not measured'}</strong><span>HTTPS</span></div></div>
      {inProgress && <p className="detail-text">Progress: {progress.pagesCrawled ?? 0} page(s) crawled · {progress.renderStatus || 'starting'}{progress.currentUrl ? ` · ${progress.currentUrl}` : ''}</p>}
      {selected.status === 'FAILED' && <div className="seo-provider-boundary"><CircleAlert size={16} /><span>{selected.error || 'The SEO audit failed.'}{selected.errorCode ? ` (${selected.errorCode})` : ''}</span></div>}
          <div className="seo-provider-boundary"><CircleAlert size={16} /><span>Provider boundary: {selected.performanceMeasurements?.status === 'AVAILABLE' ? 'PageSpeed metrics are measured and timestamped.' : 'Not measured by this audit. Missing Google metrics remain unavailable: PageSpeed/Core Web Vitals, Search Console rankings, search volume, keyword difficulty, backlinks, competitor visibility and verified local ranking positions remain unavailable until configured providers return real data.'}</span></div>
      <h3>Actionable findings</h3>{findingList.length ? <div className="seo-finding-list">{findingList.map((finding, index) => { const key = `${finding.code}:${finding.url || ''}`; return <article className="seo-finding" key={`${key}-${index}`}><div className="seo-finding-heading"><div><Badge tone={issueTone(finding.severity)}>{finding.severity || 'INFO'}</Badge><Badge tone="neutral">{finding.category || 'TECHNICAL'}</Badge><h4>{finding.title || finding.message || finding.code}</h4></div><select aria-label={`Status for ${finding.title || finding.code}`} value={finding.status || 'OPEN'} onChange={(event) => updateFinding(finding, event.target.value)} disabled={updatingFinding === key}><option>OPEN</option><option>IN_PROGRESS</option><option>FIXED</option><option>IGNORED</option></select></div><p>{finding.message}</p>{finding.url && <a className="text-link" href={finding.url} target="_blank" rel="noreferrer">{finding.url}</a>}<dl className="seo-finding-evidence"><div><dt>Evidence</dt><dd>{finding.evidence || 'Not available'}</dd></div><div><dt>Why it matters</dt><dd>{finding.whyItMatters || 'Not available'}</dd></div><div><dt>Recommended fix</dt><dd>{finding.recommendation || 'Not available'}</dd></div><div><dt>Implementation guidance</dt><dd>{finding.implementationGuidance || 'Not available'}</dd></div></dl></article>; })}</div> : <p className="detail-text">No saved findings.</p>}
    </section>}

    <section className="card form-card"><div className="card-heading"><div><h2>Historical comparison</h2><p>Compare measured findings for the same authorized website.</p></div><button className="button button-secondary" type="button" onClick={compareAudits} disabled={busy || !compareIds.leftId || !compareIds.rightId}>Compare</button></div><div className="form-grid"><label className="field"><span>Earlier audit</span><select value={compareIds.leftId} onChange={(event) => setCompareIds({ ...compareIds, leftId: event.target.value })}><option value="">Choose audit</option>{audits.map((audit) => <option key={`left-${audit._id}`} value={audit._id}>{audit.url} · {audit.createdAt ? new Date(audit.createdAt).toLocaleDateString() : 'date unavailable'}</option>)}</select></label><label className="field"><span>Later audit</span><select value={compareIds.rightId} onChange={(event) => setCompareIds({ ...compareIds, rightId: event.target.value })}><option value="">Choose audit</option>{audits.map((audit) => <option key={`right-${audit._id}`} value={audit._id}>{audit.url} · {audit.createdAt ? new Date(audit.createdAt).toLocaleDateString() : 'date unavailable'}</option>)}</select></label></div>{comparison && <div className="comparison-grid"><div><h3>New</h3><p>{comparison.new?.length ?? 0} findings</p></div><div><h3>Resolved</h3><p>{comparison.resolved?.length ?? 0} findings</p></div><div><h3>Unchanged</h3><p>{comparison.unchanged?.length ?? 0} findings</p></div></div>}</section>

    <section className="card table-card"><div className="card-heading"><div><h2>Monthly reports</h2><p>Stored workspace activity and Google Performance API metrics where available.</p></div><div className="button-row"><input type="month" value={month} onChange={(event) => setMonth(event.target.value)} /><button className="button button-secondary" onClick={report} disabled={busy || !selectedLocation}>Generate report</button></div></div>{reports.length ? <div className="table-scroll"><table><thead><tr><th>Month</th><th>New reviews</th><th>Published posts</th><th>Unavailable metrics</th><th>Downloads</th></tr></thead><tbody>{reports.map((item) => <tr key={item._id}><td>{item.month}</td><td>{item.metrics.newReviews}</td><td>{item.metrics.publishedPosts}</td><td>{['impressions', 'calls', 'websiteClicks', 'directionRequests', 'messagingClicks'].filter((key) => item.metrics[key] === null).join(', ') || 'None'}</td><td><div className="button-row"><button type="button" className="button button-secondary" onClick={() => downloadReport(item, 'pdf')} disabled={busy}>Download PDF</button><button type="button" className="button button-secondary" onClick={() => downloadReport(item, 'xlsx')} disabled={busy}>Download Excel</button></div></td></tr>)}</tbody></table></div> : <EmptyState icon={BarChart3} title="No reports yet" description="Generate a report for the selected month and location." />}</section>
  </>;
}
