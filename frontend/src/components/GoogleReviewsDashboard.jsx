import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, LoaderCircle, MessageSquare, RefreshCw, Star } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useGoogle } from '../hooks/contexts';
import { apiMessage } from '../services/api';
import { api } from '../services/api';
import { googlePosts } from '../services/googlePosts';
import { googleReviews } from '../services/googleReviews';
import GoogleReviewCard from './GoogleReviewCard';
import PostConfirmation from './PostConfirmation';
import { EmptyState, Notice, Badge } from './ui';

const sorts = [['updateTime desc', 'Recently updated'], ['rating desc', 'Highest rating'], ['rating', 'Lowest rating']];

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
  const [drafts, setDrafts] = useState([]); const [aiBusy, setAiBusy] = useState(null);
  const [draftEdits, setDraftEdits] = useState({}); const [draftConfirmation, setDraftConfirmation] = useState(null);
  const [syncing, setSyncing] = useState(false); const [syncInfo, setSyncInfo] = useState(null);
  const [syncHistory, setSyncHistory] = useState(null);
  const pageToken = pages.at(-1);
  const requestId = JSON.stringify([orderBy, pageToken, version, selectedConnectionId]);
  const current = result?.requestId === requestId ? result : null;
  const data = current?.data;
  const next = data?.nextPageToken && !pages.includes(data.nextPageToken);

  useEffect(() => {
    const controller = new AbortController();
    googleReviews.list(target, { pageSize: 20, pageToken, orderBy }, controller.signal, selectedConnectionId).then((page) => {
      if (!controller.signal.aborted) setResult({ requestId, data: page });
    }).catch((error) => {
      if (!controller.signal.aborted) setResult({ requestId, error: apiMessage(error, 'Unable to load Google reviews.'), code: error.response?.data?.code });
    });
    return () => controller.abort();
  }, [orderBy, pageToken, requestId, target, selectedConnectionId]);
  useEffect(() => { let active=true; api.get('/review-replies').then(({data})=>{if(active)setDrafts(data.drafts??[]);}).catch(()=>{}); return ()=>{active=false;}; }, [target, selectedConnectionId, version]);
  async function generateReply(review){setAiBusy(review.id);try{const {data}=await api.post('/review-replies/generate',{accountId:target.account.id,locationId:target.location.id,reviewId:review.id,rating:review.starRating,reviewText:review.comment,reviewerName:review.reviewer?.displayName,connectionId:selectedConnectionId});setDrafts((d)=>[data.draft,...d.filter((x)=>x._id!==data.draft._id)]);}catch(e){setMessage({tone:'error',text:apiMessage(e,'Unable to generate an AI reply.')});}finally{setAiBusy(null);}}
  async function draftAction(id,action){setAiBusy(id);try{const {data}=await api.post(`/review-replies/${id}/${action}`);setDrafts((d)=>d.map((x)=>x._id===id?data.draft:x));}catch(e){setMessage({tone:'error',text:apiMessage(e,'Unable to update the AI reply draft.')});}finally{setAiBusy(null);}}
  async function saveDraft(draft){const reply=(draftEdits[draft._id]??draft.editedReply??draft.generatedReply??'').trim();if(!reply||reply.length>4096){setMessage({tone:'error',text:'Enter a reply between 1 and 4,096 characters.'});return;}setAiBusy(draft._id);try{const {data}=await api.patch(`/review-replies/${draft._id}`,{reply});setDrafts((d)=>d.map((x)=>x._id===draft._id?data.draft:x));setMessage({tone:'success',text:'AI reply draft saved.'});}catch(e){setMessage({tone:'error',text:apiMessage(e,'Unable to save the AI reply.')});}finally{setAiBusy(null);}}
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
          <button className="button button-secondary button-small" onClick={syncReviews} disabled={busy || syncing}><RefreshCw size={15} /> {syncing?'Syncing…':'Sync reviews'}</button><button className="button button-secondary button-small" onClick={() => refresh()} disabled={busy || !current}><RefreshCw size={15} /> Refresh</button>
        </div>
      </div>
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
          onReview={() => setConfirmation({ review, comment: editing.comment.trim() })} /><div className="button-row"><button className="button button-secondary button-small" disabled={aiBusy===review.id} onClick={()=>generateReply(review)}>{aiBusy===review.id?'Generating…':'Generate AI reply'}</button>{drafts.filter((d)=>d.reviewId===review.id).map((draft)=><span key={draft._id} className="ai-review-draft"><Badge tone="purple">{draft.status}</Badge>{['GENERATED','APPROVED'].includes(draft.status)&&<><textarea aria-label="AI reply draft" maxLength={4096} value={draftEdits[draft._id]??draft.editedReply??draft.generatedReply??''} onChange={(e)=>setDraftEdits((x)=>({...x,[draft._id]:e.target.value}))}/><button className="button button-small" disabled={aiBusy===draft._id} onClick={()=>saveDraft(draft)}>Save edit</button></>}{draft.status==='GENERATED'&&<button className="button button-small" disabled={aiBusy===draft._id} onClick={()=>draftAction(draft._id,'approve')}>Approve</button>}{draft.status==='APPROVED'&&<button className="button button-primary button-small" disabled={aiBusy===draft._id} onClick={()=>setDraftConfirmation({draft,action:'publish'})}>Publish approved reply</button>}{draft.status==='FAILED'&&<button className="button button-small" disabled={aiBusy===draft._id} onClick={()=>setDraftConfirmation({draft,action:'retry'})}>Retry</button>}</span>)}</div></div>)}</div>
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
  </div>;
}
