import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, LoaderCircle, MessageSquare, RefreshCw, Star } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useGoogle } from '../hooks/contexts';
import { api, apiMessage } from '../services/api';
import { googleId, googlePosts } from '../services/googlePosts';
import { googleReviews } from '../services/googleReviews';
import GoogleReviewCard from './GoogleReviewCard';
import PostConfirmation from './PostConfirmation';
import { EmptyState, Notice, Badge } from './ui';

const sorts = [['updateTime desc', 'Recently updated'], ['rating desc', 'Highest rating'], ['rating', 'Lowest rating']];
const generationReasons = {
  ai_generation_disabled: 'AI draft generation is disabled in workspace settings.',
  already_replied: 'This review already has a Google reply.',
  invalid_review: 'A valid star rating is required.',
  gemini_rate_limited: 'Gemini’s rate limit or quota was reached.',
  gemini_timeout: 'Gemini took too long to respond.',
  gemini_unavailable: 'Gemini is temporarily unavailable.',
  gemini_configuration: 'Check the Gemini key and model configuration.',
  gemini_missing_key: 'The worker has no Gemini API key configured.',
  gemini_invalid_key: 'Gemini rejected the configured API key.',
  gemini_model_unavailable: 'Gemini could not use the configured model with this credential.',
  invalid_generation: 'Gemini returned an unusable draft.',
  generation_retryable: 'Gemini was temporarily unavailable.',
  generation_failed: 'Gemini could not generate a draft.',
  gemini_generation_failed: 'Gemini could not generate a draft.',
  processing_failed: 'Draft generation could not finish.',
  backfill_processing_failed: 'The background job could not finish. Retry generation.',
  gemini_busy: 'Another review is being processed.',
};
const draftLabels = {
  GENERATED: 'Draft ready for approval', APPROVED: 'Approved', PUBLISHED: 'Published',
  PUBLISHING: 'Publishing', FAILED: 'Publishing failed', REJECTED: 'Draft rejected', PENDING: 'Draft pending',
};
const publishingLabels = {
  PREPARATION_QUEUED: 'Publishing preparation queued', PREPARATION_BLOCKED: 'Publishing blocked', PREPARATION_FAILED: 'Publishing preparation failed',
  PUBLISHING_QUEUED: 'Publishing queued', PUBLISHING: 'Publishing', PUBLISHING_BLOCKED: 'Publishing blocked', PUBLISHING_FAILED: 'Publishing failed', PUBLISHED: 'Published',
};
const draftPriority = ['PUBLISHED', 'PUBLISHING', 'APPROVED', 'FAILED', 'GENERATED', 'PENDING', 'REJECTED'];
const jobPending = (job) => ['waiting', 'active', 'delayed', 'prioritized', 'paused'].includes(job?.state);

function DraftBatchStatus({ job, title }) {
  if (!job) return null;
  const progress = job.result ?? job.progress;
  const reason = generationReasons[progress?.reasonCode ?? job.reasonCode ?? progress?.lastFailureCode];
  const waiting = job.state === 'delayed' && progress?.status === 'WAITING' && progress.reasonCode !== 'gemini_busy';
  const label = waiting ? 'Waiting for Gemini cooldown' : job.state === 'active' ? 'Processing'
    : jobPending(job) ? 'Queued' : job.state === 'failed' ? 'Failed'
      : progress?.status === 'STOPPED' ? 'Stopped' : progress?.status === 'SKIPPED' ? 'Skipped' : 'Completed';
  return <div className="detail-text" role="status">
    <strong>{title} · {label}</strong>
    {progress?.total !== undefined && <p>{progress.generated} drafts ready · {progress.failed} failed · {progress.remaining} remaining{progress.skipped > 0 && ` · ${progress.skipped} skipped`}</p>}
    {reason && <p>{reason}{waiting && progress.nextRetryAt ? ` Next attempt at ${new Date(progress.nextRetryAt).toLocaleString()}.` : ''}</p>}
  </div>;
}

