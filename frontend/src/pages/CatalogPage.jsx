import { useCallback, useEffect, useState } from 'react';
import { Pencil, Plus, Trash2, Wrench, X } from 'lucide-react';
import { catalogApi, apiMessage } from '../services/api';
import { EmptyState, Notice, PageHeading } from '../components/ui';

const emptyService = { name: '', category: '', description: '', price: '', currency: 'INR', imageUrl: '', bookingUrl: '' };

function serviceForm(item) {
  return {
    name: item.name ?? '',
    category: item.category ?? '',
    description: item.description ?? '',
    price: item.price === null || item.price === undefined ? '' : String(item.price),
    currency: item.currency ?? 'INR',
    imageUrl: item.imageUrl ?? '',
    bookingUrl: item.bookingUrl ?? '',
  };
}

function locationKey(location) {
  return `${location.connectionId}:${location.accountId}:${location.locationId}`;
}

function syncSummary(service, results) {
  const failures = results.filter((result) => result.status !== 'SYNCED');
  if (!failures.length) return { tone: 'success', text: `${service.name} synchronized to the selected Google locations.` };
  const details = failures.map((result) => `${result.locationId || result.locationResource || 'Selected location'}: ${result.error || String(result.status || 'SYNC_FAILED').replaceAll('_', ' ')}`).join(' ');
  return { tone: 'error', text: `Google synchronization was not complete. ${details}` };
}

