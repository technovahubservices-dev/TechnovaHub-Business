import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { googleProfileOnboardingApi } from '../services/api';
import { Notice, PageHeading } from '../components/ui';
import { useGoogle } from '../hooks/contexts';

const initial = { businessName: '', categoryId: '', regionCode: 'US', businessType: 'STOREFRONT', phone: '', websiteUri: '', description: '', addressLines: '', locality: '', postalCode: '' };

export default function GoogleProfileOnboardingFormPage() {
  const { selectedConnectionId } = useGoogle();
  const [form, setForm] = useState(initial);
  const [accounts, setAccounts] = useState([]); const [categories, setCategories] = useState([]); const [categorySearch, setCategorySearch] = useState('');
  const [accountResource, setAccountResource] = useState(''); const [requestId, setRequestId] = useState(''); const [result, setResult] = useState(null); const [message, setMessage] = useState(''); const [busy, setBusy] = useState(false); const [categoryState, setCategoryState] = useState('idle'); const [diagnostic, setDiagnostic] = useState(null); const [diagnosticBusy, setDiagnosticBusy] = useState(false);

  useEffect(() => {
    if (!selectedConnectionId) return undefined;
    googleProfileOnboardingApi.accounts(selectedConnectionId).then((data) => { setAccounts(data.accounts || []); setAccountResource(data.accounts?.[0]?.id || ''); }).catch((error) => setMessage(error.response?.data?.error || 'Connect Google before creating a profile.'));
    return undefined;
  }, [selectedConnectionId]);

  useEffect(() => {
    if (!selectedConnectionId || !form.regionCode) return undefined;
    let active = true;
    Promise.resolve().then(() => { if (active) { setCategoryState('loading'); setCategories([]); } });
    googleProfileOnboardingApi.categories(selectedConnectionId, form.regionCode).then((data) => { if (active) { setCategories(data.categories || []); setCategoryState(data.categories?.length ? 'ready' : 'empty'); } }).catch(() => { if (active) { setCategories([]); setCategoryState('error'); } });
    return () => { active = false; };
  }, [form.regionCode, selectedConnectionId]);

  const filteredCategories = useMemo(() => { const needle = categorySearch.trim().toLowerCase(); return needle ? categories.filter((item) => `${item.displayName || ''} ${item.name || ''}`.toLowerCase().includes(needle)) : categories; }, [categories, categorySearch]);
  const update = (event) => setForm((current) => ({ ...current, [event.target.name]: event.target.value }));
  const requestInput = () => ({ ...form, connectionId: selectedConnectionId, accountResource, requestId: requestId || undefined, address: { regionCode: form.regionCode, addressLines: form.addressLines.split('\n').map((line) => line.trim()).filter(Boolean), locality: form.locality, postalCode: form.postalCode } });
  async function runDiagnostic() {
    if (!selectedConnectionId) { setMessage('Select a connected Google connection first.'); return; }
    setDiagnosticBusy(true); setDiagnostic(null); setMessage('');
    try { setDiagnostic(await googleProfileOnboardingApi.diagnose(requestInput())); } catch (error) { setMessage(error.response?.data?.error || 'Matching diagnostics failed.'); setDiagnostic(error.response?.data || null); } finally { setDiagnosticBusy(false); }
  }
  async function submit(event, validateOnly) {
    event.preventDefault(); if (!selectedConnectionId || !accountResource) { setMessage('Select a connected Google account first.'); return; }
    setBusy(true); setMessage(''); const body = { ...requestInput(), requestId: requestId || undefined, validateOnly, confirm: !validateOnly };
    try { const data = await googleProfileOnboardingApi.create(body); setResult(data.onboarding); setRequestId(data.onboarding?.requestId || requestId); setMessage(validateOnly ? 'Google accepted the information for validation. Review possible matches before creating.' : data.onboarding?.status === 'MATCH_FOUND' ? 'Google found a possible existing profile. Do not create a duplicate.' : 'Profile creation request accepted. Google verification is still required.'); } catch (error) { const providerMessage = error.response?.data?.error; const failedRequestId = error.response?.data?.requestId || error.response?.data?.onboarding?.requestId; if (failedRequestId) setRequestId(failedRequestId); setMessage(providerMessage ? `${providerMessage}${error.response?.data?.stage ? ` (${error.response.data.stage})` : ''}${failedRequestId ? ` [request ${failedRequestId}]` : ''}` : 'Unable to process profile onboarding.'); } finally { setBusy(false); }
  }

  return <section className="attributes-page">
    <PageHeading title="Create Google Business Profile" description="Check for existing matches before creating. Creation does not mean verification." />
    {message && <Notice>{message}</Notice>}
    <section className="card form-card"><p className="detail-text">Already have a profile? <Link className="text-link" to="/business-profiles">Connect and manage an existing profile</Link>.</p>
      <form className="stack-form" onSubmit={(event) => submit(event, true)}>
        <label className="field"><span>Google account</span><select value={accountResource} onChange={(event) => setAccountResource(event.target.value)} required><option value="">Choose account</option>{accounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}</select></label>
        <label className="field"><span>Business name</span><input name="businessName" value={form.businessName} onChange={update} required /></label>
        <label className="field"><span>Country / region code</span><input name="regionCode" maxLength={2} value={form.regionCode} onChange={update} required /></label>
        <label className="field"><span>Search Google categories</span><input value={categorySearch} onChange={(event) => setCategorySearch(event.target.value)} placeholder="Type a category name or ID" aria-describedby="category-status" /></label>
        <label className="field"><span>Primary Google category</span><select name="categoryId" value={form.categoryId} onChange={update} required disabled={categoryState !== 'ready'}><option value="">{categoryState === 'loading' ? 'Loading Google categories…' : categoryState === 'error' ? 'Unable to load categories' : categoryState === 'empty' ? 'No categories returned' : 'Choose a Google category'}</option>{filteredCategories.map((category) => <option key={category.name} value={category.name}>{category.displayName || category.name}</option>)}</select><small id="category-status" className="detail-text">{categoryState === 'ready' ? `${filteredCategories.length} categories available` : categoryState === 'empty' ? 'Google returned no categories for this region.' : categoryState === 'error' ? 'Google category discovery failed. Try again after checking the connection.' : ''}</small></label>
        <label className="field"><span>Business type</span><select name="businessType" value={form.businessType} onChange={update}><option value="STOREFRONT">Storefront</option><option value="SERVICE_AREA">Service-area business</option><option value="HYBRID">Hybrid</option></select></label>
        {form.businessType !== 'SERVICE_AREA' && <label className="field"><span>Address lines</span><textarea name="addressLines" rows={2} value={form.addressLines} onChange={update} placeholder="One address line per row" required /></label>}
        <div className="form-grid"><label className="field"><span>Locality</span><input name="locality" value={form.locality} onChange={update} /></label><label className="field"><span>Postal code</span><input name="postalCode" value={form.postalCode} onChange={update} /></label></div>
        <label className="field"><span>Primary phone</span><input name="phone" type="tel" value={form.phone} onChange={update} /></label><label className="field"><span>Website (HTTPS)</span><input name="websiteUri" type="url" value={form.websiteUri} onChange={update} placeholder="https://example.com" /></label><label className="field"><span>Description</span><textarea name="description" rows={4} maxLength={750} value={form.description} onChange={update} /></label>
        <div className="button-row"><button className="button button-secondary" disabled={busy}>Validate and find matches</button><button className="button button-quiet" type="button" onClick={runDiagnostic} disabled={busy || diagnosticBusy || !selectedConnectionId}>{diagnosticBusy ? 'Running read-only diagnostics…' : 'Run matching diagnostics'}</button><button className="button button-primary" type="button" onClick={(event) => submit(event, false)} disabled={busy || !result || result.status === 'MATCH_FOUND'}>Confirm no match and create</button></div>
      </form>
    </section>
    {diagnostic && <section className="card form-card" aria-live="polite"><h2>Read-only matching diagnostics</h2><p className="detail-text">Request {diagnostic.requestId || 'unavailable'} · no profile creation is performed.</p>{diagnostic.results?.map((item) => <article className="diagnostic-result" key={item.name}><div className="button-row"><strong>{item.name}</strong><span className={`badge ${item.ok ? 'badge-success' : 'badge-danger'}`}>{item.ok ? `HTTP ${item.httpStatus}` : `HTTP ${item.httpStatus || 'error'}`}</span></div><p className="detail-text">{item.ok ? `${item.responseCount} possible matches · ${item.durationMs} ms` : `${item.error?.code || 'provider_error'} — ${item.error?.message || 'Google request failed.'}`}</p>{item.responseHeaders && Object.keys(item.responseHeaders).length > 0 && <p className="detail-text">Google trace headers: {Object.entries(item.responseHeaders).map(([key, value]) => `${key}=${value}`).join(', ')}</p>}</article>)}</section>}
    {result && <section className="card form-card"><h2>Onboarding status: {result.status}</h2>{result.matches?.length ? <p className="detail-text">Possible matching profiles were found. Request access through Google rather than creating a duplicate.</p> : <p className="detail-text">Location: {result.locationResource || 'Validation only'} · Verification: {result.verificationState || 'Not yet verified'}</p>}</section>}
  </section>;
}
