import { useCallback, useEffect, useState } from 'react';
import { Pencil, Plus, Trash2, Wrench, X } from 'lucide-react';
import { catalogApi, apiMessage } from '../services/api';
import { EmptyState, Notice, PageHeading } from '../components/ui';

const emptyService = { name: '', category: '', description: '', price: '', currency: 'INR', imageUrl: '', bookingUrl: '' };

function serviceForm(item) {
  return { name: item.name ?? '', category: item.category ?? '', description: item.description ?? '', price: item.price === null || item.price === undefined ? '' : String(item.price), currency: item.currency ?? 'INR', imageUrl: item.imageUrl ?? '', bookingUrl: item.bookingUrl ?? '' };
}

export default function CatalogPage() {
  const [services, setServices] = useState([]);
  const [form, setForm] = useState(emptyService);
  const [editingId, setEditingId] = useState(null);
  const [state, setState] = useState({ loading: true, saving: false, message: null });
  const load = useCallback(async () => {
    setState((value) => ({ ...value, loading: true }));
    try { const result = await catalogApi.list('SERVICE'); setServices(result.items ?? []); setState({ loading: false, saving: false, message: null }); }
    catch (error) { setState({ loading: false, saving: false, message: { tone: 'error', text: apiMessage(error, 'Unable to load services.') } }); }
  }, []);
  useEffect(() => { load(); }, [load]);
  function updateField(event) { setForm((value) => ({ ...value, [event.target.name]: event.target.value })); }
  function editService(service) { setEditingId(service._id); setForm(serviceForm(service)); setState((value) => ({ ...value, message: null })); }
  function cancelEdit() { setEditingId(null); setForm(emptyService); setState((value) => ({ ...value, message: null })); }
  async function submit(event) {
    event.preventDefault(); setState((value) => ({ ...value, saving: true, message: null }));
    const input = { ...form, kind: 'SERVICE', price: form.price === '' ? null : Number(form.price) };
    try { if (editingId) await catalogApi.update(editingId, input); else await catalogApi.create(input); const wasEditing = Boolean(editingId); setForm(emptyService); setEditingId(null); await load(); setState({ loading: false, saving: false, message: { tone: 'success', text: wasEditing ? 'Service updated.' : 'Service added.' } }); }
    catch (error) { setState({ loading: false, saving: false, message: { tone: 'error', text: apiMessage(error, editingId ? 'Unable to update service.' : 'Unable to add service.') } }); }
  }
  async function remove(id) { try { await catalogApi.remove(id); setServices((value) => value.filter((service) => service._id !== id)); if (editingId === id) cancelEdit(); setState((value) => ({ ...value, message: { tone: 'success', text: 'Service deleted.' } })); } catch (error) { setState((value) => ({ ...value, message: { tone: 'error', text: apiMessage(error, 'Unable to delete service.') } })); } }
  return <div className="catalog-page"><PageHeading title="Services" description="Manage services stored in your internal workspace catalogue. Services are not published to Google." />{state.message && <Notice tone={state.message.tone}>{state.message.text}</Notice>}<section className="card form-card"><div className="section-intro"><h2>{editingId ? 'Edit service' : 'Add service'}</h2><p>Keep service details available to your workspace team.</p></div><form className="stack-form" onSubmit={submit}><label>Service name<input name="name" required maxLength={120} value={form.name} onChange={updateField} /></label><label>Category<input name="category" maxLength={80} value={form.category} onChange={updateField} /></label><label>Description<textarea name="description" maxLength={1000} value={form.description} onChange={updateField} /></label><label>Price<input name="price" type="number" min="0" step="0.01" value={form.price} onChange={updateField} /></label><label>Public HTTPS image URL<input name="imageUrl" type="url" pattern="https://.*" title="Use a public HTTPS URL." value={form.imageUrl} onChange={updateField} /></label><label>Service URL<input name="bookingUrl" type="url" pattern="https://.*" title="Use an HTTPS URL." value={form.bookingUrl} onChange={updateField} /></label><div className="button-row"><button className="button button-primary" disabled={state.saving}><Plus size={16} /> {editingId ? 'Save service changes' : 'Add service'}</button>{editingId && <button className="button button-secondary" type="button" onClick={cancelEdit} disabled={state.saving}><X size={16} /> Cancel</button>}</div></form></section><section className="card table-card"><div className="table-top"><div className="section-intro"><h2>Services</h2><p>Internal services available in this workspace.</p></div></div>{state.loading ? <p role="status">Loading…</p> : services.length ? <div className="table-scroll"><table><thead><tr><th>Name</th><th>Category</th><th>Description</th><th>Price</th><th aria-label="Actions" /></tr></thead><tbody>{services.map((service) => <tr key={service._id}><td>{service.name}</td><td>{service.category || '—'}</td><td>{service.description || '—'}</td><td>{service.price === null || service.price === undefined ? '—' : `${service.currency} ${service.price}`}</td><td><div className="button-row"><button className="button button-secondary button-small" type="button" onClick={() => editService(service)} aria-label={`Edit service ${service.name}`}><Pencil size={15} /> Edit</button><button className="button button-quiet button-small" type="button" onClick={() => remove(service._id)} aria-label={`Delete service ${service.name}`}><Trash2 size={15} /> Delete</button></div></td></tr>)}</tbody></table></div> : <EmptyState icon={Wrench} title="No services yet" description="Add an internal service above." />}</section></div>;
}
