/* eslint-disable react-hooks/set-state-in-effect */
import { useEffect, useState } from 'react';
import { CalendarClock, FileText, Pencil, Plus, Trash2 } from 'lucide-react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import GooglePostComposer from '../components/GooglePostComposer';
import PostTargetFields from '../components/PostTargetFields';
import PublishedGooglePosts from '../components/PublishedGooglePosts';
import { Badge, EmptyState, Notice, PageHeading } from '../components/ui';
import { useDrafts, useGoogle } from '../hooks/contexts';
import { useAuth } from '../hooks/contexts';
import GooglePostWeeklyCalendar from '../components/GooglePostRecurringSlots';
import GooglePostAutomationPanel from '../components/GooglePostAutomationPanel';
import { MediaThumbnail } from '../components/GooglePostMediaLibrary';
import { googleId, persistGooglePostTarget, postState, readGooglePostTarget, targetComplete } from '../services/googlePosts';
import { apiMessage, googlePostAutomationApi } from '../services/api';
import { formatZonedDateTime } from '../services/googlePostTime';

const fiveMinutesFromNow = () => new Date(Date.now() + 5 * 60 * 1000);

function DraftList({ drafts, planned }) {
  const { remove } = useDrafts();
  const [deleteId, setDeleteId] = useState(null);
  const [error, setError] = useState('');

  function deleteDraft(id) {
    try { remove(id); setDeleteId(null); setError(''); }
    catch { setError('This browser could not update the saved posts.'); }
  }

  if (!drafts.length) return <EmptyState icon={planned ? CalendarClock : FileText} title={planned ? 'No local plans' : 'No drafts yet'} description={planned ? 'Add a planned date to see a draft on your calendar.' : 'Start a draft to organize your next business update.'}><Link to="/posts?compose=1" className="button button-secondary"><Plus size={16} /> Create post</Link></EmptyState>;

  return <>
    {error && <div className="directory-state"><Notice tone="error">{error}</Notice></div>}
    <div className="table-scroll"><table aria-label={planned ? 'Local post plans' : 'Post drafts'}><thead><tr><th scope="col">Title</th><th scope="col">{planned ? 'Planned date' : 'Updated'}</th><th scope="col">Status</th><th scope="col">Actions</th></tr></thead><tbody>
      {drafts.map((post) => { const id = post.id ?? post._id; if (!id) return null; return <tr key={id}><td><Link to={`/posts?post=${id}`}>{post.title}</Link></td><td>{new Date(post.scheduledAt || post.updatedAt).toLocaleString(undefined, { dateStyle: 'medium', ...(planned && { timeStyle: 'short' }) })}</td><td><Badge tone={planned ? 'purple' : 'neutral'}>{planned ? 'Local plan' : 'Draft'}</Badge></td><td><div className="table-tools">
        {deleteId === id ? <><button className="button button-secondary button-small" onClick={() => deleteDraft(id)}>Delete</button><button className="button button-quiet button-small" onClick={() => setDeleteId(null)}>Cancel</button></>
          : <><Link className="icon-button" to={`/posts?post=${id}`} aria-label={'Edit ' + post.title}><Pencil size={16} /></Link><button className="icon-button" onClick={() => setDeleteId(id)} aria-label={'Delete ' + post.title}><Trash2 size={16} /></button></>}
      </div></td></tr>; })}
    </tbody></table></div>
  </>;
}

