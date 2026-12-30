import { Image, Save, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { PageHeading } from '../components/ui';
import { useGoogle } from '../hooks/contexts';
import { apiMessage, googlePostAutomationApi } from '../services/api';

export default function BrandingSettingsPage() {
  const { selectedConnectionId } = useGoogle();
  const [branding, setBranding] = useState(null);
  const [address, setAddress] = useState('');
  const [file, setFile] = useState(null);
  const [preview, setPreview] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState({ type: '', text: '' });
  const previewUrl = useRef('');
  useEffect(() => { let active = true; googlePostAutomationApi.branding().then(({ branding: value }) => { if (!active) return; setBranding(value); setAddress(value?.businessAddress || ''); }).catch((error) => active && setMessage({ type: 'error', text: apiMessage(error, 'Unable to load branding settings.') })).finally(() => active && setLoading(false)); return () => { active = false; if (previewUrl.current) URL.revokeObjectURL(previewUrl.current); }; }, []);
  const chooseFile = (event) => { const next = event.target.files?.[0] || null; if (previewUrl.current) URL.revokeObjectURL(previewUrl.current); previewUrl.current = next ? URL.createObjectURL(next) : ''; setFile(next); setPreview(previewUrl.current); setMessage({ type: '', text: '' }); };
  const save = async () => { setBusy(true); setMessage({ type: '', text: '' }); try { const result = await googlePostAutomationApi.updateBranding({ businessAddress: address, connectionId: selectedConnectionId, logo: file }); setBranding(result.branding); setAddress(result.branding.businessAddress || ''); setFile(null); if (previewUrl.current) URL.revokeObjectURL(previewUrl.current); previewUrl.current = ''; setPreview(''); setMessage({ type: 'success', text: 'Branding settings saved.' }); } catch (error) { setMessage({ type: 'error', text: apiMessage(error, 'Unable to save branding settings.') }); } finally { setBusy(false); } };
  const remove = async () => { setBusy(true); setMessage({ type: '', text: '' }); try { const result = await googlePostAutomationApi.removeBrandingLogo(); setBranding(result.branding); setPreview(''); setMessage({ type: 'success', text: 'Logo removed.' }); } catch (error) { setMessage({ type: 'error', text: apiMessage(error, 'Unable to remove the logo.') }); } finally { setBusy(false); } };
  const image = preview || branding?.logoUrl;
  return <><PageHeading title="Branding Settings" description="Add optional workspace branding to future weekly promotional images." />
    <section className="card form-card">
      {message.text && <p role="alert" className={message.type === 'error' ? 'ai-settings-alert' : 'ai-settings-success'}>{message.text}</p>}
      {loading ? <p role="status">Loading branding settings…</p> : <>
        <p className="field-help">Branding is optional. Weekly automation continues when no logo or address is configured.</p>
        <label className="field-label">Business logo<input type="file" accept="image/png,image/jpeg,image/svg+xml" onChange={chooseFile} disabled={busy} /></label>
        {image ? <div className="branding-preview"><img src={image} alt="Business logo preview" /><button type="button" className="button button-secondary" onClick={remove} disabled={busy}><Trash2 size={16} /> Remove logo</button></div> : <p><Image size={18} /> No logo uploaded yet.</p>}
        <label className="field-label">Complete business address<span className="field-help">This exact text is rendered in the footer of branded weekly images.</span><textarea value={address} maxLength={500} rows={4} onChange={(event) => setAddress(event.target.value)} placeholder="Street, city, state/province, postal code, country" disabled={busy} /><span className="field-count">{address.length}/500</span></label>
        <button type="button" className="button button-primary" onClick={save} disabled={busy || (!file && address === (branding?.businessAddress || ''))}><Save size={16} />{busy ? 'Saving…' : 'Save Branding Settings'}</button>
      </>}
    </section></>;
}
