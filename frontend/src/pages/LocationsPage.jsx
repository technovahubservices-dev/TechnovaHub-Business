import { MapPin } from 'lucide-react';
import GoogleDirectoryState from '../components/GoogleDirectoryState';
import { PageHeading } from '../components/ui';
import { useGoogleDirectory } from '../hooks/useGoogleDirectory';

export default function LocationsPage() {
  const directory = useGoogleDirectory('locations');
  const locations = directory.data?.locations ?? [];
  return <>
    <PageHeading title="Locations" description="View the Google Business Profile locations you can manage." />
    <section className="card table-card"><div className="table-top"><div className="section-intro"><h2>Location directory</h2><p>Locations available to your connected Google account.</p></div></div>
      <GoogleDirectoryState directory={directory} icon={MapPin} resource="locations" items={locations}>
        <div className="table-scroll"><table aria-label="Location directory"><thead><tr><th scope="col">Location</th><th scope="col">Address</th></tr></thead><tbody>
          {locations.map(({ id, name, address }) => <tr key={id}><td>{name || 'Location name unavailable'}</td><td>{address || 'No storefront address provided'}</td></tr>)}
        </tbody></table></div>
      </GoogleDirectoryState>
    </section>
  </>;
}
