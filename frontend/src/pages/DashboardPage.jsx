import { useEffect, useMemo, useState } from 'react';
import { Activity, ArrowRight, ArrowUpRight, BarChart3, CalendarDays, FileText, Link2, MapPin, MessageSquare, Plus, Store } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Area, AreaChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import PostTargetFields from '../components/PostTargetFields';
import { EmptyState, Notice, PageHeading } from '../components/ui';
import { BRANDING } from '../config/branding';
import { useAuth, useDrafts, useGoogle } from '../hooks/contexts';
import { useGoogleDirectory } from '../hooks/useGoogleDirectory';
import { googleAnalytics } from '../services/googleAnalytics';
import { analyticsChartRows, analyticsErrorMessage, analyticsRange, normalizeAnalyticsSeries } from '../services/googleAnalyticsUtils';
import { googlePostAutomationApi } from '../services/api';
import { targetComplete } from '../services/googlePosts';
import { connectionLabel } from '../services/presentation';

const quickActions = [
  { title: 'Create a draft', description: 'Write your next update', to: '/posts?compose=1', icon: FileText, tone: 'violet' },
  { title: 'Open calendar', description: 'Plan upcoming content', to: '/calendar', icon: CalendarDays, tone: 'blue' },
  { title: 'Review inbox', description: 'Open the reply workspace', to: '/reviews', icon: MessageSquare, tone: 'amber' },
];

const chartDate = (value) => new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(new Date(`${value}T00:00:00Z`));
const validTimeZone = (value) => {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format();
    return value;
  } catch {
    return null;
  }
};

function targetPrompt(target, activeWorkspace, connection, selectedConnectionId) {
  if (!connection?.connected) return 'Connect Google to select a reporting location.';
  if (!selectedConnectionId) return 'Select a Google connection to load reporting data.';
  if (!activeWorkspace?.id) return 'Select a workspace before loading reporting data.';
  if (!target.business) return 'Choose the active workspace to select a reporting location.';
  if (String(target.business.id) !== String(activeWorkspace.id)) return 'Choose a location from the active workspace.';
  if (!target.account) return 'Choose a Google account to select a reporting location.';
  if (!target.location) return 'Choose a Google location to load reporting data.';
  return 'Choose a Google location to load reporting data.';
}

