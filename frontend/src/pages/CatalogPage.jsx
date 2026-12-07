import { useCallback, useEffect, useState } from 'react';
import { Package, Plus, Trash2 } from 'lucide-react';
import { catalogApi, apiMessage } from '../services/api';
import { EmptyState, Notice, PageHeading } from '../components/ui';

const empty = { kind: 'PRODUCT', name: '', category: '', description: '', price: '', currency: 'INR', imageUrl: '', bookingUrl: '' };

export default function CatalogPage() {
  const [kind, setKind] = useState('PRODUCT');
  const [items, setItems] = useState([]);
  const [form, setForm] = useState(empty);
  const [state, setState] = useState({ loading: true, saving: false, message: null });
  const load = useCallback(async () => {
    setState((value) => ({ ...value, loading: true }));
    try { const result = await catalogApi.list(kind); setItems(result.items ?? []); setState({ loading: false, saving: false, message: null }); }
    catch (error) { setState({ loading: false, saving: false, message: { tone: 'error', text: apiMessage(error, 'Unable to load the internal catalogue.') } }); }
  }, [kind]);
  useEffect(() => { setForm({ ...empty, kind }); load(); }, [kind, load]);
  async function submit(event) {
    event.preventDefault(); setState((value) => ({ ...value, saving: true, message: null }));
    try { await catalogApi.create({ ...form, kind, price: form.price === '' ? null : Number(form.price) }); setForm({ ...empty, kind }); await load(); setState({ loading: false, saving: false, message: { tone: 'success', text: 'Saved to the internal catalogue.' } }); }
    catch (error) { setState({ loading: false, saving: false, message: { tone: 'error', text: apiMessage(error, 'Unable to save catalogue item.') } }); }
  }
  async function remove(id) { try { await catalogApi.remove(id); setItems((value) => value.filter((item) => item._id !== id)); } catch (error) { setState((value) => ({ ...value, message: { tone: 'error', text: apiMessage(error, 'Unable to remove catalogue item.') } })); } }
  return <><PageHeading title="Products & services" description="Maintain an internal catalogue for your workspace. Items are not automatically published to Google." /><div className="button-row"><button className="button button-secondary" onClick={() => setKind('PRODUCT')} aria-pressed={kind === 'PRODUCT'}><Package size={16} /> Products</button><button className="button button-secondary" onClick={() => setKind('SERVICE')} aria-pressed={kind === 'SERVICE'}><Package size={16} /> Services</button></div>{state.message && <Notice tone={state.message.tone}>{state.message.text}</Notice>}<section className="card form-card"><h2>Add {kind === 'PRODUCT' ? 'product' : 'service'}</h2><form className="stack-form" onSubmit={submit}><label>Name<input required maxLength={120} value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} /></label><label>Category<input maxLength={80} value={form.category} onChange={(event) => setForm({ ...form, category: event.target.value })} /></label><label>Description<textarea maxLength={1000} value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} /></label><label>Price<input type="number" min="0" step="0.01" value={form.price} onChange={(event) => setForm({ ...form, price: event.target.value })} /></label><label>Public HTTPS image URL<input type="url" value={form.imageUrl} onChange={(event) => setForm({ ...form, imageUrl: event.target.value })} /></label><label>{kind === 'SERVICE' ? 'Booking URL' : 'Product URL'}<input type="url" value={form.bookingUrl} onChange={(event) => setForm({ ...form, bookingUrl: event.target.value })} /></label><button className="button button-primary" disabled={state.saving}><Plus size={16} /> Save internal {kind.toLowerCase()}</button></form></section><section className="card table-card"><h2>Internal {kind.toLowerCase()} catalogue</h2>{state.loading ? <p role="status">Loading…</p> : items.length ? <div className="table-scroll"><table><thead><tr><th>Name</th><th>Category</th><th>Description</th><th>Price</th><th /></tr></thead><tbody>{items.map((item) => <tr key={item._id}><td>{item.name}</td><td>{item.category || '—'}</td><td>{item.description || '—'}</td><td>{item.price === null || item.price === undefined ? '—' : `${item.currency} ${item.price}`}</td><td><button className="button button-quiet button-small" onClick={() => remove(item._id)} aria-label={`Remove ${item.name}`}><Trash2 size={15} /></button></td></tr>)}</tbody></table></div> : <EmptyState icon={Package} title={`No ${kind.toLowerCase()}s yet`} description="Add an internal catalogue item above." />}</section></>;
}