function ServerDraftList({ drafts, target, workspaceId, connectionId, onScheduled }) {
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [scheduledIds, setScheduledIds] = useState(() => new Set());
  const [approvedIds, setApprovedIds] = useState(() => new Set());
  if (!drafts.length) return null;
  async function scheduleTestDraft(draft) {
    const id = draft._id ?? draft.id;
    const accountId = googleId(target?.account);
    const locationId = googleId(target?.location);
    if (!id || !workspaceId || !connectionId || !accountId || !locationId) return;
    const scheduledAt = fiveMinutesFromNow();
    const locationName = target?.location?.title || target?.location?.name || locationId;
    const preview = String(draft.content || '').trim().slice(0, 240);
    const confirmed = window.confirm(`Review and schedule this one-time Google Post?\n\nLocation: ${locationName}\nScheduled: ${scheduledAt.toLocaleString()} (in about 5 minutes)\n\nContent:\n${preview}`);
    if (!confirmed) return;
    setBusy(id); setError(''); setMessage('');
    try {
      const result = await googlePostAutomationApi.schedule(id, {
        businessId: workspaceId,
        connectionId,
        accountId,
        locationId,
        scheduledAt: scheduledAt.toISOString(),
      });
      setScheduledIds((current) => new Set(current).add(id));
      setMessage(result.manualAuthorizationRequired
        ? 'The draft was recorded as a manual operation. Automatic queueing requires Automatic Publishing and valid consent.'
        : 'The approved test draft was queued for background publication.');
      onScheduled?.(draft, result);
    } catch (failure) {
      setError(apiMessage(failure, 'Unable to schedule this test draft.'));
    } finally { setBusy(''); }
  }
  async function approveTestDraft(draft) {
    const id = draft._id ?? draft.id;
    const accountId = googleId(target?.account);
    const locationId = googleId(target?.location);
    if (!id || !workspaceId || !connectionId || !accountId || !locationId) return;
    const locationName = target?.location?.title || target?.location?.name || locationId;
    const confirmed = window.confirm(`Review and approve this exact Google Post for ${locationName}?\n\n${String(draft.content || '').trim()}`);
    if (!confirmed) return;
    setBusy(id); setError(''); setMessage('');
    try {
      await googlePostAutomationApi.approveDraft(id, { businessId: workspaceId, connectionId, accountId, locationId });
      setApprovedIds((current) => new Set(current).add(id));
      setMessage('Test draft approved. Review it again before scheduling.');
      onScheduled?.(draft, { approved: true });
    } catch (failure) {
      setError(apiMessage(failure, 'Unable to approve this test draft.'));
    } finally { setBusy(''); }
  }
  return <div className="table-scroll"><table aria-label="Generated Google Post drafts"><thead><tr><th scope="col">Title</th><th scope="col">Scheduled</th><th scope="col">Status</th><th scope="col">Mode</th></tr></thead><tbody>
    {error && <tr><td colSpan="4"><Notice tone="error">{error}</Notice></td></tr>}
    {message && <tr><td colSpan="4"><Notice tone="success">{message}</Notice></td></tr>}
    {drafts.map((draft) => { const id = draft._id ?? draft.id; if (!id) return null; const oneTimeTest = Boolean(draft.generationSlotKey) && !draft.scheduledAt && draft.aiGenerated === true; const approved = draft.approvalStatus === 'APPROVED' || approvedIds.has(id); const alreadyScheduled = scheduledIds.has(id); return <tr key={id}><td><Link to={`/posts?post=${id}`}>{draft.title || 'Untitled Google Post'}</Link></td><td>{draft.scheduledAt ? formatZonedDateTime(draft.scheduledAt, draft.scheduledTimezone || 'UTC') : 'Not scheduled'}</td><td><Badge tone={draft.approvalStatus === 'REJECTED' || draft.status === 'REJECTED' ? 'warning' : approved ? 'success' : 'neutral'}>{approved ? 'Approved' : draft.approvalStatus === 'REJECTED' || draft.status === 'REJECTED' ? 'Rejected' : draft.status || 'DRAFT'}</Badge></td><td><Badge tone="purple">AI generated</Badge>{oneTimeTest && !approved && draft.approvalStatus === 'PENDING' && <button className="button button-secondary button-small" disabled={busy === id} onClick={() => approveTestDraft(draft)}>{busy === id ? 'Approving…' : 'Review & approve'}</button>}{oneTimeTest && approved && <button className="button button-secondary button-small" disabled={busy === id || alreadyScheduled} onClick={() => scheduleTestDraft(draft)}>{busy === id ? 'Scheduling…' : alreadyScheduled ? 'Scheduled' : 'Schedule test in 5 min'}</button>}</td></tr>; })}
  </tbody></table></div>;
}

