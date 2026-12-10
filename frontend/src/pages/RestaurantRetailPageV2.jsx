import { useCallback, useEffect, useState } from 'react';
import { PageHeading, Notice } from '../components/ui';
import { restaurantRetailApi } from '../services/api';

export default function RestaurantRetailPageV2() {
  const [locationId, setLocationId] = useState('');
  const [name, setName] = useState('');
  const [menus, setMenus] = useState([]);
  const [retail, setRetail] = useState({ pickup: false, delivery: false, shoppingUrl: '', storeNotes: '' });
  const [retailLoading, setRetailLoading] = useState(false);
  const [retailBusy, setRetailBusy] = useState(false);
  const [retailError, setRetailError] = useState('');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);

  const loadMenus = useCallback(async (signal) => {
    const target = locationId.trim();
    if (!target) { setMenus([]); return; }
    setLoading(true); setMessage(null);
    try {
      const result = await restaurantRetailApi.menus(target, signal);
      setMenus(Array.isArray(result.menus) ? result.menus : []);
    } catch (error) {
      if (error.name !== 'CanceledError' && error.code !== 'ERR_CANCELED') setMessage({ tone: 'error', text: error.response?.data?.error || 'Unable to load saved menus.' });
    } finally { if (!signal?.aborted) setLoading(false); }
  }, [locationId]);

  useEffect(() => { const controller = new AbortController(); const timer = setTimeout(() => { void loadMenus(controller.signal); }, 0); return () => { clearTimeout(timer); controller.abort(); }; }, [loadMenus]);

  const loadRetail = useCallback(async (signal) => {
    const target = locationId.trim();
    if (!target) { setRetail({ pickup: false, delivery: false, shoppingUrl: '', storeNotes: '' }); return; }
    setRetailLoading(true); setRetailError('');
    try { const result = await restaurantRetailApi.retail(target, signal); setRetail({ pickup: Boolean(result.profile?.pickup), delivery: Boolean(result.profile?.delivery), shoppingUrl: result.profile?.shoppingUrl || '', storeNotes: result.profile?.storeNotes || '' }); }
    catch (error) { if (error.name !== 'CanceledError' && error.code !== 'ERR_CANCELED') setRetailError(error.response?.data?.error || 'Unable to load retail settings.'); }
    finally { if (!signal?.aborted) setRetailLoading(false); }
  }, [locationId]);

  useEffect(() => { const controller = new AbortController(); const timer = setTimeout(() => { void loadRetail(controller.signal); }, 0); return () => { clearTimeout(timer); controller.abort(); }; }, [loadRetail]);

  async function saveRetail(event) {
    event.preventDefault(); const target = locationId.trim(); const shoppingUrl = retail.shoppingUrl.trim();
    if (shoppingUrl && !/^https:\/\//i.test(shoppingUrl)) { setRetailError('Shopping website URL must use HTTPS.'); return; }
    setRetailBusy(true); setRetailError('');
    try { const result = await restaurantRetailApi.updateRetail({ locationId: target, pickup: retail.pickup, delivery: retail.delivery, shoppingUrl, storeNotes: retail.storeNotes }); if (result.profile) setRetail({ pickup: Boolean(result.profile.pickup), delivery: Boolean(result.profile.delivery), shoppingUrl: result.profile.shoppingUrl || '', storeNotes: result.profile.storeNotes || '' }); setMessage({ tone: 'success', text: 'Retail fulfilment settings saved internally. Google synchronization is not assumed.' }); }
    catch (error) { setRetailError(error.response?.data?.error || 'Unable to save retail settings.'); }
    finally { setRetailBusy(false); }
  }

  async function create(event) {
    event.preventDefault();
    const target = locationId.trim(); const trimmedName = name.trim();
    if (!target || !trimmedName) return;
    if (menus.some((menu) => String(menu.name || '').trim().toLowerCase() === trimmedName.toLowerCase())) {
      setMessage({ tone: 'error', text: 'A menu with this name already exists for this location.' }); return;
    }
    setBusy(true); setMessage(null);
    try {
      const result = await restaurantRetailApi.createMenu({ locationId: target, name: trimmedName, categories: [] });
      const saved = result.menu;
      if (saved) setMenus((current) => current.some((menu) => String(menu._id) === String(saved._id)) ? current.map((menu) => String(menu._id) === String(saved._id) ? saved : menu) : [saved, ...current]);
      else await loadMenus();
      setMessage({ tone: 'success', text: 'Internal menu saved. Google synchronization is not assumed.' });
    } catch (error) { setMessage({ tone: 'error', text: error.response?.data?.error || 'Unable to save menu.' }); }
    finally { setBusy(false); }
  }

  return <section><PageHeading title="Restaurant & retail" description="Manage internal menus and store fulfilment details for a selected location." />
    {message && <Notice tone={message.tone}>{message.text}</Notice>}
    <form className="card form-card" onSubmit={create}><div className="form-grid"><label className="field"><span>Location ID</span><input value={locationId} onChange={(event) => setLocationId(event.target.value)} required /></label><label className="field"><span>Menu name</span><input value={name} onChange={(event) => setName(event.target.value)} required /></label></div><button className="button button-primary" disabled={busy || loading}>{busy ? 'Saving…' : 'Save internal menu'}</button></form>
    <section className="card form-card" aria-live="polite"><h2>Saved internal menus</h2>{loading ? <p className="muted">Loading saved menus…</p> : menus.length ? <div className="stack-form">{menus.map((menu) => <div key={String(menu._id || `${menu.locationId}-${menu.name}`)}><strong>{menu.name}</strong><span>{menu.categories?.length || 0} categories · {menu.active === false ? 'Inactive' : 'Active'}</span></div>)}</div> : <p className="muted">{locationId ? 'No saved menus for this location yet.' : 'Enter a location ID to load saved menus.'}</p>}</section>
    <form className="card form-card" onSubmit={saveRetail}><h2>Retail fulfilment</h2><p className="muted">Internal settings only; these values are not published to Google.</p>{retailError && <Notice tone="error">{retailError}</Notice>}{retailLoading ? <p className="muted">Loading retail settings…</p> : <><div className="form-grid"><label className="field"><span><input type="checkbox" checked={retail.pickup} onChange={(event) => setRetail({ ...retail, pickup: event.target.checked })} /> Pickup available</span></label><label className="field"><span><input type="checkbox" checked={retail.delivery} onChange={(event) => setRetail({ ...retail, delivery: event.target.checked })} /> Delivery available</span></label><label className="field"><span>Shopping website URL</span><input type="url" placeholder="https://example.com/shop" value={retail.shoppingUrl} onChange={(event) => setRetail({ ...retail, shoppingUrl: event.target.value })} /></label><label className="field"><span>Store notes</span><textarea rows="3" value={retail.storeNotes} onChange={(event) => setRetail({ ...retail, storeNotes: event.target.value })} /></label></div><button className="button button-secondary" type="submit" disabled={retailBusy || !locationId.trim()}>{retailBusy ? 'Saving…' : 'Save retail settings'}</button></> }</form><p className="muted">Retail pickup, delivery and shopping links are stored separately from Google-published data.</p></section>;
}