export default function CatalogPage() {
  const [services, setServices] = useState([]);
  const [form, setForm] = useState(emptyService);
  const [editingId, setEditingId] = useState(null);
  const [state, setState] = useState({ loading: true, saving: false, message: null });
  const [googleState, setGoogleState] = useState({ loading: true, locations: [], message: null });
  const [selectedLocations, setSelectedLocations] = useState([]);
  const [syncState, setSyncState] = useState({ loading: false, serviceId: null, serviceName: '', results: null, message: null, tone: 'info' });

  const load = useCallback(async () => {
    setState((value) => ({ ...value, loading: true }));
    try {
      const result = await catalogApi.list('SERVICE');
      setServices(result.items ?? []);
      setState({ loading: false, saving: false, message: null });
    } catch (error) {
      setState({ loading: false, saving: false, message: { tone: 'error', text: apiMessage(error, 'Unable to load services.') } });
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    let active = true;
    catalogApi.googleLocations()
      .then((result) => { if (active) setGoogleState({ loading: false, locations: result.locations ?? [], message: null }); })
      .catch((error) => { if (active) setGoogleState({ loading: false, locations: [], message: apiMessage(error, 'Unable to load linked Google locations.') }); });
    return () => { active = false; };
  }, []);

  function updateField(event) { setForm((value) => ({ ...value, [event.target.name]: event.target.value })); }
  function editService(service) { setEditingId(service._id); setForm(serviceForm(service)); setState((value) => ({ ...value, message: null })); }
  function cancelEdit() { setEditingId(null); setForm(emptyService); setState((value) => ({ ...value, message: null })); }

  function toggleLocation(location, checked) {
    const key = locationKey(location);
    setSelectedLocations((current) => checked
      ? [...current.filter((selected) => locationKey(selected) !== key), { accountId: location.accountId, locationId: location.locationId, connectionId: location.connectionId }]
      : current.filter((selected) => locationKey(selected) !== key));
  }

  async function submit(event) {
    event.preventDefault();
    setState((value) => ({ ...value, saving: true, message: null }));
    const input = { ...form, kind: 'SERVICE', price: form.price === '' ? null : Number(form.price) };
    try {
      if (editingId) await catalogApi.update(editingId, input); else await catalogApi.create(input);
      const wasEditing = Boolean(editingId);
      setForm(emptyService);
      setEditingId(null);
      await load();
      setState({ loading: false, saving: false, message: { tone: 'success', text: wasEditing ? 'Service updated.' : 'Service added.' } });
    } catch (error) {
      setState({ loading: false, saving: false, message: { tone: 'error', text: apiMessage(error, editingId ? 'Unable to update service.' : 'Unable to add service.') } });
    }
  }

  async function remove(id) {
    try {
      await catalogApi.remove(id);
      setServices((value) => value.filter((service) => service._id !== id));
      if (editingId === id) cancelEdit();
      setState((value) => ({ ...value, message: { tone: 'success', text: 'Service deleted.' } }));
    } catch (error) {
      setState((value) => ({ ...value, message: { tone: 'error', text: apiMessage(error, 'Unable to delete service.') } }));
    }
  }

  async function syncGoogle(service) {
    if (!selectedLocations.length) {
      setSyncState({ loading: false, serviceId: service._id, serviceName: service.name, results: null, message: 'Select at least one linked Google location before synchronizing.', tone: 'error' });
      return;
    }
    setSyncState({ loading: true, serviceId: service._id, serviceName: service.name, results: null, message: null, tone: 'info' });
    try {
      const result = await catalogApi.syncGoogle(service._id, selectedLocations);
      const results = result.results ?? [];
      const feedback = syncSummary(service, results);
      setSyncState({ loading: false, serviceId: service._id, serviceName: service.name, results, message: feedback.text, tone: feedback.tone });
    } catch (error) {
      setSyncState({ loading: false, serviceId: service._id, serviceName: service.name, results: null, message: apiMessage(error, 'Unable to synchronize this service to Google.'), tone: 'error' });
    }
  }

  return <div className="catalog-page">
    <PageHeading title="Services" description="Manage internal services and synchronize selected services to linked Google Business Profile locations." />
    {state.message && <Notice tone={state.message.tone}>{state.message.text}</Notice>}
    <section className="card google-service-sync" aria-labelledby="google-service-sync-title">
      <div className="section-intro"><h2 id="google-service-sync-title">Sync services to Google</h2><p>Choose linked locations for the service action below. Existing Google services are preserved. The current Google integration sends service names and descriptions; price, image and service URL remain internal catalogue fields.</p></div>
      {googleState.loading ? <p role="status">Loading linked Google locations…</p> : googleState.locations.length ? <>
        <div className="google-location-list">
          {googleState.locations.map((location) => <label className="post-checkbox" key={locationKey(location)}><input type="checkbox" checked={selectedLocations.some((selected) => locationKey(selected) === locationKey(location))} onChange={(event) => toggleLocation(location, event.target.checked)} /> <span>{location.name}{location.address ? ` · ${location.address}` : ''}</span></label>)}
        </div>
        <p className="detail-text">{selectedLocations.length ? `${selectedLocations.length} Google location${selectedLocations.length === 1 ? '' : 's'} selected.` : 'Select one or more locations, then use Sync to Google on a service.'}</p>
      </> : <p className="detail-text">{googleState.message || 'No linked Google locations are available.'}</p>}
      {googleState.message && <Notice tone="error">{googleState.message}</Notice>}
      {syncState.message && <Notice tone={syncState.tone}>{syncState.message}</Notice>}
      {syncState.results && <div className="sync-results" role="status" aria-live="polite"><strong>Latest result for {syncState.serviceName}</strong>{syncState.results.map((result) => <span className={`badge ${result.status === 'SYNCED' ? 'badge-success' : result.status === 'NOT_ELIGIBLE' ? 'badge-warning' : 'badge-danger'}`} key={`${result.locationResource || result.locationId}-${result.status}`}>{String(result.status || 'UNKNOWN').replaceAll('_', ' ')}</span>)}</div>}
    </section>
    <section className="card form-card">
      <div className="section-intro"><h2>{editingId ? 'Edit service' : 'Add service'}</h2><p>Keep service details available to your workspace team.</p></div>
      <form className="stack-form" onSubmit={submit}>
        <label>Service name<input name="name" required maxLength={120} value={form.name} onChange={updateField} /></label>
        <label>Category<input name="category" maxLength={80} value={form.category} onChange={updateField} /></label>
        <label>Description<textarea name="description" maxLength={1000} value={form.description} onChange={updateField} /></label>
        <label>Price<input name="price" type="number" min="0" step="0.01" value={form.price} onChange={updateField} /></label>
        <label>Public HTTPS image URL<input name="imageUrl" type="url" pattern="https://.*" title="Use a public HTTPS URL." value={form.imageUrl} onChange={updateField} /></label>
        <label>Service URL<input name="bookingUrl" type="url" pattern="https://.*" title="Use an HTTPS URL." value={form.bookingUrl} onChange={updateField} /></label>
        <div className="button-row"><button className="button button-primary" disabled={state.saving}><Plus size={16} /> {editingId ? 'Save service changes' : 'Add service'}</button>{editingId && <button className="button button-secondary" type="button" onClick={cancelEdit} disabled={state.saving}><X size={16} /> Cancel</button>}</div>
      </form>
    </section>
    <section className="card table-card">
      <div className="table-top"><div className="section-intro"><h2>Services</h2><p>Internal services available in this workspace.</p></div></div>
      {state.loading ? <p role="status">Loading…</p> : services.length ? <div className="table-scroll"><table><thead><tr><th>Name</th><th>Category</th><th>Description</th><th>Price</th><th aria-label="Actions" /></tr></thead><tbody>{services.map((service) => <tr key={service._id}><td>{service.name}</td><td>{service.category || '—'}</td><td>{service.description || '—'}</td><td>{service.price === null || service.price === undefined ? '—' : `${service.currency} ${service.price}`}</td><td><div className="button-row"><button className="button button-secondary button-small" type="button" onClick={() => syncGoogle(service)} disabled={syncState.loading || !googleState.locations.length} aria-label={`Sync service ${service.name} to Google`}>{syncState.loading && syncState.serviceId === service._id ? 'Syncing…' : 'Sync to Google'}</button><button className="button button-secondary button-small" type="button" onClick={() => editService(service)} aria-label={`Edit service ${service.name}`}><Pencil size={15} /> Edit</button><button className="button button-quiet button-small" type="button" onClick={() => remove(service._id)} aria-label={`Delete service ${service.name}`}><Trash2 size={15} /> Delete</button></div></td></tr>)}</tbody></table></div> : <EmptyState icon={Wrench} title="No services yet" description="Add an internal service above." />}
    </section>
  </div>;
}
