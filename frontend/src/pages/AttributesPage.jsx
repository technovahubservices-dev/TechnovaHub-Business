import { useCallback, useEffect, useState } from 'react';
import { PageHeading, Notice } from '../components/ui';
import { attributesApi } from '../services/api';

const FIELDS = [['accessibility','Accessibility'],['wheelchairAccess','Wheelchair access'],['parking','Parking'],['wifi','Wi‑Fi'],['paymentMethods','Payment methods'],['delivery','Delivery'],['takeaway','Takeaway'],['dineIn','Dine-in'],['outdoorSeating','Outdoor seating']];
export default function AttributesPage() {
  const [values, setValues] = useState({}); const [busy, setBusy] = useState(false); const [message, setMessage] = useState('');
  const load = useCallback(async () => { try { const data = await attributesApi.get(''); setValues(data.attributes?.values || {}); } catch (e) { setMessage(e.response?.data?.error || 'Unable to load attributes.'); } }, []);
  useEffect(() => { const timer = setTimeout(() => load(), 0); return () => clearTimeout(timer); }, [load]);
  async function save(e) { e.preventDefault(); setBusy(true); setMessage(''); try { const data = await attributesApi.update('', values); setValues(data.attributes.values); setMessage('Saved internally. Google synchronization is only reported when confirmed by Google.'); } catch (err) { setMessage(err.response?.data?.error || 'Unable to save attributes.'); } finally { setBusy(false); } }
  return <section><PageHeading title="Business attributes" description="Manage location amenities internally with a clear sync boundary." />{message && <Notice>{message}</Notice>}<form className="card form-card" onSubmit={save}><div className="form-grid">{FIELDS.map(([key,label]) => <label key={key} className="checkbox-row"><input type="checkbox" checked={Boolean(values[key])} onChange={e => setValues(v => ({ ...v, [key]: e.target.checked }))} />{label}</label>)}</div><button className="button button-primary" disabled={busy}>{busy ? 'Saving…' : 'Save attributes'}</button></form></section>;
}
