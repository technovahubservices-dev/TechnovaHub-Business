import { useState } from 'react';
import { Activity, ArrowRight, ArrowUpRight, BarChart3, CalendarDays, FileText, Link2, MapPin, MessageSquare, Plus, Star, Store } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, XAxis, YAxis } from 'recharts';
import { EmptyState, PageHeading } from '../components/ui';
import { useAuth, useDrafts, useGoogle } from '../hooks/contexts';
import { useGoogleDirectory } from '../hooks/useGoogleDirectory';
import { connectionLabel } from '../services/presentation';

const quickActions = [
  { title: 'Create a draft', description: 'Write your next update', to: '/posts?compose=1', icon: FileText, tone: 'violet' },
  { title: 'Open calendar', description: 'Plan upcoming content', to: '/calendar', icon: CalendarDays, tone: 'blue' },
  { title: 'Review inbox', description: 'Open the reply workspace', to: '/reviews', icon: MessageSquare, tone: 'amber' },
];

function PerformanceChart() {
  const [range, setRange] = useState(7);
  const data = Array.from({ length: 7 }, (_, index) => {
    const date = new Date();
    date.setDate(date.getDate() - Math.round((6 - index) * (range - 1) / 6));
    return { date: new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(date), views: null };
  });
  return <section className="card dashboard-card performance-card">
    <div className="card-heading"><div><h2>Performance overview</h2><p>Google Business Profile analytics</p></div><select aria-label="Analytics time period" className="range-select" value={range} onChange={(event) => setRange(Number(event.target.value))}><option value={7}>Last 7 days</option><option value={30}>Last 30 days</option></select></div>
    <div className="chart-wrap">
      <div className="chart-canvas" aria-hidden="true"><ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 7, right: 20, left: 7, bottom: 0 }}>
          <CartesianGrid stroke="#e9ebf4" strokeDasharray="4 5" vertical={false} />
          <XAxis dataKey="date" axisLine={false} tickLine={false} tick={{ fill: '#66728a', fontSize: 11 }} tickMargin={12} minTickGap={24} />
          <YAxis hide domain={[0, 4]} ticks={[0, 1, 2, 3, 4]} />
          <Area type="monotone" dataKey="views" stroke="#7654ec" fill="#e8e2fc" isAnimationActive={false} />
        </AreaChart>
      </ResponsiveContainer></div>
      <div className="chart-overlay"><span><BarChart3 size={22} /></span><strong>No reporting data</strong><p>Analytics will appear when reporting is available.</p></div>
    </div>
  </section>;
}

export default function DashboardPage() {
  const { user } = useAuth();
  const { connection, loading, error } = useGoogle();
  const { drafts } = useDrafts();
  const locations = useGoogleDirectory('locationCount');
  const [googleLabel] = connectionLabel(connection, loading, error);
  const connected = connection?.connected === true;
  const metrics = [
    { title: 'Google connection', value: googleLabel, detail: 'Live connection status', icon: Link2, tone: 'violet', compact: true },
    { title: 'Business locations', value: locations.data?.count ?? (locations.loading ? 'Loading…' : 'Unavailable'), detail: locations.data ? 'Accessible on Google' : googleLabel, icon: MapPin, tone: 'blue', compact: !locations.data, retry: locations.connectionError || locations.code === 'reauthorization_required' ? locations.retryConnection : locations.error ? locations.retry : undefined },
    { title: 'Post drafts', value: drafts.filter((draft) => !draft.scheduledAt).length, detail: 'Saved in this browser', icon: FileText, tone: 'mint' },
  ];
  const activity = drafts.map((draft) => ({ id: draft.id, title: draft.title, type: draft.scheduledAt ? 'Post planned locally' : 'Draft saved locally', at: draft.updatedAt, to: `/posts?post=${draft.id}`, icon: draft.scheduledAt ? CalendarDays : FileText }));
  if (connected && connection.connectedAt) activity.push({ id: 'google', title: 'Google account connected', type: 'Live Google connection', at: connection.connectedAt, to: '/business-profiles', icon: Link2 });
  activity.sort((a, b) => new Date(b.at) - new Date(a.at));

  return <>
    <PageHeading title="Overview" description={`Welcome back, ${user.name.split(' ')[0]}. Here’s what’s happening in your workspace.`}>
      <Link className="button button-primary" to="/posts?compose=1"><Plus size={18} /> Create post</Link>
    </PageHeading>
    <section className="dashboard-hero">
      <div className="hero-content"><span className="hero-kicker"><Store size={14} /> GOOGLE BUSINESS PROFILE</span><h2>{connected ? 'Your Google account is connected' : 'Bring your Google presence into focus'}</h2><p>{connected ? 'Manage your connection and keep your content plans organized from one workspace.' : 'Connect your Google account to authorize access to your Business Profile.'}</p><Link className="button hero-button" to="/business-profiles">{connected ? 'Manage connection' : 'Connect Google Account'}<ArrowUpRight size={16} /></Link></div>
      <div className="hero-art" aria-hidden="true"><div className="hero-orbit orbit-one" /><div className="hero-orbit orbit-two" /><div className="hero-orbit orbit-three" /><i className="art-spark spark-one" /><i className="art-spark spark-two" /><i className="art-spark spark-three" /><div className="hero-tile tile-left"><MapPin /></div><div className="hero-tile tile-main"><Store /></div><div className="hero-tile tile-right"><Star /></div></div>
    </section>
    <section className="metrics-grid" aria-label="Workspace summary">
      {metrics.map(({ title, value, detail, icon: Icon, tone, compact, retry }) => <article className="card metric-card" key={title}><div className="metric-top"><span className={`tinted-icon tint-${tone}`}><Icon size={19} /></span></div><p>{title}</p><strong className={compact ? 'metric-text' : ''}>{value}</strong><small>{detail}</small>{retry && <button className="button button-quiet button-small metric-retry" onClick={retry}>Retry location count</button>}</article>)}
    </section>
    <div className="dashboard-grid"><PerformanceChart /><section className="card dashboard-card quick-card"><div className="card-heading"><div><h2>Quick actions</h2><p>Pick up where you need to work.</p></div></div><div className="quick-list">{quickActions.map(({ title, description, to, icon: Icon, tone }) => <Link to={to} key={to}><span className={`tinted-icon tint-${tone}`}><Icon size={19} /></span><span><strong>{title}</strong><small>{description}</small></span><ArrowRight size={17} /></Link>)}</div></section></div>
    <section className="card dashboard-card activity-card"><div className="card-heading"><div><h2>Recent activity</h2><p>Google connection events and drafts from this browser.</p></div></div>
      {activity.length ? <ul className="activity-list">{activity.slice(0, 5).map(({ id, title, type, at, to, icon: Icon }) => <li key={id}><Link to={to}><span className="tinted-icon tint-violet"><Icon size={18} /></span><span><strong>{title}</strong><small>{type}</small></span><time dateTime={at}>{new Date(at).toLocaleDateString(undefined, { dateStyle: 'medium' })}</time></Link></li>)}</ul> : <EmptyState icon={Activity} title="No activity yet" description="A connected Google account or a saved draft will appear here." />}
    </section>
  </>;
}