function GeneratedDraftReviewQueue({ drafts, target, workspaceId, connectionId }) {
  const [queue, setQueue] = useState(() => drafts.filter((draft) => draft.aiGenerated === true && draft.status === 'DRAFT' && draft.approvalStatus === 'PENDING'));
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  useEffect(() => { setQueue(drafts.filter((draft) => draft.aiGenerated === true && draft.status === 'DRAFT' && draft.approvalStatus === 'PENDING')); }, [drafts]);
  if (!queue.length) return null;
  async function review(draft, action) {
    const id = draft._id ?? draft.id;
    const accountId = googleId(target?.account);
    const locationId = googleId(target?.location);
    if (!id || !workspaceId || !connectionId || !accountId || !locationId) return;
    const prompt = action === 'approve' ? `Approve this AI-generated Google Post?\n\n${String(draft.content || '').trim()}` : `Reject this AI-generated Google Post?\n\n${String(draft.content || '').trim()}`;
    if (!window.confirm(prompt)) return;
    setBusy(id); setError('');
    try {
      const input = { businessId: workspaceId, connectionId, accountId, locationId };
      if (action === 'approve') await googlePostAutomationApi.approveDraft(id, input);
      else await googlePostAutomationApi.rejectDraft(id, input);
      setQueue((current) => current.filter((item) => String(item._id ?? item.id) !== String(id)));
    } catch (failure) { setError(apiMessage(failure, `Unable to ${action} this AI draft.`)); }
    finally { setBusy(''); }
  }
  return <section className="card table-card" aria-label="AI generated draft review queue"><div className="section-intro"><h3>AI-generated draft review</h3><p>Review generated content and its matching Drive image before approval. Image approval is managed in the media library above.</p></div>{error && <Notice tone="error">{error}</Notice>}<div className="activity-list">{queue.map((draft) => { const id = draft._id ?? draft.id; const mediaId = typeof draft.mediaAsset === 'object' ? draft.mediaAsset?._id : draft.mediaAsset; return <article className="activity-item" key={id}><div className="activity-item-main"><strong>{draft.title || 'Untitled Google Post'}</strong><p>{draft.content}</p>{mediaId && <MediaThumbnail media={{ _id: mediaId, filename: 'Generated promotional image' }} />}</div><div className="table-tools"><button type="button" className="button button-primary button-small" disabled={busy === id} onClick={() => void review(draft, 'approve')}>{busy === id ? 'Saving…' : 'Approve draft'}</button><button type="button" className="button button-quiet button-small" disabled={busy === id} onClick={() => void review(draft, 'reject')}>Reject draft</button></div></article>; })}</div></section>;
}

