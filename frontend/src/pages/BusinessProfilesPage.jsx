import { Store } from 'lucide-react';
import { Link } from 'react-router-dom';
import GoogleConnection from '../components/GoogleConnection';
import GoogleDirectoryState from '../components/GoogleDirectoryState';
import { PageHeading } from '../components/ui';
import { useGoogleDirectory } from '../hooks/useGoogleDirectory';

export default function BusinessProfilesPage() {
  const directory = useGoogleDirectory('accounts');
  const accounts = directory.data?.accounts ?? [];
  return <>
    <PageHeading title="Business Profiles" description="Connect a Google account and manage access to your Business Profiles." />
    <GoogleConnection />
    <section className="card form-card"><div className="section-intro"><h2>Manage a linked location</h2><p>Choose a linked location to view verified profile details and edit the fields currently supported by Google.</p></div><Link className="button button-secondary" to="/locations">Open location manager</Link></section>
    <section className="card table-card"><div className="table-top"><div className="section-intro"><h2>Account directory</h2><p>Business Profile accounts available to your connected Google account.</p></div></div>
      <GoogleDirectoryState directory={directory} icon={Store} resource="accounts" items={accounts}>
        <div className="table-scroll"><table aria-label="Business Profile accounts"><thead><tr><th scope="col">Account name</th></tr></thead><tbody>
          {accounts.map(({ id, name }) => <tr key={id}><td>{name || 'Account name unavailable'}</td></tr>)}
        </tbody></table></div>
      </GoogleDirectoryState>
    </section>
  </>;
}
