import { Store } from 'lucide-react';
import { Link } from 'react-router-dom';
import GoogleConnection from '../components/GoogleConnection';
import GoogleDirectoryState from '../components/GoogleDirectoryState';
import { PageHeading } from '../components/ui';
import { BRANDING } from '../config/branding';
import { useGoogleDirectory } from '../hooks/useGoogleDirectory';
import { useGoogle } from '../hooks/contexts';
import { apiMessage } from '../services/api';
import { googleId, googlePosts } from '../services/googlePosts';
import { useEffect, useMemo, useState } from 'react';

function ConnectExistingProfile() {
  const { connection, selectedConnectionId } = useGoogle();
  const accountsDirectory = useGoogleDirectory('accounts');
  const [businesses, setBusinesses] = useState([]);
  const [businessId, setBusinessId] = useState('');
  const [accountId, setAccountId] = useState('');
  const [locationId, setLocationId] = useState('');
  const [status, setStatus] = useState(null);
  const business = useMemo(() => businesses.find((item) => String(item.id) === String(businessId)), [businessId, businesses]);
  const accounts = accountsDirectory.data?.accounts ?? [];
  const selectedAccountId = accounts.some((item) => item.id === accountId) ? accountId : accounts[0]?.id || '';
  const account = accounts.find((item) => item.id === selectedAccountId);
  const locationsDirectory = useGoogleDirectory('locations', { accountId: googleId(account), active: Boolean(account) });
  const locations = locationsDirectory.data?.locations ?? [];
  const location = locations.find((item) => item.id === locationId);

  useEffect(() => {
    let active = true;
    googlePosts.businesses().then((items) => { if (active) { setBusinesses(items); setBusinessId((current) => current || items[0]?.id || ''); } }).catch((error) => { if (active) setStatus({ tone: 'error', text: apiMessage(error, 'Unable to load workspaces.') }); });
    return () => { active = false; };
  }, []);

  async function connect() {
    if (!business || !account || !location || !selectedConnectionId) return;
    setStatus({ tone: 'info', text: 'Verifying access and connecting the selected location…' });
    try {
      await googlePosts.link({ business, account, location }, selectedConnectionId);
      setStatus({ tone: 'success', text: `${location.name || location.id} is now linked to this workspace.` });
    } catch (error) {
      setStatus({ tone: 'error', text: apiMessage(error, 'Unable to connect this Google location.') });
    }
  }

  if (!connection?.connected) return null;
  return <section className="card form-card" aria-label="Connect an existing Google Business Profile">
    <div className="section-intro"><h2>Connect an existing profile</h2><p>Select a Google account and an accessible location. {BRANDING.displayName} verifies access with Google before saving the workspace link.</p></div>
    {status && <p className={`detail-text ${status.tone === 'error' ? 'text-error' : status.tone === 'success' ? 'text-success' : ''}`} role="status">{status.text}</p>}
    <div className="form-grid">
      {businesses.length > 1 && <label className="field"><span>Workspace</span><select value={businessId} onChange={(event) => setBusinessId(event.target.value)}><option value="">Choose workspace</option>{businesses.map((item) => <option key={item.id} value={item.id}>{item.name || item.id}</option>)}</select></label>}
      <label className="field"><span>Google account</span><select value={selectedAccountId} onChange={(event) => { setAccountId(event.target.value); setLocationId(''); }} disabled={accountsDirectory.loading || !accounts.length}><option value="">{accountsDirectory.loading ? 'Loading accounts…' : accounts.length ? 'Choose account' : 'No accessible accounts'}</option>{accounts.map((item) => <option key={item.id} value={item.id}>{item.name || item.id}</option>)}</select></label>
      <label className="field"><span>Google location</span><select value={locationId} onChange={(event) => setLocationId(event.target.value)} disabled={locationsDirectory.loading || !account || !locations.length}><option value="">{locationsDirectory.loading ? 'Loading locations…' : locations.length ? 'Choose location' : 'No accessible locations'}</option>{locations.map((item) => <option key={item.id} value={item.id}>{item.name || item.id}{item.address ? ` · ${item.address}` : ''}</option>)}</select></label>
    </div>
    {locationsDirectory.error && <p className="detail-text text-error">{locationsDirectory.error}</p>}
    {(locationsDirectory.next || locationsDirectory.previous) && <div className="button-row"><button type="button" className="button button-quiet button-small" onClick={locationsDirectory.previous} disabled={!locationsDirectory.previous}>Previous</button><button type="button" className="button button-quiet button-small" onClick={locationsDirectory.next} disabled={!locationsDirectory.next}>More locations</button></div>}
    <button type="button" className="button button-primary" onClick={connect} disabled={!business || !account || !location || !selectedConnectionId || status?.tone === 'info'}>Connect selected location</button>
  </section>;
}

export default function BusinessProfilesPage() {
  const directory = useGoogleDirectory('accounts');
  const accounts = directory.data?.accounts ?? [];
  return <>
    <PageHeading title="Business Profiles" description="Connect a Google account and manage access to your Business Profiles." />
    <GoogleConnection />
    <ConnectExistingProfile />
    <section className="card form-card"><div className="section-intro"><h2>Manage or create a profile</h2><p>Choose a linked location to manage an existing profile, or start a new Google Business Profile onboarding request.</p></div><div className="button-row"><Link className="button button-secondary" to="/locations">Open location manager</Link><Link className="button button-primary" to="/business-profiles/create">Create new profile</Link></div></section>
    <section className="card table-card"><div className="table-top"><div className="section-intro"><h2>Account directory</h2><p>Business Profile accounts available to your connected Google account.</p></div></div>
      <GoogleDirectoryState directory={directory} icon={Store} resource="accounts" items={accounts}>
        <div className="table-scroll"><table aria-label="Business Profile accounts"><thead><tr><th scope="col">Account name</th></tr></thead><tbody>
          {accounts.map(({ id, name }) => <tr key={id}><td>{name || 'Account name unavailable'}</td></tr>)}
        </tbody></table></div>
      </GoogleDirectoryState>
    </section>
  </>;
}