function OperationHistory({ target, workspaceId, connectionId }) {
  const [operations, setOperations] = useState([]);
  const [settings, setSettings] = useState(null);
  const [state, setState] = useState({ loading: false, error: '' });
  const [busy, setBusy] = useState('');
  const [refresh, setRefresh] = useState(0);
  const accountId = googleId(target?.account);
  const locationId = googleId(target?.location);
  useEffect(() => {
    if (!accountId || !locationId || !workspaceId || !connectionId) { setOperations([]); return undefined; }
    let active = true;
    setState({ loading: true, error: '' });
    Promise.all([
      googlePostAutomationApi.operations({ businessId: workspaceId, connectionId, accountId, locationId }),
      googlePostAutomationApi.settings({ businessId: workspaceId, connectionId, accountId, locationId }),
    ]).then(([history, config]) => { if (active) { setOperations(history.operations ?? []); setSettings(config.settings ?? null); setState({ loading: false, error: '' }); } }).catch((error) => { if (active) setState({ loading: false, error: apiMessage(error, 'Unable to load publishing history.') }); });
    return () => { active = false; };
  }, [accountId, locationId, workspaceId, connectionId, refresh]);
  if (!accountId || !locationId || !workspaceId || !connectionId) return null;
  const automatic = settings?.automaticPostsEnabled === true && settings?.postMode === 'AUTOMATIC';
  async function cancel(operation) {
    if (!window.confirm('Cancel this scheduled Google Post?')) return;
    setBusy(operation._id); setState((current) => ({ ...current, error: '' }));
    try { await googlePostAutomationApi.cancel(operation._id, { businessId: workspaceId, connectionId, accountId, locationId }); setRefresh((value) => value + 1); } catch (error) { setState((current) => ({ ...current, error: apiMessage(error, 'Unable to cancel this scheduled post.') })); } finally { setBusy(''); }
  }
  async function reschedule(operation) {
    const value = window.prompt('Enter a future local date/time (YYYY-MM-DDTHH:mm):', operation.scheduledAt ? new Date(operation.scheduledAt).toISOString().slice(0, 16) : '');
    if (!value) return;
    setBusy(operation._id); setState((current) => ({ ...current, error: '' }));
    try { await googlePostAutomationApi.reschedule(operation._id, { businessId: workspaceId, connectionId, accountId, locationId, scheduledAt: new Date(value).toISOString(), timezone: settings?.timezone || 'UTC' }); setRefresh((current) => current + 1); } catch (error) { setState((current) => ({ ...current, error: apiMessage(error, 'Unable to reschedule this post.') })); } finally { setBusy(''); }
  }
  return <section className="card table-card post-operations" aria-label="Google post automation status">
    <div className="table-top"><div className="section-intro"><h2>Publication operations</h2><p>{automatic ? 'Existing queued and completed operations for this location.' : 'Suggestions only: drafts require your review; no automatic publication operations are created.'}</p></div><Badge tone={automatic ? 'success' : 'neutral'}>{automatic ? 'Automatic publishing' : 'Suggestions only'}</Badge></div>
    {settings && <p className="detail-text">Consent: {settings.consentStatus === 'GRANTED' ? 'Recorded' : settings.consentStatus === 'REVOKED' ? 'Revoked' : 'Not recorded'} | Timezone: {settings.timezone || 'UTC'} | Frequency: {settings.postingFrequency || 'WEEKLY'}</p>}
    {state.error && <Notice tone="error">{state.error}</Notice>}
    {state.loading ? <p role="status">Loading publishing history...</p> : !operations.length ? <p className="detail-text">No publication operations for this location yet.</p> : <div className="table-scroll"><table aria-label="Google post publication history"><thead><tr><th>Status</th><th>Scheduled</th><th>Attempts</th><th>Retry</th><th>Actions</th></tr></thead><tbody>{operations.map((operation) => <tr key={operation._id}><td><Badge tone={operation.status === 'PUBLISHED' ? 'success' : ['FAILED', 'BLOCKED'].includes(operation.status) ? 'warning' : 'neutral'}>{operation.status}</Badge>{operation.errorReason && <div className="detail-text">{operation.errorReason}</div>}</td><td>{operation.scheduledAt ? formatZonedDateTime(operation.scheduledAt, settings?.timezone || 'UTC') : '—'}</td><td>{operation.attemptCount ?? 0}</td><td>{operation.nextRetryAt ? formatZonedDateTime(operation.nextRetryAt, settings?.timezone || 'UTC') : '—'}</td><td>{['SCHEDULED', 'QUEUED'].includes(operation.status) && <div className="table-tools"><button className="button button-quiet button-small" disabled={busy === operation._id} onClick={() => reschedule(operation)}>Reschedule</button><button className="button button-quiet button-small" disabled={busy === operation._id} onClick={() => cancel(operation)}>Cancel</button></div>}</td></tr>)}</tbody></table></div>}
  </section>;
}
export default function PostsPage() {
  const { drafts } = useDrafts();
  const { connection, selectedConnectionId } = useGoogle();
  const { activeWorkspace } = useAuth();
  const connectionId = selectedConnectionId;
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [target, setTarget] = useState({ business: null, account: null, location: null });
  const [editing, setEditing] = useState(null);
  const [feedback, setFeedback] = useState('');
  const [serverDraft, setServerDraft] = useState(null);
  const [serverDrafts, setServerDrafts] = useState([]);
  const [operationRefresh, setOperationRefresh] = useState(0);
  const postId = params.get('post');
  const draft = postId && drafts.find(({ id }) => id === postId);
  const day = params.get('day');
  const view = params.get('view');
  const planned = view === 'planned';
  const published = view === 'google';
  const googleEdit = params.get('edit') === 'google' && editing;
  const visible = drafts.filter((post) => Boolean(post.scheduledAt) === planned);
  useEffect(() => {
    const restored = readGooglePostTarget(activeWorkspace?.id, connectionId);
    setTarget(restored || { business: null, account: null, location: null });
  }, [activeWorkspace?.id, connectionId]);
  useEffect(() => { if (!postId || draft) { setServerDraft(null); return undefined; } let active = true; googlePostAutomationApi.getDraft(postId, { businessId: activeWorkspace?.id }).then(({ draft: value }) => { if (active) setServerDraft(value); }).catch(() => { if (active) setServerDraft(null); }); return () => { active = false; }; }, [postId, draft, activeWorkspace?.id]);
  const targetBusinessId = target?.business?.id;
  const targetAccountId = target?.account?.id;
  const targetLocationId = target?.location?.id;
  useEffect(() => {
    if (!activeWorkspace?.id || !connectionId || !targetBusinessId || !targetAccountId || !targetLocationId) { setServerDrafts([]); return undefined; }
    let active = true;
    let inFlight = false;
    const loadServerDrafts = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const { drafts: values } = await googlePostAutomationApi.drafts({ businessId: activeWorkspace.id, connectionId, accountId: googleId({ id: targetAccountId }), locationId: googleId({ id: targetLocationId }) });
        if (active) setServerDrafts(Array.isArray(values) ? values : []);
      } catch {
        if (active) setServerDrafts([]);
      } finally { inFlight = false; }
    };
    void loadServerDrafts();
    const timer = setInterval(loadServerDrafts, 30_000);
    timer.unref?.();
    return () => { active = false; clearInterval(timer); };
  }, [activeWorkspace?.id, connectionId, targetBusinessId, targetAccountId, targetLocationId]);

  function updateTarget(next) {
    setTarget(next);
    persistGooglePostTarget(activeWorkspace?.id, connectionId, next);
  }

  function showGooglePosts() {
    setEditing(null);
    navigate('/posts?view=google');
  }

  function saved(post, draftKept, instagramPublication) {
    const [status] = postState(post.state);
    const message = post.state === 'REJECTED' ? 'Google rejected the post. Review its content before submitting changes.' : 'Google accepted the request. Current status: ' + status + '.';
    const instagramMessage = instagramPublication ? ` Instagram is ${String(instagramPublication.status || 'queued').toLowerCase()} independently; check Instagram history for its final result.` : '';
    setFeedback(message + instagramMessage + (draftKept ? ' The draft is still saved in this browser.' : ''));
    showGooglePosts();
  }

  if (params.get('compose') === '1' || draft || serverDraft || googleEdit) return <GooglePostComposer key={googleEdit?._id ?? googleEdit?.id ?? draft?._id ?? draft?.id ?? serverDraft?._id ?? day ?? 'new'}
    draft={draft || serverDraft} post={googleEdit || null} day={/^\d{4}-\d{2}-\d{2}$/.test(day ?? '') ? day : null} target={target} setTarget={updateTarget} onSaved={saved} onClose={showGooglePosts} />;

  return <>
    <PageHeading title="Posts" description="Draft updates and manage Google Business Profile posts by location."><Link className="button button-primary" to="/posts?compose=1"><Plus size={18} /> Create post</Link></PageHeading>
    <GooglePostAutomationPanel workspaceId={activeWorkspace?.id} target={target} setTarget={updateTarget} connection={connection} selectedConnectionId={selectedConnectionId} workspaceRole={activeWorkspace?.role} />
    {postId && !draft && <Notice tone="warning">This draft is unavailable in this browser.</Notice>}
    {published && feedback && <Notice tone={feedback.startsWith('Google rejected') ? 'warning' : 'success'} action={<button className="button button-quiet button-small" onClick={() => setFeedback('')}>Dismiss</button>}>{feedback}</Notice>}
    <section className="card table-card">
      <div className="table-top"><div className="section-intro"><h2>Post workspace</h2><p>{published ? 'View the status returned by Google for each post.' : 'Drafts generated by automation are saved on the server; personal drafts are saved in this browser.'}</p></div><Badge tone="purple">{published ? 'Live Google data' : 'Server + browser drafts'}</Badge></div>
      <nav className="view-tabs post-tabs" aria-label="Post views">
        <Link aria-current={!planned && !published ? 'page' : undefined} to="/posts">Drafts</Link>
        <Link aria-current={published ? 'page' : undefined} to="/posts?view=google">Google posts</Link>
        <Link aria-current={planned ? 'page' : undefined} to="/posts?view=planned">Local plans</Link>
      </nav>
      {published ? <>
        <div className="directory-state"><PostTargetFields target={target} onChange={(selected) => { updateTarget(selected); setFeedback(''); }} /></div>
        {targetComplete(target) && connection?.connected && <PublishedGooglePosts key={[target.business.id, target.account.id, target.location.id].join('/')} target={target}
          onEdit={(post) => { setEditing(post); setFeedback(''); navigate('/posts?view=google&edit=google'); }} />}
      </> : <>{!planned && <><ServerDraftList drafts={serverDrafts} target={target} workspaceId={activeWorkspace?.id} connectionId={connectionId} onScheduled={(_draft, result) => { setOperationRefresh((value) => value + 1); setFeedback(result.manualAuthorizationRequired ? 'Test draft scheduled as a manual operation; automatic queueing requires valid Automatic Publishing consent.' : 'Test draft queued for background publication.'); }} /><GeneratedDraftReviewQueue drafts={serverDrafts} target={target} workspaceId={activeWorkspace?.id} connectionId={connectionId} /></>}<DraftList key={String(planned)} drafts={visible} planned={planned} /></>}
    </section>
    {connection?.connected && <GooglePostWeeklyCalendar target={target} connectionId={connectionId} workspaceId={activeWorkspace?.id} onEdit={(draft) => { const id = draft._id ?? draft.id; if (id) navigate(`/posts?post=${id}`); }} />}
    <OperationHistory key={operationRefresh} target={target} workspaceId={activeWorkspace?.id} connectionId={connectionId} />
  </>;
}
