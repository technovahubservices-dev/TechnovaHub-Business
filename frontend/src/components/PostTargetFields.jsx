import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useGoogle } from '../hooks/contexts';
import { useGoogleDirectory } from '../hooks/useGoogleDirectory';
import { BRANDING } from '../config/branding';
import { apiMessage } from '../services/api';
import { googleId, googlePosts } from '../services/googlePosts';
import { Field, Notice } from './ui';

function Picker({ id, label, items, selected, choose, directory }) {
  const options = selected && !items.some(({ id }) => id === selected.id) ? [selected, ...items] : items;
  return <div className="post-picker"><Field id={id} label={label}>
    <select id={id} value={selected?.id ?? ''} onChange={(event) => choose(options.find(({ id }) => id === event.target.value) ?? null)} disabled={directory.loading}>
      <option value="">{directory.loading ? 'Loading…' : `Choose ${label.toLowerCase()}`}</option>
      {options.map(({ id, name }) => <option key={id} value={id}>{name || id}</option>)}
    </select>
  </Field>
    {directory.error && <Notice tone="error" action={<button type="button" className="button button-secondary button-small" onClick={directory.retry}>Retry</button>}>{directory.error}</Notice>}
    {directory.previous || directory.next ? <div className="button-row picker-pagination" aria-label={`${label} pages`}>
      <button className="button button-quiet button-small" type="button" onClick={directory.previous} disabled={!directory.previous}>Previous</button>
      <button className="button button-quiet button-small" type="button" onClick={directory.next} disabled={!directory.next}>More</button>
    </div> : null}
  </div>;
}

export default function PostTargetFields({ target, onChange }) {
  const google = useGoogle();
  const [version, setVersion] = useState(0);
  const [businesses, setBusinesses] = useState(null);
  const hasSelectedConnection = Boolean(google.selectedConnectionId);
  const accounts = useGoogleDirectory('accounts', { active: Boolean(target.business) && hasSelectedConnection });
  const locations = useGoogleDirectory('locations', { accountId: googleId(target.account), active: Boolean(target.account) && hasSelectedConnection });

  useEffect(() => {
    const controller = new AbortController();
    googlePosts.businesses(controller.signal).then((items) => {
      if (!controller.signal.aborted) setBusinesses({ version, items });
    }).catch((error) => {
      if (!controller.signal.aborted) setBusinesses({ version, error: apiMessage(error, 'Unable to load your businesses.') });
    });
    return () => controller.abort();
  }, [version]);

  return <div className="stack-form post-target-fields">
    <Picker id="post-business" label="Business" items={businesses?.items ?? []} selected={target.business} choose={(business) => onChange({ business, account: null, location: null })}
      directory={{ loading: businesses?.version !== version, error: businesses?.error, retry: () => setVersion((value) => value + 1) }} />
    {businesses?.items?.length === 0 && <p className="detail-text">Your account has no {BRANDING.displayName} business memberships.</p>}
    {google.loading && <p className="detail-text">Checking your Google connection…</p>}
    {!google.loading && !hasSelectedConnection && (google.connections?.length ?? 0) > 1 && <p className="detail-text">Select a Google connection above to choose a Google account.</p>}
    {!google.loading && !hasSelectedConnection && (google.connections?.length ?? 0) <= 1 && !google.connection?.connected && <p className="detail-text">{google.error || 'Connect Google to select a location.'} <Link className="text-link" to="/business-profiles">Manage Google connection</Link></p>}
    {target.business && hasSelectedConnection && google.connection?.connected && <Picker id="post-account" label="Google account" items={accounts.data?.accounts ?? []} selected={target.account} choose={(account) => onChange({ ...target, account, location: null })} directory={accounts} />}
    {target.business && hasSelectedConnection && accounts.data?.accounts.length === 0 && <p className="detail-text">Google returned no accounts on this page.</p>}
    {target.account && hasSelectedConnection && google.connection?.connected && <Picker id="post-location" label="Google location" items={locations.data?.locations ?? []} selected={target.location} choose={(location) => onChange({ ...target, location })} directory={locations} />}
    {target.account && hasSelectedConnection && locations.data?.locations.length === 0 && <p className="detail-text">Google returned no locations on this page.</p>}
  </div>;
}