export default function GoogleReviewsDashboard({ target }) {
  const { retry: retryConnection, selectedConnectionId } = useGoogle();
  const [orderBy, setOrderBy] = useState(sorts[0][0]);
  const [pages, setPages] = useState([undefined]);
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState(null);
  const [editing, setEditing] = useState(null);
  const [confirmation, setConfirmation] = useState(null);
  const [busy, setBusy] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [message, setMessage] = useState(null);
  const [draftState, setDraftState] = useState(null);
  const [draftStateError, setDraftStateError] = useState(null);
  const [draftVersion, setDraftVersion] = useState(0);
  const [aiBusy, setAiBusy] = useState(null);
  const [draftEdits, setDraftEdits] = useState({}); const [draftConfirmation, setDraftConfirmation] = useState(null);
  const [syncing, setSyncing] = useState(false); const [syncInfo, setSyncInfo] = useState(null);
  const [syncHistory, setSyncHistory] = useState(null);
  const [resetPreview, setResetPreview] = useState(null);
  const pageToken = pages.at(-1);
  const requestId = JSON.stringify([orderBy, pageToken, version, selectedConnectionId]);
  const current = result?.requestId === requestId ? result : null;
  const data = current?.data;
  const next = data?.nextPageToken && !pages.includes(data.nextPageToken);
  const accountId = googleId(target.account);
  const locationId = googleId(target.location);
  const draftScope = JSON.stringify([accountId, locationId, selectedConnectionId]);
  const currentDraftState = draftState?.scope === draftScope ? draftState : null;
  const backfillActive = jobPending(currentDraftState?.backfill);
  const automaticBackfillActive = jobPending(currentDraftState?.automaticBackfill);
  const reviewingGeneration = Boolean(backfillActive || automaticBackfillActive || currentDraftState?.generation.some((item) => ['QUEUED', 'COOLDOWN', 'GENERATING'].includes(item.status)));
  const visibleReviewIds = data?.reviews.map((review) => review.id).join(',');
  const draftsByReview = new Map();
  for (const draft of currentDraftState?.drafts ?? []) {
    const previous = draftsByReview.get(draft.reviewId);
    if (!previous || draftPriority.indexOf(draft.status) < draftPriority.indexOf(previous.status)) draftsByReview.set(draft.reviewId, draft);
  }
  const generationByReview = new Map(currentDraftState?.generation.map((item) => [item.reviewId, item]));

  useEffect(() => {
    const controller = new AbortController();
    googleReviews.list(target, { pageSize: 20, pageToken, orderBy }, controller.signal, selectedConnectionId).then((page) => {
      if (!controller.signal.aborted) setResult({ requestId, data: page });
    }).catch((error) => {
      if (!controller.signal.aborted) setResult({ requestId, error: apiMessage(error, 'Unable to load Google reviews.'), code: error.response?.data?.code });
    });
    return () => controller.abort();
  }, [orderBy, pageToken, requestId, target, selectedConnectionId]);
  useEffect(() => {
    if (!selectedConnectionId || !data) return;
    const controller = new AbortController();
    let timer;
    async function load() {
      try {
        const { data: state } = await api.get('/review-replies/location', {
          params: { accountId, locationId, connectionId: selectedConnectionId, reviewIds: visibleReviewIds }, signal: controller.signal,
        });
        if (!controller.signal.aborted) {
          setDraftState({ ...state, scope: draftScope });
          setDraftStateError(null);
        }
      } catch (error) {
        if (!controller.signal.aborted) setDraftStateError({ scope: draftScope, text: apiMessage(error, 'Unable to load AI draft status.') });
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(load, reviewingGeneration ? 5000 : 30000);
      }
    }
    load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [accountId, locationId, selectedConnectionId, draftScope, data, draftVersion, reviewingGeneration, visibleReviewIds]);

  const reloadDrafts = () => setDraftVersion((value) => value + 1);
  function updateDraft(draft) {
    setDraftState((state) => state?.scope === draftScope
      ? { ...state, drafts: [draft, ...state.drafts.filter((item) => item._id !== draft._id)] }
      : state);
  }

  async function generateReply(review) {
    setAiBusy(review.id);
    setMessage(null);
    try {
      const { data } = await api.post('/review-replies/generate', {
        accountId, locationId, reviewId: review.id, connectionId: selectedConnectionId,
      }, { timeout: 45000 });
      if (data.draft) updateDraft(data.draft);
    } catch (error) {
      const reason = generationReasons[error.response?.data?.processing?.reasonCode];
      setMessage({ tone: 'error', text: reason || apiMessage(error, 'Unable to generate an AI reply.') });
    } finally {
      reloadDrafts();
      setAiBusy(null);
    }
  }

  async function startBackfill() {
    setAiBusy('backfill');
    setMessage(null);
    try {
      const { data } = await api.post('/review-replies/backfill', { accountId, locationId, connectionId: selectedConnectionId });
      setDraftState((state) => state?.scope === draftScope ? { ...state, backfill: { state: data.backfill, jobId: data.jobId } } : state);
      reloadDrafts();
    } catch (error) {
      setMessage({ tone: 'error', text: apiMessage(error, 'Unable to queue missing AI drafts.') });
    } finally {
      setAiBusy(null);
    }
  }
  async function previewReset() {
    setAiBusy('reset'); setMessage(null);
    try {
      const { data } = await api.get('/review-replies/reset-generated/preview', { params: { accountId, locationId, connectionId: selectedConnectionId } });
      setResetPreview(data);
    } catch (error) { setMessage({ tone: 'error', text: apiMessage(error, 'Unable to preview eligible AI drafts.') }); }
    finally { setAiBusy(null); }
  }
  async function confirmReset() {
    if (!resetPreview) return;
    setAiBusy('reset'); setMessage(null);
    try {
      const { data } = await api.post('/review-replies/reset-generated', { accountId, locationId, connectionId: selectedConnectionId, confirmed: true, expectedCount: resetPreview.count });
      setResetPreview(null); setMessage({ tone: 'success', text: `${data.deletedCount} eligible AI draft${data.deletedCount === 1 ? '' : 's'} reset. Generate missing AI drafts to create new suggestions.` }); reloadDrafts();
    } catch (error) { setResetPreview(null); setMessage({ tone: 'error', text: apiMessage(error, 'The draft reset could not be confirmed. Preview again.') }); }
    finally { setAiBusy(null); }
  }

  async function draftAction(id,action){setAiBusy(id);try{const {data}=await api.post(`/review-replies/${id}/${action}`);updateDraft(data.draft);}catch(e){setMessage({tone:'error',text:apiMessage(e,'Unable to update the AI reply draft.')});}finally{reloadDrafts();setAiBusy(null);}}
  async function saveDraft(draft){const reply=(draftEdits[draft._id]??draft.editedReply??draft.generatedReply??'').trim();if(!reply||reply.length>4096){setMessage({tone:'error',text:'Enter a reply between 1 and 4,096 characters.'});return;}setAiBusy(draft._id);try{const {data}=await api.patch(`/review-replies/${draft._id}`,{reply});updateDraft(data.draft);setMessage({tone:'success',text:'AI reply draft saved.'});}catch(e){setMessage({tone:'error',text:apiMessage(e,'Unable to save the AI reply.')});}finally{reloadDrafts();setAiBusy(null);}}
  async function confirmDraftAction(){if(!draftConfirmation)return;const {draft,action}=draftConfirmation;setDraftConfirmation(null);await draftAction(draft._id,action);}
  async function syncReviews(){setSyncing(true);setMessage(null);try{const {data}=await api.post('/google/reviews/sync',null,{params:{businessId:target.business.id,accountId:target.account.id,locationId:target.location.id,connectionId:selectedConnectionId}});setSyncInfo(data);refresh(true);}catch(e){setMessage({tone:'error',text:apiMessage(e,'Unable to synchronize reviews.')});}finally{setSyncing(false);}}
  useEffect(()=>{api.get('/google/reviews/sync/status',{params:{businessId:target.business.id,accountId:target.account.id,locationId:target.location.id,connectionId:selectedConnectionId}}).then(({data})=>setSyncHistory(data.history)).catch(()=>{});},[target,selectedConnectionId,syncInfo]);

  function navigatePage(tokens) {
    setPages(tokens);
    setEditing(null);
    setMessage(null);
    setUnconfirmed(false);
  }

  function refresh(firstPage = false) {
    if (firstPage) navigatePage([undefined]);
    else {
      setMessage(null);
      setUnconfirmed(false);
    }
    setVersion((value) => value + 1);
  }

  async function linkLocation() {
    setBusy(true);
    setMessage(null);
    try { await googlePosts.link(target); refresh(true); }
    catch (error) { setMessage({ tone: 'error', text: apiMessage(error, 'Unable to link this location.'), code: error.response?.data?.code }); }
    finally { setBusy(false); }
  }
  async function relinkLocation() {
    setBusy(true); setMessage(null);
    try { await googlePosts.relink(target, selectedConnectionId); refresh(true); }
    catch (error) { setMessage({ tone: 'error', text: apiMessage(error, 'Unable to relink this location.'), code: error.response?.data?.code }); }
    finally { setBusy(false); }
  }

  async function changeReply() {
    if (!confirmation || busy) return;
    setBusy(true);
    setMessage(null);
    const { review, deleting, comment } = confirmation;
    try {
      const reply = deleting
        ? (await googleReviews.removeReply(target, review.id, selectedConnectionId), null)
        : await googleReviews.reply(target, review.id, comment, selectedConnectionId);
      setResult((currentResult) => currentResult?.requestId === requestId ? {
        ...currentResult, data: { ...currentResult.data, reviews: currentResult.data.reviews.map((item) => item.id === review.id ? { ...item, reply } : item) },
      } : currentResult);
      setEditing(null);
      const rejected = reply?.state === 'REJECTED';
      setMessage({ tone: rejected ? 'warning' : 'success', text: deleting ? 'Google confirmed the reply was deleted.' : rejected
        ? 'Google rejected the reply.' : reply?.state === 'PENDING' ? 'Google received the reply. Moderation is pending.' : 'Google saved the reply.' });
    } catch (error) {
      const code = error.response?.data?.code;
      const uncertain = code === 'mutation_unconfirmed' || !error.response;
      setUnconfirmed(uncertain);
      setMessage({ tone: 'error', code, text: uncertain ? 'Google did not confirm the change. Refresh the reviews before trying again.' : apiMessage(error, 'Unable to change the reply.') });
    } finally { setBusy(false); setConfirmation(null); }
  }

  const reconnect = message?.code === 'reauthorization_required' || current?.code === 'reauthorization_required';
  const blocked = busy || unconfirmed || reconnect;
  const canBackfill = currentDraftState?.canBackfill;

  function renderDraft(review) {
    const draft = draftsByReview.get(review.id);
    const state = generationByReview.get(review.id);
    const hasReply = Boolean(review.reply?.comment || review.reply?.state);
    if (draft) return <div className="ai-review-draft">
      <Badge tone={draft.status === 'FAILED' ? 'warning' : draft.publishingStatus === 'PUBLISHED' ? 'success' : 'purple'}>{draftLabels[draft.status] || draft.status}</Badge>
      {draft.publishingStatus && draft.publishingStatus !== 'GENERATED' && <p className="detail-text">Publishing: {publishingLabels[draft.publishingStatus] || draft.publishingStatus}{draft.publishingReasonCode ? ` (${draft.publishingReasonCode})` : ''}</p>}
      {draft.status === 'GENERATED' && <textarea aria-label="AI reply draft" maxLength={4096} disabled={Boolean(draft.publishingStatus)}
        value={draftEdits[draft._id] ?? draft.editedReply ?? draft.generatedReply ?? ''}
        onChange={(event) => setDraftEdits((edits) => ({ ...edits, [draft._id]: event.target.value }))} />}
      {draft.status === 'APPROVED' && <p className="review-copy">{draft.editedReply || draft.generatedReply}</p>}
      {draft.status === 'FAILED' && <p className="detail-text">Google could not confirm publication.</p>}
      <div className="button-row">
        {draft.status === 'GENERATED' && <>
          <button className="button button-small" disabled={Boolean(aiBusy)} onClick={() => saveDraft(draft)}>Save edit</button>
          {target.business.isOwner && !hasReply && !draft.publishingStatus && <button className="button button-small" disabled={Boolean(aiBusy)} onClick={() => draftAction(draft._id, 'approve')}>Approve</button>}
        </>}
        {draft.status === 'APPROVED' && target.business.isOwner && !hasReply && <button className="button button-primary button-small" disabled={Boolean(aiBusy)} onClick={() => setDraftConfirmation({ draft, action: 'publish' })}>Publish approved reply</button>}
        {draft.status === 'FAILED' && target.business.isOwner && !hasReply && <button className="button button-small" disabled={Boolean(aiBusy)} onClick={() => setDraftConfirmation({ draft, action: 'retry' })}>Retry publishing</button>}
      </div>
    </div>;
    if (hasReply) return <Badge tone="success">Google reply exists</Badge>;
    if (!currentDraftState) return null;
    if (!state) return <p className="detail-text">Sync this location to make this review available for AI drafting.</p>;
    if (state.status === 'GENERATING') return <Badge tone="purple">Processing AI draft…</Badge>;
    if (aiBusy === review.id || state.status === 'QUEUED' || (state.status === 'COOLDOWN' && state.reasonCode === 'gemini_busy')) return <Badge tone="purple">Queued</Badge>;
    const reason = generationReasons[state.reasonCode];
    if (state.status === 'INELIGIBLE') return <p className="detail-text">{reason}</p>;
    if (state.status === 'COOLDOWN') return <div className="ai-review-draft">
      <Badge tone="warning">Waiting for Gemini cooldown</Badge>
      <p className="detail-text">{reason || 'Draft generation encountered a temporary error.'} Next attempt after {new Date(state.nextRetryAt).toLocaleString()}.</p>
    </div>;
    const failed = state.status === 'GENERATION_FAILED';
    return <div className="ai-review-draft">
      <Badge tone={failed ? 'warning' : 'neutral'}>{failed ? 'Generation failed' : 'No AI draft'}</Badge>
      {failed && <p className="detail-text">{reason || 'Draft generation failed.'}</p>}
      <button className="button button-secondary button-small" disabled={Boolean(aiBusy) || backfillActive} onClick={() => generateReply(review)}>
        {failed ? 'Retry AI generation' : 'Generate AI reply'}
      </button>
    </div>;
  }

  return <div className="reviews-dashboard">
    {message && <Notice tone={message.tone}>{message.text}</Notice>}
    {reconnect && <div className="button-row"><Link className="button button-secondary" to="/business-profiles" onClick={retryConnection}>Reconnect Google</Link></div>}
    {data && <div className="review-summary">
      <div className="card review-stat"><span className="tinted-icon tint-amber"><Star size={19} /></span><div><p>Average rating</p><strong>{data.averageRating === null ? 'Unavailable' : `${data.averageRating.toFixed(1)} / 5`}</strong></div></div>
      <div className="card review-stat"><span className="tinted-icon tint-violet"><MessageSquare size={19} /></span><div><p>Total reviews</p><strong>{data.totalReviewCount?.toLocaleString() ?? 'Unavailable'}</strong></div></div>
    </div>}
    <section className="card dashboard-card review-inbox" aria-labelledby="review-inbox-title">
      <div className="card-heading"><div><h2 id="review-inbox-title">Review inbox</h2><p>{target.location.name || target.location.id}</p></div>
        <div className="button-row">
          <select className="range-select" aria-label="Sort Google reviews" value={orderBy} disabled={busy || unconfirmed} onChange={(event) => { setOrderBy(event.target.value); navigatePage([undefined]); }}>
            {sorts.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          {target.business.isOwner && (canBackfill || backfillActive) && <button className="button button-secondary button-small" onClick={startBackfill} disabled={Boolean(aiBusy) || backfillActive}>
            {backfillActive ? 'Backfill in progress' : 'Generate missing AI drafts'}
          </button>}
          {target.business.isOwner && <button className="button button-secondary button-small" onClick={previewReset} disabled={Boolean(aiBusy) || backfillActive}>Reset eligible AI drafts</button>}
          <button className="button button-secondary button-small" onClick={syncReviews} disabled={busy || syncing}><RefreshCw size={15} /> {syncing?'Syncing…':'Sync reviews'}</button><button className="button button-secondary button-small" onClick={() => refresh()} disabled={busy || !current}><RefreshCw size={15} /> Refresh</button>
        </div>
      </div>
      {draftStateError?.scope === draftScope && <Notice tone="error">{draftStateError.text}</Notice>}
      <DraftBatchStatus job={currentDraftState?.backfill} title="Missing AI drafts" />
      {(automaticBackfillActive || currentDraftState?.automaticBackfill?.state === 'failed') && <DraftBatchStatus job={currentDraftState.automaticBackfill} title="Automatic suggestions" />}
      {!current && <div className="directory-state route-loading" role="status"><LoaderCircle size={17} className="spinner" /> Loading Google reviews…</div>}
      {current?.error && <div className="reviews-dashboard"><Notice tone="error">{current.error}</Notice><div className="button-row">
        {current.code === 'connection_location_mismatch' && target.business.isOwner && selectedConnectionId && <button className="button button-primary" onClick={relinkLocation} disabled={busy}>Relink location to selected connection</button>}
        {current.code === 'location_not_linked' && target.business.isOwner && <button className="button button-primary" onClick={linkLocation} disabled={busy}>{busy ? 'Linking…' : 'Link location to business'}</button>}
        <button className="button button-secondary" onClick={() => refresh(true)} disabled={busy}>Try again</button>
      </div></div>}
      {syncInfo && <Notice tone="success">Synchronized reviews: {syncInfo.created ?? 0} new, {syncInfo.updated ?? 0} updated, {syncInfo.unchanged ?? 0} unchanged.</Notice>}{syncHistory && <p className="detail-text">Last sync: {syncHistory.completedAt ? new Date(syncHistory.completedAt).toLocaleString() : 'in progress'} · {syncHistory.status}</p>}{data && <>
        {data.reviews.length ? <div className="google-reviews-list">{data.reviews.map((review) => <div key={review.id}><GoogleReviewCard review={review}
          editing={editing?.id === review.id ? editing : null} disabled={blocked}
          onEdit={() => { setMessage(null); setEditing({ id: review.id, comment: review.reply?.comment ?? '' }); }}
          onDelete={() => setConfirmation({ deleting: true, review })}
          onChange={(comment) => setEditing({ id: review.id, comment })}
          onCancel={() => setEditing(null)}
          onReview={() => setConfirmation({ review, comment: editing.comment.trim() })} />
          {renderDraft(review)}
        </div>)}</div>
          : <EmptyState icon={MessageSquare} title="No reviews on this page" description="Google returned no reviews for this page of the selected location." />}
        {(pages.length > 1 || next) && <nav className="directory-pagination" aria-label="Review pages">
          <button className="button button-secondary button-small" disabled={pages.length === 1 || busy || unconfirmed} onClick={() => navigatePage(pages.slice(0, -1))}><ChevronLeft size={16} /> Previous</button>
          <span>Page {pages.length}</span>
          <button className="button button-secondary button-small" disabled={!next || busy || unconfirmed} onClick={() => navigatePage([...pages, data.nextPageToken])}>Next <ChevronRight size={16} /></button>
        </nav>}
      </>}
    </section>
    {confirmation && <PostConfirmation title={confirmation.deleting ? 'Delete this business reply?' : 'Send this reply to Google?'} action={confirmation.deleting ? 'Confirm deletion' : 'Confirm reply'}
      pending={busy} onConfirm={changeReply} onCancel={() => setConfirmation(null)}>
      <p><strong>{target.location.name || target.location.id}</strong> · {confirmation.review.reviewer?.isAnonymous ? 'Anonymous reviewer' : confirmation.review.reviewer?.displayName || 'Google reviewer'}</p>
      <p className="review-copy">{confirmation.deleting ? confirmation.review.reply.comment : confirmation.comment}</p>
      {confirmation.deleting ? <p>The customer’s review stays on Google.</p> : <p>Google may moderate the reply before displaying it.</p>}
    </PostConfirmation>}
    {draftConfirmation && <PostConfirmation title={draftConfirmation.action==='retry'?'Retry failed reply?':'Publish approved AI reply?'} action={draftConfirmation.action==='retry'?'Retry':'Publish reply'} pending={Boolean(aiBusy)} onConfirm={confirmDraftAction} onCancel={()=>setDraftConfirmation(null)}><p>This action will use the workspace-authorized Google connection.</p>{draftConfirmation.action==='publish'&&<p className="review-copy">{draftConfirmation.draft.editedReply||draftConfirmation.draft.generatedReply}</p>}<p>{draftConfirmation.action==='publish'?'The reply will be visible publicly on Google.':'Only explicitly failed replies can be retried.'}</p></PostConfirmation>}
    {resetPreview && <PostConfirmation title="Reset eligible AI drafts?" action="Confirm reset" pending={Boolean(aiBusy)} onConfirm={confirmReset} onCancel={() => setResetPreview(null)}><p>{resetPreview.count} generated draft{resetPreview.count === 1 ? '' : 's'} are eligible for reset at this selected Google location.</p><p>Approved, published, rejected, pending, failed, active, and uncertain publishing work will remain unchanged. No Google reviews or replies will be modified.</p></PostConfirmation>}
  </div>;
}