function PerformanceChart({ target, activeWorkspace, connection, selectedConnectionId }) {
  const [preset, setPreset] = useState(7);
  const [analyticsState, setAnalyticsState] = useState({ key: '', status: 'idle', result: null });
  const [rangeState, setRangeState] = useState({ key: '', status: 'idle', timezone: null, range: null });
  const [timezoneAttempt, setTimezoneAttempt] = useState(0);
  const targetReady = targetComplete(target) && connection?.connected === true && Boolean(selectedConnectionId) &&
    Boolean(activeWorkspace?.id) && String(target.business.id) === String(activeWorkspace.id);
  const requestKey = [activeWorkspace?.id, selectedConnectionId, connection?.status, connection?.connectedAt, target.business?.id, target.account?.id, target.location?.id, preset, timezoneAttempt].map((value) => value ?? '').join('|');
  const visibleAnalytics = targetReady && analyticsState.key === requestKey
    ? analyticsState
    : { status: targetReady ? 'loading' : 'idle', result: null };
  const visibleRange = targetReady && rangeState.key === requestKey
    ? rangeState
    : { status: targetReady ? 'loading' : 'idle', timezone: null, range: null };

  useEffect(() => {
    if (!targetReady) return undefined;

    const controller = new AbortController();
    let active = true;

    async function load() {
      try {
        const response = await googlePostAutomationApi.settings({
          businessId: target.business.id,
          connectionId: selectedConnectionId,
          accountId: target.account.id,
          locationId: target.location.id,
        }, controller.signal);
        const nextTimezone = validTimeZone(response.settings?.timezone);
        if (!nextTimezone) {
          if (!controller.signal.aborted && active) setRangeState({ key: requestKey, status: 'unavailable', timezone: null, range: null });
          return;
        }
        if (controller.signal.aborted || !active) return;
        const nextRange = analyticsRange(preset, nextTimezone);
        setRangeState({ key: requestKey, status: 'ready', timezone: nextTimezone, range: nextRange });
        try {
          const analyticsResponse = await googleAnalytics.overview(target, { ...nextRange, timezone: nextTimezone }, controller.signal, selectedConnectionId);
          if (!controller.signal.aborted && active) {
            setAnalyticsState({ key: requestKey, result: analyticsResponse, status: 'ready' });
          }
        } catch (error) {
          if (!controller.signal.aborted && active) {
            setAnalyticsState({ key: requestKey, result: { error: analyticsErrorMessage(error), code: error.response?.data?.code }, status: 'error' });
          }
        }
      } catch {
        if (!controller.signal.aborted && active) setRangeState({ key: requestKey, status: 'unavailable', timezone: null, range: null });
      }
    }

    void load();
    return () => {
      active = false;
      controller.abort();
    };
  }, [activeWorkspace?.id, preset, requestKey, selectedConnectionId, target, targetReady, timezoneAttempt]);

  const result = visibleAnalytics.result;
  const status = visibleRange.status === 'unavailable' ? 'timezone-unavailable' : visibleAnalytics.status;
  const { range, timezone } = visibleRange;
  const series = useMemo(() => normalizeAnalyticsSeries(result?.series || []), [result?.series]);
  const rows = useMemo(() => analyticsChartRows(series), [series]);
  const hasValues = rows.some((row) => Number.isFinite(row.search) || Number.isFinite(row.maps));
  return <section className="card dashboard-card performance-card">
    <div className="card-heading"><div><h2>Performance overview</h2><p>Google Business Profile analytics</p></div><select aria-label="Analytics time period" className="range-select" value={preset} onChange={(event) => setPreset(Number(event.target.value))}><option value={7}>Last 7 days</option><option value={30}>Last 30 days</option></select></div>
    {range && timezone
      ? <p className="detail-text">{range.startDate} to {range.endDate} ({timezone})</p>
      : <p className="detail-text" role={targetReady ? 'status' : undefined}>{status === 'timezone-unavailable' ? 'Business timezone is unavailable. Reporting is waiting for timezone settings.' : targetReady ? 'Loading business timezone…' : 'Select a Google location to determine the business timezone.'}</p>}
    {result?.coverage?.complete === false && <Notice tone="warning">Google returned incomplete daily coverage. Missing values are shown as unavailable.</Notice>}
    <div className="chart-wrap">
      {status === 'idle' && <EmptyState icon={BarChart3} title="Choose a Google location" description={targetPrompt(target, activeWorkspace, connection, selectedConnectionId)} />}
      {status === 'loading' && <section className="analytics-loading" role="status">Loading Google analytics…</section>}
      {status === 'timezone-unavailable' && <EmptyState icon={BarChart3} title="Business timezone unavailable" description="Set or restore the business timezone before loading reporting data."><button type="button" className="button button-secondary" onClick={() => setTimezoneAttempt((value) => value + 1)}>Retry</button></EmptyState>}
      {status === 'error' && <Notice tone="error">{result.error}</Notice>}
      {status === 'ready' && !hasValues && <EmptyState icon={BarChart3} title="No reporting data" description="Google returned no daily values for this range." />}
      {status === 'ready' && hasValues && <div className="chart-canvas" aria-label="Google Business Profile performance chart"><ResponsiveContainer width="100%" height="100%">
        <AreaChart data={rows} margin={{ top: 7, right: 20, left: 7, bottom: 0 }}>
          <CartesianGrid stroke="#e9ebf4" strokeDasharray="4 5" vertical={false} />
          <XAxis dataKey="date" axisLine={false} tickLine={false} tick={{ fill: '#66728a', fontSize: 11 }} tickMargin={12} minTickGap={24} tickFormatter={chartDate} />
          <YAxis hide domain={[0, 'auto']} />
          <Tooltip labelFormatter={chartDate} />
          <Legend />
          <Area type="monotone" dataKey="search" name="Search impressions" stroke="#7654ec" fill="#e8e2fc" isAnimationActive={false} connectNulls={false} />
          <Area type="monotone" dataKey="maps" name="Maps impressions" stroke="#3980d8" fill="#dceafb" isAnimationActive={false} connectNulls={false} />
        </AreaChart>
      </ResponsiveContainer></div>}
    </div>
  </section>;
}

