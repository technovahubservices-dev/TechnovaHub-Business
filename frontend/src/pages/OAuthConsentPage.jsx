import { useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { ShieldCheck } from 'lucide-react';
import { Notice } from '../components/ui';
import { useAuth } from '../hooks/contexts';
import { oauthApi } from '../services/api';

export default function OAuthConsentPage() {
  const { user, pending, error, workspaces } = useAuth();
  const location = useLocation();
  const transaction = new URLSearchParams(location.search).get('transaction') || '';
  const [workspaceId, setWorkspaceId] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');

  if (pending) return <main className="session-gate"><p role="status">Loading your account…</p></main>;
  if (!user) return <Navigate to="/login" replace state={{ from: { pathname: '/oauth/consent', search: location.search } }} />;
  if (!transaction) return <main className="session-gate"><Notice tone="error">This authorization request is missing or invalid.</Notice></main>;

  const eligible = (workspaces || []).filter((item) => ['business_owner', 'administrator'].includes(item.role));
  async function approve(event) {
    event.preventDefault();
    setFailure(''); setBusy(true);
    try {
      const result = await oauthApi.approve(transaction, workspaceId);
      window.location.assign(result.redirectUrl);
    } catch (requestError) {
      setFailure(requestError.response?.data?.error || 'The authorization request could not be approved.');
      setBusy(false);
    }
  }

  return <main className="session-gate"><section className="card form-card" style={{ maxWidth: 520 }}>
    <ShieldCheck size={30} />
    <h1>Connect GMBOT Image Transfer</h1>
    <p>Authorize GMBOT to upload generated images to one TechnovaHub workspace for explicit review. It cannot publish images.</p>
    {(error || failure) && <Notice tone="error">{failure || error}</Notice>}
    {!eligible.length ? <Notice tone="error">You need business owner or administrator access to a workspace before connecting GMBOT.</Notice> : <form className="stack-form" onSubmit={approve}>
      <label className="field"><span>Workspace</span><select value={workspaceId} onChange={(event) => setWorkspaceId(event.target.value)} required><option value="">Choose a workspace</option>{eligible.map((item) => <option key={item.id} value={item.id}>{item.businessName || item.name || item.id}</option>)}</select></label>
      <button className="button button-primary" disabled={busy}>{busy ? 'Authorizing…' : 'Authorize upload access'}</button>
    </form>}
  </section></main>;
}
