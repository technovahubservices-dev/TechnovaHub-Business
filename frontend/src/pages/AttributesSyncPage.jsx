import { useCallback, useEffect, useState } from 'react';
import { PageHeading, Notice } from '../components/ui';
import { attributesApi } from '../services/api';

const INTERNAL_FIELDS = [
  ['accessibility', 'Accessibility'], ['wheelchairAccess', 'Wheelchair access'], ['parking', 'Parking'],
  ['wifi', 'Wi-Fi'], ['paymentMethods', 'Payment methods'], ['delivery', 'Delivery'],
  ['takeaway', 'Takeaway'], ['dineIn', 'Dine-in'], ['outdoorSeating', 'Outdoor seating'],
];
const nameOf = (item) => item.attributeId || item.name || '';
const labelOf = (item) => item.displayName || item.localizedDisplayName || nameOf(item).replace(/^attributes\//, '').replaceAll('_', ' ');
const optionValue = (item) => item.value || item.valueId || item.name;

export default function AttributesSyncPage() {
  const [locations, setLocations] = useState([]);
  const [locationId, setLocationId] = useState('');
  const [selected, setSelected] = useState(null);
  const [internalValues, setInternalValues] = useState({});
  const [metadata, setMetadata] = useState([]);
  const [googleValues, setGoogleValues] = useState({});
  const [syncResults, setSyncResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  const loadInternal = useCallback(async () => {
    try { const data = await attributesApi.get(locationId); setInternalValues(data.attributes?.values || {}); }
    catch (error) { setMessage(error.response?.data?.error || 'Unable to load internal attributes.'); }
  }, [locationId]);

  const loadGoogle = useCallback(async () => {
    if (!locationId) { setMetadata([]); setGoogleValues({}); return; }
    setLoading(true);
    try {
      const data = await attributesApi.google(locationId);
      setMetadata(data.metadata || []);
      setGoogleValues(Object.fromEntries((data.attributes || []).map((item) => [item.name, item.repeatedEnumValue?.setValues || item.uriValues?.[0]?.uri || (item.values?.length === 1 ? item.values[0] : item.values)])));
    } catch (error) { setMessage(error.response?.data?.error || 'Unable to load Google attribute metadata.'); }
    finally { setLoading(false); }
  }, [locationId]);

  useEffect(() => {
    attributesApi.googleLocations().then((data) => {
      const next = data.locations || []; setLocations(next);
      if (next[0]) { setLocationId(next[0].locationId); setSelected(next[0]); }
    }).catch(() => setLocations([]));
  }, []);
  useEffect(() => { const timer = setTimeout(() => { loadInternal(); loadGoogle(); }, 0); return () => clearTimeout(timer); }, [loadInternal, loadGoogle]);

  async function saveInternal(event) {
    event.preventDefault(); setBusy(true); setMessage('');
    try { const data = await attributesApi.update(locationId, internalValues); setInternalValues(data.attributes.values || {}); setMessage('Saved internally. Google was not changed.'); }
    catch (error) { setMessage(error.response?.data?.error || 'Unable to save internal attributes.'); }
    finally { setBusy(false); }
  }

  async function syncGoogle() {
    if (!selected) { setMessage('Select a connected Google location first.'); return; }
    const values = Object.fromEntries(Object.entries(googleValues).filter(([, value]) => value !== undefined && value !== '' && !(Array.isArray(value) && !value.length)));
    if (!Object.keys(values).length) { setMessage('Select at least one Google-supported attribute value.'); return; }
    if (!window.confirm('Confirm that these attributes should be sent to Google for the selected location?')) return;
    setBusy(true); setMessage('');
    try { const data = await attributesApi.syncGoogle(values, [{ accountId: selected.accountId, locationId: selected.locationId, connectionId: selected.connectionId }]); setSyncResults(data.results || []); const result = data.results?.[0]; setMessage(result?.status === 'SYNCED' ? 'Google confirmed the attribute update.' : result?.error || 'Google did not confirm the attribute update.'); await loadGoogle(); }
    catch (error) { setMessage(error.response?.data?.error || 'Unable to synchronize Google attributes.'); }
    finally { setBusy(false); }
  }

  const setGoogleValue = (key, value) => setGoogleValues((current) => ({ ...current, [key]: value }));
  const renderField = (item) => {
    const key = nameOf(item); const type = String(item.valueType || '').toUpperCase(); const value = googleValues[key]; const options = item.valueMetadata || [];
    if (type === 'BOOL' || type === 'BOOLEAN') return <label className="checkbox-row" key={key}><input type="checkbox" checked={Boolean(value)} onChange={(event) => setGoogleValue(key, event.target.checked)} />{labelOf(item)}</label>;
    if (type === 'REPEATED_ENUM') return <label key={key}>{labelOf(item)}<select multiple value={Array.isArray(value) ? value : []} onChange={(event) => setGoogleValue(key, Array.from(event.target.selectedOptions, (option) => option.value))}>{options.map((option) => <option key={optionValue(option)} value={optionValue(option)}>{labelOf(option)}</option>)}</select></label>;
    if (type === 'ENUM') return <label key={key}>{labelOf(item)}<select value={value || ''} onChange={(event) => setGoogleValue(key, event.target.value)}><option value="">Choose…</option>{options.map((option) => <option key={optionValue(option)} value={optionValue(option)}>{labelOf(option)}</option>)}</select></label>;
    if (type === 'URL' || type === 'URI') return <label key={key}>{labelOf(item)}<input type="url" value={value || ''} onChange={(event) => setGoogleValue(key, event.target.value)} /></label>;
    return <p className="detail-text" key={key}>{labelOf(item)} — unsupported value type ({type || 'unknown'})</p>;
  };

  return <section>
    <PageHeading title="Business attributes" description="Save internal amenities separately, or explicitly synchronize only attributes Google reports as supported." />
    {message && <Notice>{message}</Notice>}
    <section className="card form-card"><label>Connected Google location<select value={locationId} onChange={(event) => { const next = locations.find((item) => item.locationId === event.target.value); setLocationId(event.target.value); setSelected(next || null); setSyncResults([]); }}><option value="">Choose a location</option>{locations.map((location) => <option key={location.locationResource} value={location.locationId}>{location.name}</option>)}</select></label></section>
    <form className="card form-card" onSubmit={saveInternal}><h2>Internal attributes</h2><div className="form-grid">{INTERNAL_FIELDS.map(([key, label]) => <label key={key} className="checkbox-row"><input type="checkbox" checked={Boolean(internalValues[key])} onChange={(event) => setInternalValues((current) => ({ ...current, [key]: event.target.checked }))} />{label}</label>)}</div><button className="button button-secondary" disabled={busy}>Save internally</button></form>
    <section className="card form-card"><h2>Google-supported attributes</h2>{loading ? <p role="status">Loading Google metadata…</p> : metadata.length ? <div className="stack-form">{metadata.map(renderField)}<button className="button button-primary" type="button" onClick={syncGoogle} disabled={busy || !locationId}>Sync to Google</button>{syncResults.map((result) => <p className="detail-text" key={result.locationId}>{result.locationId}: {result.status}{result.error ? ` — ${result.error}` : ''}</p>)}</div> : <p className="detail-text">No Google attribute metadata is available for this location.</p>}</section>
  </section>;
}