export default function DashboardPage() {
  const { user, activeWorkspace } = useAuth();
  const { connection, selectedConnectionId, loading, error } = useGoogle();
  const { drafts } = useDrafts();
  const locations = useGoogleDirectory('locationCount');
  const [targetState, setTargetState] = useState({ workspaceId: '', connectionId: '', target: { business: null, account: null, location: null } });
  const [googleLabel] = connectionLabel(connection, loading, error);
  const connected = connection?.connected === true;
  const target = targetState.workspaceId === activeWorkspace?.id && targetState.connectionId === selectedConnectionId
    ? targetState.target
    : { business: null, account: null, location: null };
  const selectedTarget = activeWorkspace?.id && target.business && String(target.business.id) === String(activeWorkspace.id)
    ? target
    : { business: activeWorkspace ? { id: activeWorkspace.id, name: activeWorkspace.name } : null, account: null, location: null };
  const updateTarget = (next) => {
    const scopedTarget = !activeWorkspace?.id || String(next.business?.id) !== String(activeWorkspace.id)
      ? { business: selectedTarget.business, account: null, location: null }
      : next;
    setTargetState({ workspaceId: activeWorkspace?.id ?? '', connectionId: selectedConnectionId, target: scopedTarget });
  };

  const metrics = [
    { title: 'Google connection', value: googleLabel, detail: 'Live connection status', icon: Link2, tone: 'violet', compact: true },
    { title: 'Business locations', value: locations.data?.count ?? (locations.loading ? 'Loading…' : 'Unavailable'), detail: locations.data ? 'Accessible on Google' : googleLabel, icon: MapPin, tone: 'blue', compact: !locations.data, retry: locations.connectionError || locations.code === 'reauthorization_required' ? locations.retryConnection : locations.error ? locations.retry : undefined },
    { title: 'Post drafts', value: drafts.filter((draft) => !draft.scheduledAt).length, detail: 'Saved in this browser', icon: FileText, tone: 'mint' },
  ];
  const activity = drafts.map((draft) => ({ id: draft.id, title: draft.title, type: draft.scheduledAt ? 'Post planned locally' : 'Draft saved locally', at: draft.updatedAt, to: `/posts?post=${draft.id}`, icon: draft.scheduledAt ? CalendarDays : FileText }));
  if (connected && connection.connectedAt) activity.push({ id: 'google', title: 'Google account connected', type: 'Live Google connection', at: connection.connectedAt, to: '/business-profiles', icon: Link2 });
  activity.sort((a, b) => new Date(b.at) - new Date(a.at));

  return <div className="dashboard-page">
    <PageHeading title="Overview" description={`Welcome back, ${user.name.split(' ')[0]}. Here’s what’s happening in your ${BRANDING.displayName} workspace.`}>
      <Link className="button button-primary" to="/posts?compose=1"><Plus size={18} /> Create post</Link>
    </PageHeading>
    <section className="dashboard-commandbar" aria-label="Google connection status">
      <div className="dashboard-command-status"><span className={`status-pulse${connected ? ' is-connected' : ''}`} aria-hidden="true" /><div><span className="eyebrow">GOOGLE BUSINESS PROFILE</span><strong>{connected ? 'Connected and ready' : 'Connection required'}</strong><p>{connected ? 'Your workspace can access its selected Google Business Profile.' : 'Connect Google to load locations, analytics and publishing tools.'}</p></div></div>
      <div className="dashboard-command-actions"><Link className="button button-secondary" to="/business-profiles">{connected ? 'Manage connection' : 'Connect Google'}<ArrowUpRight size={16} /></Link></div>
      <svg className="dashboard-waves" viewBox="0 0 900 220" preserveAspectRatio="none" aria-hidden="true"><path d="M0 160C150 90 250 205 390 132S650 30 900 95V220H0Z" /><path d="M0 186C180 112 286 220 452 154S700 74 900 118V220H0Z" /></svg>
      <img className="dashboard-storefront" src="/storefront-illustration.png" alt="" aria-hidden="true" />
    </section>
    <section className="metrics-grid" aria-label="Workspace summary">
      {metrics.map(({ title, value, detail, icon: Icon, tone, compact, retry }) => <article className="card metric-card" key={title}><div className="metric-top"><span className={`tinted-icon tint-${tone}`}><Icon size={19} /></span></div><p>{title}</p><strong className={compact ? 'metric-text' : ''}>{value}</strong><small>{detail}</small>{retry && <button className="button button-quiet button-small metric-retry" onClick={retry}>Retry location count</button>}</article>)}
    </section>
    <section className="card form-card review-location"><div className="connection-main"><span className="tinted-icon tint-violet"><Store size={19} /></span><div className="section-intro"><span className="eyebrow">REPORTING SCOPE</span><h2>Performance location</h2><p>Choose the Google account and location for this workspace.</p></div></div><PostTargetFields target={selectedTarget} onChange={updateTarget} /></section>
    <div className="dashboard-grid"><PerformanceChart target={selectedTarget} activeWorkspace={activeWorkspace} connection={connection} selectedConnectionId={selectedConnectionId} /><section className="card dashboard-card quick-card"><div className="card-heading"><div><h2>Quick actions</h2><p>Pick up where you need to work.</p></div></div><div className="quick-list">{quickActions.map(({ title, description, to, icon: Icon, tone }) => <Link to={to} key={to}><span className={`tinted-icon tint-${tone}`}><Icon size={19} /></span><span><strong>{title}</strong><small>{description}</small></span><ArrowRight size={17} /></Link>)}</div></section></div>
    <section className="card dashboard-card activity-card"><div className="card-heading"><div><h2>Recent activity</h2><p>Google connection events and drafts from this browser.</p></div></div>
      {activity.length ? <ul className="activity-list">{activity.slice(0, 5).map(({ id, title, type, at, to, icon: Icon }) => <li key={id}><Link to={to}><span className="tinted-icon tint-violet"><Icon size={18} /></span><span><strong>{title}</strong><small>{type}</small></span><time dateTime={at}>{new Date(at).toLocaleDateString(undefined, { dateStyle: 'medium' })}</time></Link></li>)}</ul> : <EmptyState icon={Activity} title="No activity yet" description="A connected Google account or a saved draft will appear here." />}
    </section>
  </div>;
}
