import { useCallback, useEffect, useState } from 'react';
import { PageHeading, Notice } from '../components/ui';
import { attributesApi } from '../services/api';
import { attributeKey, changedGoogleValues, isGoogleBooleanChecked, normalizeGoogleAttributes, uniqueGoogleMetadata, updateAttributeValue } from '../utils/attributeValues';

const INTERNAL_FIELDS = [
  ['accessibility', 'Accessibility'], ['wheelchairAccess', 'Wheelchair access'], ['parking', 'Parking'],
  ['wifi', 'Wi-Fi'], ['paymentMethods', 'Payment methods'], ['delivery', 'Delivery'],
  ['takeaway', 'Takeaway'], ['dineIn', 'Dine-in'], ['outdoorSeating', 'Outdoor seating'],
];
const nameOf = (item) => attributeKey(item);
const labelOf = (item) => item.displayName || item.localizedDisplayName || nameOf(item).replace(/^attributes\//, '').replaceAll('_', ' ');
const optionValue = (item) => item.value || item.valueId || item.name;

export default function AttributesSyncPage() {
  const [locations, setLocations] = useState([]);
  const [locationId, setLocationId] = useState('');
  const [selected, setSelected] = useState(null);
  const [internalValues, setInternalValues] = useState({});
  const [metadata, setMetadata] = useState([]);
  const [googleValues, setGoogleValues] = useState({});
  const [savedGoogleValues, setSavedGoogleValues] = useState({});
  const [syncResults, setSyncResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [metadataError, setMetadataError] = useState('');
  const [metadataDiagnostics, setMetadataDiagnostics] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [locationsLoading, setLocationsLoading] = useState(true);
  const [locationsError, setLocationsError] = useState('');

  const loadInternal = useCallback(async () => {
    try { const data = await attributesApi.get(locationId); setInternalValues(data.attributes?.values || {}); }
    catch (error) { setMessage(error.response?.data?.error || 'Unable to load internal attributes.'); }
  }, [locationId]);

  const loadGoogle = useCallback(async () => {
    if (!locationId) { setMetadata([]); setGoogleValues({}); setSavedGoogleValues({}); setMetadataError(''); setMetadataDiagnostics(null); return; }
    setLoading(true);
    setMetadataError('');
    setMetadataDiagnostics(null);
    try {
      const data = await attributesApi.google(locationId);
      const nextMetadata = data.metadata || [];
      setMetadataDiagnostics(data.diagnostics || null);
      setMetadata(nextMetadata);
      const nextValues = normalizeGoogleAttributes(data.attributes || [], nextMetadata);
      setGoogleValues(nextValues); setSavedGoogleValues(nextValues);
      if (data.status === 'EMPTY') setMessage('Google returned no supported attribute metadata for this location.');
      else if (data.status === 'NOT_CONNECTED') setMessage('This location is not connected to Google.');
    } catch (error) { const text = error.response?.data?.error || 'Unable to load Google attribute metadata.'; setMetadataDiagnostics(error.response?.data?.diagnostics || null); setMetadataError(text); setMessage(text); }
    finally { setLoading(false); }
  }, [locationId]);

  useEffect(() => {
    attributesApi.googleLocations().then((data) => {
      const next = data.locations || []; setLocations(next); setLocationsError('');
      if (next[0]) { setLocationId(next[0].locationId); setSelected(next[0]); }
    }).catch((error) => { setLocations([]); setLocationsError(error.response?.data?.error || 'Unable to load connected Google locations.'); })
      .finally(() => setLocationsLoading(false));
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
    if (!hasGoogleChanges) { setMessage('There are no changed Google-supported attributes to synchronize.'); return; }
    const values = changedGoogleValues(googleValues, savedGoogleValues);
    if (!Object.keys(values).length) { setMessage('There are no changed Google-supported attributes to synchronize.'); return; }
    if (!window.confirm('Confirm that these attributes should be sent to Google for the selected location?')) return;
    setBusy(true); setMessage('');
    try { const data = await attributesApi.syncGoogle(values, [{ accountId: selected.accountId, locationId: selected.locationId, connectionId: selected.connectionId }]); setSyncResults(data.results || []); const result = data.results?.[0]; setMessage(result?.status === 'SYNCED' ? 'Google confirmed the attribute update.' : result?.error || 'Google did not confirm the attribute update.'); await loadGoogle(); }
    catch (error) { setMessage(error.response?.data?.error || 'Unable to synchronize Google attributes.'); }
    finally { setBusy(false); }
  }

  const setGoogleValue = (key, value) => setGoogleValues((current) => updateAttributeValue(current, key, value));
  const hasGoogleChanges = Object.keys(changedGoogleValues(googleValues, savedGoogleValues)).length > 0;
  const changeLocation = (event) => {
    const next = locations.find((item) => item.locationId === event.target.value);
    setLocationId(event.target.value);
    setSelected(next || null);
    setMetadata([]);
    setMetadataDiagnostics(null);
    setGoogleValues({});
    setSavedGoogleValues({});
    setSyncResults([]);
  };
  const visibleMetadata = uniqueGoogleMetadata(metadata).filter((item) => !item.deprecated);
  const renderField = (item) => {
    const key = nameOf(item); const type = String(item.valueType || '').toUpperCase(); const value = googleValues[key]; const options = item.valueMetadata || [];
    const textValue = typeof value === 'string' ? value : '';
    if (type === 'BOOL' || type === 'BOOLEAN') return <label className="checkbox-row" key={key}><input id={`google-attribute-${key}`} name={key} data-attribute-name={key} type="checkbox" checked={isGoogleBooleanChecked(value)} onChange={(event) => setGoogleValue(key, event.target.checked)} />{labelOf(item)}</label>;
    if (type === 'REPEATED_ENUM') return <label key={key}>{labelOf(item)}<select multiple value={Array.isArray(value) ? value : []} onChange={(event) => setGoogleValue(key, Array.from(event.target.selectedOptions, (option) => option.value))}>{options.map((option, index) => <option key={`${key}-${optionValue(option)}-${index}`} value={optionValue(option)}>{labelOf(option)}</option>)}</select></label>;
    if (type === 'ENUM') return <label key={key}>{labelOf(item)}<select value={textValue} onChange={(event) => setGoogleValue(key, event.target.value)}><option value="">Choose…</option>{options.map((option) => <option key={optionValue(option)} value={optionValue(option)}>{labelOf(option)}</option>)}</select></label>;
    if (type === 'URL' || type === 'URI') return <label key={key}>{labelOf(item)}<input type="url" value={textValue} onChange={(event) => setGoogleValue(key, event.target.value)} /></label>;
    return <p className="detail-text" key={key}>{labelOf(item)} — unsupported value type ({type || 'unknown'})</p>;
  };

  return <section className="attributes-page">
    <PageHeading title="Business attributes" description="Save internal amenities separately, or explicitly synchronize only attributes Google reports as supported." />
    {message && <Notice>{message}</Notice>}
    <section className="card form-card attributes-location-card"><div><h2>Connected Google location</h2><p className="detail-text">Choose the location whose supported Google attributes you want to review.</p></div>{locationsLoading ? <p role="status">Loading connected locations...</p> : locationsError ? <p className="detail-text">{locationsError}</p> : <select aria-label="Connected Google location" value={locationId} onChange={changeLocation}><option value="">Choose a location</option>{locations.map((location) => <option key={location.locationResource} value={location.locationId}>{location.name}</option>)}</select>}</section>
    <form className="card form-card attributes-card" onSubmit={saveInternal}><div className="attributes-card-heading"><div><h2>Internal attributes</h2><p className="detail-text">Workspace values saved here remain internal and never trigger a Google update.</p></div><span className="badge badge-neutral">Internal only</span></div><div className="attributes-grid">{INTERNAL_FIELDS.map(([key, label]) => <label key={key} className="attribute-checkbox"><input type="checkbox" checked={Boolean(internalValues[key])} onChange={(event) => setInternalValues((current) => ({ ...current, [key]: event.target.checked }))} />{label}</label>)}</div><button className="button button-secondary" disabled={busy}>{busy ? 'Saving...' : 'Save internally'}</button></form>
    <section className="card form-card attributes-card"><div className="attributes-card-heading"><div><h2>Google-supported attributes</h2><p className="detail-text">These fields come from Google metadata for the selected location. Only changed supported values can be synchronized.</p></div><span className="badge badge-info">Google metadata</span></div>{loading ? <p role="status">Loading Google metadata...</p> : metadataError ? <p className="detail-text">{metadataError}</p> : visibleMetadata.length ? <div className="google-attributes-grid">{visibleMetadata.map(renderField)}</div> : <p className="detail-text">Google returned no supported attribute metadata for this location.</p>}{metadataDiagnostics && <details className="detail-text"><summary>Metadata diagnostics</summary><div>Location: {metadataDiagnostics.locationResource || 'Unavailable'}</div><div>HTTP status: {metadataDiagnostics.httpStatus ?? 'Unavailable'}</div><div>Response keys: {(metadataDiagnostics.topLevelKeys || []).join(', ') || 'None'}</div><div>Detected path: {metadataDiagnostics.metadataPath || 'None'}</div><div>Raw items: {metadataDiagnostics.rawMetadataCount ?? 0}</div><div>Normalized items: {metadataDiagnostics.normalizedMetadataCount ?? 0}</div><div>Supported items: {metadataDiagnostics.retainedSupportedAttributeCount ?? 0}</div>{metadataDiagnostics.googleCode && <div>Google code: {metadataDiagnostics.googleCode}</div>}</details>}<div className="attributes-actions"><button className="button button-primary" type="button" onClick={syncGoogle} disabled={busy || !locationId || !hasGoogleChanges}>{busy ? 'Synchronizing...' : 'Sync to Google'}</button>{syncResults.map((result) => <span className={`badge ${result.status === 'SYNCED' ? 'badge-success' : result.status === 'FAILED' ? 'badge-danger' : 'badge-warning'}`} key={`${result.locationId}-${result.status}`}>{result.locationId}: {result.status}{result.error ? ` — ${result.error}` : ''}</span>)}</div></section>
  </section>;
}
