import { useState } from 'react';
import { CalendarClock, FileText, Pencil, Plus, Trash2 } from 'lucide-react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import GooglePostComposer from '../components/GooglePostComposer';
import PostTargetFields from '../components/PostTargetFields';
import PublishedGooglePosts from '../components/PublishedGooglePosts';
import { Badge, EmptyState, Notice, PageHeading } from '../components/ui';
import { useDrafts, useGoogle } from '../hooks/contexts';
import { postState, targetComplete } from '../services/googlePosts';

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
      {drafts.map((post) => <tr key={post.id}><td><Link to={'/posts?post=' + post.id}>{post.title}</Link></td><td>{new Date(post.scheduledAt || post.updatedAt).toLocaleString(undefined, { dateStyle: 'medium', ...(planned && { timeStyle: 'short' }) })}</td><td><Badge tone={planned ? 'purple' : 'neutral'}>{planned ? 'Local plan' : 'Draft'}</Badge></td><td><div className="table-tools">
        {deleteId === post.id ? <><button className="button button-secondary button-small" onClick={() => deleteDraft(post.id)}>Delete</button><button className="button button-quiet button-small" onClick={() => setDeleteId(null)}>Cancel</button></>
          : <><Link className="icon-button" to={'/posts?post=' + post.id} aria-label={'Edit ' + post.title}><Pencil size={16} /></Link><button className="icon-button" onClick={() => setDeleteId(post.id)} aria-label={'Delete ' + post.title}><Trash2 size={16} /></button></>}
      </div></td></tr>)}
    </tbody></table></div>
  </>;
}

export default function PostsPage() {
  const { drafts } = useDrafts();
  const { connection } = useGoogle();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [target, setTarget] = useState({ business: null, account: null, location: null });
  const [editing, setEditing] = useState(null);
  const [feedback, setFeedback] = useState('');
  const postId = params.get('post');
  const draft = postId && drafts.find(({ id }) => id === postId);
  const day = params.get('day');
  const view = params.get('view');
  const planned = view === 'planned';
  const published = view === 'google';
  const googleEdit = params.get('edit') === 'google' && editing;
  const visible = drafts.filter((post) => Boolean(post.scheduledAt) === planned);

  function showGooglePosts() {
    setEditing(null);
    navigate('/posts?view=google');
  }

  function saved(post, draftKept) {
    const [status] = postState(post.state);
    const message = post.state === 'REJECTED' ? 'Google rejected the post. Review its content before submitting changes.' : 'Google accepted the request. Current status: ' + status + '.';
    setFeedback(message + (draftKept ? ' The draft is still saved in this browser.' : ''));
    showGooglePosts();
  }

  if (params.get('compose') === '1' || draft || googleEdit) return <GooglePostComposer key={googleEdit?.id ?? draft?.id ?? day ?? 'new'}
    draft={draft} post={googleEdit || null} day={/^\d{4}-\d{2}-\d{2}$/.test(day ?? '') ? day : null} target={target} setTarget={setTarget} onSaved={saved} onClose={showGooglePosts} />;

  return <>
    <PageHeading title="Posts" description="Draft updates and manage Google Business Profile posts by location."><Link className="button button-primary" to="/posts?compose=1"><Plus size={18} /> Create post</Link></PageHeading>
    {postId && !draft && <Notice tone="warning">This draft is unavailable in this browser.</Notice>}
    {published && feedback && <Notice tone={feedback.startsWith('Google rejected') ? 'warning' : 'success'} action={<button className="button button-quiet button-small" onClick={() => setFeedback('')}>Dismiss</button>}>{feedback}</Notice>}
    <section className="card table-card">
      <div className="table-top"><div className="section-intro"><h2>Post workspace</h2><p>{published ? 'View the status returned by Google for each post.' : 'Drafts and planned dates stay in this browser.'}</p></div><Badge tone="purple">{published ? 'Live Google data' : 'Browser storage'}</Badge></div>
      <nav className="view-tabs post-tabs" aria-label="Post views">
        <Link aria-current={!planned && !published ? 'page' : undefined} to="/posts">Drafts</Link>
        <Link aria-current={published ? 'page' : undefined} to="/posts?view=google">Google posts</Link>
        <Link aria-current={planned ? 'page' : undefined} to="/posts?view=planned">Local plans</Link>
      </nav>
      {published ? <>
        <div className="directory-state"><PostTargetFields target={target} onChange={(selected) => { setTarget(selected); setFeedback(''); }} /></div>
        {targetComplete(target) && connection?.connected && <PublishedGooglePosts key={[target.business.id, target.account.id, target.location.id].join('/')} target={target}
          onEdit={(post) => { setEditing(post); setFeedback(''); navigate('/posts?view=google&edit=google'); }} />}
      </> : <DraftList key={String(planned)} drafts={visible} planned={planned} />}
    </section>
  </>;
}
