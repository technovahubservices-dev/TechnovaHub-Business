import { useEffect, useState } from 'react';
import { FileText, LoaderCircle, Pencil, RefreshCw, Trash2 } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useGoogle } from '../hooks/contexts';
import { apiMessage } from '../services/api';
import { googlePosts, postState, postTypes } from '../services/googlePosts';
import PostConfirmation from './PostConfirmation';
import { Badge, EmptyState, Notice } from './ui';

export default function PublishedGooglePosts({ target, onEdit }) {
  const { retry: retryConnection, selectedConnectionId } = useGoogle();
  const [pages, setPages] = useState([undefined]);
  const [version, setVersion] = useState(0);
  const [page, setPage] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const pageToken = pages.at(-1);
  const current = page?.pageToken === pageToken && page?.version === version ? page : null;
  const nextToken = current?.data?.nextPageToken;
  const next = nextToken && !pages.includes(nextToken);

  useEffect(() => {
    const controller = new AbortController();
    googlePosts.list(target, pageToken, controller.signal, selectedConnectionId).then((data) => {
      if (!controller.signal.aborted) setPage({ data, pageToken, version });
    }).catch((failure) => {
      if (!controller.signal.aborted) setPage({ error: apiMessage(failure, 'Unable to load Google posts.'), code: failure.response?.data?.code, pageToken, version });
    });
    return () => controller.abort();
  }, [target, pageToken, version, selectedConnectionId]);

  function reload() { setVersion((value) => value + 1); }

  async function linkLocation() {
    setBusy(true);
    setMessage(null);
    try { await googlePosts.link(target); reload(); }
    catch (failure) { setMessage({ tone: 'error', text: apiMessage(failure, 'Unable to link this location.') }); }
    finally { setBusy(false); }
  }

  async function deletePost() {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await googlePosts.remove(target, deleting.id, selectedConnectionId);
      setMessage({ tone: 'success', text: 'Google confirmed the post was deleted.' });
      setPages([undefined]);
    } catch (failure) {
      setMessage({ tone: 'error', text: apiMessage(failure, 'Unable to delete this Google post.') });
    } finally { setDeleting(null); setBusy(false); reload(); }
  }

  return <>
    {message && <div className="directory-state"><Notice tone={message.tone}>{message.text}</Notice></div>}
    {!current && <div className="directory-state route-loading" role="status"><LoaderCircle className="spinner" size={17} /> Loading Google posts…</div>}
    {current?.error && <div className="directory-state"><Notice tone="error">{current.error}</Notice><div className="button-row">
      {current.code === 'location_not_linked' && target.business.isOwner && <button className="button button-primary" onClick={linkLocation} disabled={busy}>{busy ? 'Linking…' : 'Link location to business'}</button>}
      {current.code === 'reauthorization_required' && <Link className="button button-secondary" to="/business-profiles" onClick={retryConnection}>Reconnect Google</Link>}
      <button className="button button-secondary" onClick={() => { setPages([undefined]); reload(); }} disabled={busy}>Try again</button>
    </div></div>}
    {current?.data && <>
      <div className="directory-pagination"><button className="button button-quiet button-small" onClick={reload} disabled={busy}><RefreshCw size={15} /> Refresh posts</button></div>
      {current.data.posts.length > 0 ? <div className="table-scroll"><table aria-label="Google posts"><thead><tr><th scope="col">Post</th><th scope="col">Type</th><th scope="col">Google status</th><th scope="col">Actions</th></tr></thead><tbody>
        {current.data.posts.map((post) => {
          const [status, tone] = postState(post.state);
          const label = post.event?.title || post.summary || 'Google post';
          return <tr key={post.id}><td>{label}</td><td>{postTypes[post.topicType] ?? 'Other'}</td><td><Badge tone={tone}>{status}</Badge></td><td><div className="table-tools">
            {['STANDARD', 'EVENT', 'OFFER'].includes(post.topicType) && <button className="icon-button" aria-label={`Edit ${label}`} onClick={() => onEdit(post)} disabled={busy}><Pencil size={16} /></button>}
            <button className="icon-button" aria-label={`Delete ${label}`} onClick={() => setDeleting(post)} disabled={busy}><Trash2 size={16} /></button>
          </div></td></tr>;
        })}
      </tbody></table></div> : <EmptyState icon={FileText} title="No Google posts found" description="Google returned no posts on this page for the selected location." />}
      {(pages.length > 1 || next) && <nav className="directory-pagination" aria-label="Google posts pagination">
        <button className="button button-secondary button-small" disabled={pages.length === 1 || busy} onClick={() => setPages(pages.slice(0, -1))}>Previous</button>
        <span>Page {pages.length}</span><button className="button button-secondary button-small" disabled={!next || busy} onClick={() => setPages([...pages, nextToken])}>Next</button>
      </nav>}
    </>}
    {deleting && <PostConfirmation title="Delete this Google post?" action="Confirm deletion" pending={busy} onConfirm={deletePost} onCancel={() => setDeleting(null)}>
      <p>Google will remove this post from <strong>{target.location.name || target.location.id}</strong>.</p><p>{deleting.event?.title || deleting.summary}</p>
    </PostConfirmation>}
  </>;
}
