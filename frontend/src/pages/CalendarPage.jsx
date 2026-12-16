import { useEffect, useState } from 'react';
import { CalendarDays, ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import { Badge, EmptyState, Notice, PageHeading } from '../components/ui';
import { api, apiMessage } from '../services/api';

const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const CALENDAR_TIMEZONE = 'Asia/Kolkata';
const dateKey = (date) => { const parts = new Intl.DateTimeFormat('en-CA', { timeZone: CALENDAR_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date); const values = Object.fromEntries(parts.filter(({ type }) => type !== 'literal').map(({ type, value }) => [type, value])); return `${values.year}-${values.month}-${values.day}`; };
const zonedBoundary = (date, end = false) => new Date(`${date}T${end ? '23:59:59.999' : '00:00:00.000'}+05:30`).toISOString();

export default function CalendarPage() {
  const navigate = useNavigate();
  const [month, setMonth] = useState(() => new Date(new Date().getFullYear(), new Date().getMonth(), 1));
  const [entries, setEntries] = useState([]); const [loading, setLoading] = useState(true); const [error, setError] = useState(null); const [version, setVersion] = useState(0);
  const start = (month.getDay() + 6) % 7;
  const total = Math.ceil((start + new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate()) / 7) * 7;
  const today = dateKey(new Date());
  const rangeStart = dateKey(new Date(month.getFullYear(), month.getMonth(), 1)); const rangeEnd = dateKey(new Date(month.getFullYear(), month.getMonth() + 1, 0));
  useEffect(() => { let active = true; const reset = setTimeout(() => { setLoading(true); setError(null); setEntries([]); }, 0); api.get('/content/calendar', { params: { start: zonedBoundary(rangeStart), end: zonedBoundary(rangeEnd, true) } }).then(({ data }) => { if (active) setEntries(data.entries ?? []); }).catch((e) => { if (active) setError(apiMessage(e, 'Unable to load workspace calendar.')); }).finally(() => { if (active) setLoading(false); }); return () => { clearTimeout(reset); active = false; }; }, [rangeStart, rangeEnd, version]);
  const listed = entries;
  const monthName = month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });

  function shift(delta) { setMonth(new Date(month.getFullYear(), month.getMonth() + delta, 1)); }
  async function addEntry(day) { const title = globalThis.prompt('Calendar entry title'); if (!title?.trim()) return; try { await api.post('/content/calendar', { title: title.trim(), startsAt: zonedBoundary(day).replace('T00:00:00.000Z', 'T09:00:00.000Z') }); setVersion((v) => v + 1); } catch (e) { setError(apiMessage(e, 'Unable to create calendar entry.')); } }
  async function removeEntry(entry) { if (!globalThis.confirm(`Delete “${entry.title}”?`)) return; try { await api.delete(`/content/calendar/${entry._id}`); setVersion((v) => v + 1); } catch (e) { setError(apiMessage(e, 'Unable to delete calendar entry.')); } }
  async function moveEntry(entry) { const value = globalThis.prompt('New date and time (ISO format)', new Date(entry.startsAt).toISOString()); if (!value) return; try { await api.patch(`/content/calendar/${entry._id}`, { title: entry.title, startsAt: value }); setVersion((v) => v + 1); } catch (e) { setError(apiMessage(e, 'Unable to reschedule calendar entry.')); } }
  function openEntry(entry) { if (entry.kind === 'GOOGLE_POST' && entry.draft) { navigate(`/posts?post=${entry.draft}`); return; } moveEntry(entry); }
  const entryLabel = (entry) => entry.kind === 'GOOGLE_POST' ? `Google post · ${String(entry.status || '').toLowerCase()}` : 'Local note';

  return <>
    <PageHeading title="Calendar" description="Plan content in your workspace calendar."><Link className="button button-primary" to="/posts?compose=1"><Plus size={18} /> Create post</Link></PageHeading>{error && <Notice tone="error" action={<button className="button button-secondary button-small" onClick={() => setVersion((v) => v + 1)}>Retry</button>}>{error}</Notice>}
    <section className="card calendar-card" aria-label="Monthly calendar">
      <div className="calendar-heading"><div className="inline-title"><CalendarDays size={20} /><h2>{monthName}</h2></div><div className="calendar-controls"><button className="button button-secondary button-small" onClick={() => setMonth(new Date(new Date().getFullYear(), new Date().getMonth(), 1))}>Today</button><button className="icon-button" aria-label="Previous month" onClick={() => shift(-1)}><ChevronLeft size={20} /></button><button className="icon-button" aria-label="Next month" onClick={() => shift(1)}><ChevronRight size={20} /></button></div></div>
      <div className="calendar-grid">{days.map((day) => <div className="weekday" key={day}>{day}</div>)}
        {Array.from({ length: total }, (_, index) => {
          const date = new Date(month.getFullYear(), month.getMonth(), index - start + 1);
          const key = dateKey(date);
          return <div key={key} className={`calendar-cell${date.getMonth() !== month.getMonth() ? ' other-month' : ''}`}>
            <Link aria-current={key === today ? 'date' : undefined} className={`calendar-day${key === today ? ' today' : ''}`} aria-label={`Plan a post for ${date.toLocaleDateString(undefined, { dateStyle: 'long' })}`} to={`/posts?compose=1&day=${key}`}>{date.getDate()}</Link>
            {entries.filter((entry) => dateKey(new Date(entry.startsAt)) === key).slice(0, 3).map((entry) => <button className={`calendar-event${entry.kind === 'GOOGLE_POST' ? ' calendar-event-google' : ''}`} type="button" onClick={() => openEntry(entry)} title={entryLabel(entry)} key={entry._id}><span />{entry.kind === 'GOOGLE_POST' ? `${entry.title} · ${String(entry.status || '').toLowerCase()}` : entry.title}</button>)}{entries.filter((entry) => dateKey(new Date(entry.startsAt)) === key).length > 3 && <span className="calendar-more">+{entries.filter((entry) => dateKey(new Date(entry.startsAt)) === key).length - 3} more</span>}<button className="calendar-day-add" type="button" onClick={() => addEntry(key)} aria-label={`Add entry for ${key}`}><Plus size={12} /></button>
          </div>;
        })}
      </div>
    </section>
    <section className="card dashboard-card"><div className="card-heading"><div><h2>Planned this month</h2><p>Scheduled Google posts and local planning notes for {monthName}.</p></div><Badge tone="purple">{listed.filter((entry) => entry.kind === 'GOOGLE_POST').length} Google posts</Badge></div>
      {loading ? <p role="status">Loading workspace calendar…</p> : listed.length ? <ul className="activity-list">{listed.map((entry) => <li key={entry._id}><span className="tinted-icon tint-violet"><CalendarDays size={18} /></span><div><strong>{entry.title}</strong><small className="muted">{entryLabel(entry)}</small></div><time dateTime={entry.startsAt}>{new Date(entry.startsAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>{entry.kind === 'GOOGLE_POST' ? <Badge tone={entry.status === 'PUBLISHED' ? 'green' : entry.status === 'FAILED' || entry.status === 'BLOCKED' ? 'red' : 'purple'}>{entry.status}</Badge> : <button className="button button-quiet button-small" onClick={() => removeEntry(entry)}>Delete</button>}</li>)}</ul> : <EmptyState icon={CalendarDays} title="Nothing planned this month" description="Select a day or add a workspace calendar entry." />}
    </section>
  </>;
}
