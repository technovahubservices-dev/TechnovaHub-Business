import { Image, Save, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PageHeading } from '../components/ui';
import { useGoogle } from '../hooks/contexts';
import { apiMessage, googlePostAutomationApi } from '../services/api';
import { brandingFormValues, validateBrandingForm } from '../services/brandingSettingsForm';

export default function BrandingSettingsPage() {
  const { selectedConnectionId } = useGoogle();
  const [branding, setBranding] = useState(null);
  const [businessName, setBusinessName] = useState('');
  const [address, setAddress] = useState('');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [emailAddress, setEmailAddress] = useState('');
  const [websiteUrl, setWebsiteUrl] = useState('');
  const [tagline, setTagline] = useState('');
  const [primaryBrandColor, setPrimaryBrandColor] = useState('');
  const [secondaryBrandColor, setSecondaryBrandColor] = useState('');
  const [socialLinks, setSocialLinks] = useState({ instagram: '', facebook: '', linkedin: '' });
  const [originalValues, setOriginalValues] = useState(null);
  const [file, setFile] = useState(null);
  const [preview, setPreview] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState({ type: '', text: '' });
  const previewUrl = useRef('');
  const autosaveRef = useRef({ initialized: false, timer: null, inFlight: false, pending: false, version: 0 });
  const applyBrandingValues = useCallback((value) => { const next = brandingFormValues(value); setBranding(value); setBusinessName(next.businessName); setAddress(next.businessAddress); setPhoneNumber(next.phoneNumber); setEmailAddress(next.emailAddress); setWebsiteUrl(next.websiteUrl); setTagline(next.tagline); setPrimaryBrandColor(next.primaryBrandColor); setSecondaryBrandColor(next.secondaryBrandColor); setSocialLinks(next.socialLinks); setOriginalValues(next); }, []);
  useEffect(() => { let active = true; const autosave = autosaveRef.current; googlePostAutomationApi.branding().then(({ branding: value }) => { if (active) { applyBrandingValues(value); autosave.initialized = true; } }).catch((error) => active && setMessage({ type: 'error', text: apiMessage(error, 'Unable to load branding settings.') })).finally(() => active && setLoading(false)); return () => { active = false; if (autosave.timer) clearTimeout(autosave.timer); if (previewUrl.current) URL.revokeObjectURL(previewUrl.current); }; }, [applyBrandingValues]);
  const chooseFile = (event) => { const next = event.target.files?.[0] || null; if (previewUrl.current) URL.revokeObjectURL(previewUrl.current); previewUrl.current = next ? URL.createObjectURL(next) : ''; setFile(next); setPreview(previewUrl.current); setMessage({ type: '', text: '' }); };
  const currentValues = useMemo(() => ({ businessName, businessAddress: address, phoneNumber, emailAddress, websiteUrl, tagline, primaryBrandColor, secondaryBrandColor, socialLinks }), [businessName, address, phoneNumber, emailAddress, websiteUrl, tagline, primaryBrandColor, secondaryBrandColor, socialLinks]);
  const currentValuesKey = JSON.stringify(currentValues);
  const latestBrandingRef = useRef({ values: currentValues, file });
  useEffect(() => { latestBrandingRef.current = { values: currentValues, file }; }, [currentValues, file]);
  const validationError = validateBrandingForm(currentValues, file);
  const hasChanges = Boolean(originalValues) && (JSON.stringify(currentValues) !== JSON.stringify(originalValues) || Boolean(file));
  const save = async ({ automatic = false, version = autosaveRef.current.version } = {}) => {
    const latest = automatic ? latestBrandingRef.current : { values: currentValues, file };
    const latestValidationError = validateBrandingForm(latest.values, latest.file);
    const latestHasChanges = Boolean(originalValues) && (JSON.stringify(latest.values) !== JSON.stringify(originalValues) || Boolean(latest.file));
    if (!latestHasChanges || latestValidationError) return false;
    if (automatic && autosaveRef.current.inFlight) { autosaveRef.current.pending = true; return false; }
    if (automatic) autosaveRef.current.inFlight = true;
    setBusy(true); setMessage({ type: '', text: automatic ? 'Saving...' : '' });
    const snapshot = latest.values;
    try {
      const result = await googlePostAutomationApi.updateBranding({ ...snapshot, connectionId: selectedConnectionId, logo: latest.file });
      if (!automatic || version === autosaveRef.current.version) {
        applyBrandingValues(result.branding);
        setFile(null);
        if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
        previewUrl.current = ''; setPreview('');
        setMessage({ type: 'success', text: automatic ? 'Saved' : 'Branding settings saved.' });
      }
      return true;
    } catch (error) {
      if (!automatic || version === autosaveRef.current.version) setMessage({ type: 'error', text: automatic ? 'Save failed' : apiMessage(error, 'Unable to save branding settings.') });
      return false;
    } finally {
      if (automatic) {
        autosaveRef.current.inFlight = false;
        if (autosaveRef.current.pending) { autosaveRef.current.pending = false; void save({ automatic: true, version: autosaveRef.current.version }); }
      }
      setBusy(false);
    }
  };
  useEffect(() => {
    if (loading || !autosaveRef.current.initialized || !hasChanges || validationError) return undefined;
    const version = ++autosaveRef.current.version;
    setMessage({ type: 'success', text: 'Unsaved changes' });
    if (autosaveRef.current.timer) clearTimeout(autosaveRef.current.timer);
    autosaveRef.current.timer = setTimeout(() => { autosaveRef.current.timer = null; void save({ automatic: true, version }); }, 1800);
    return undefined;
  // save is intentionally kept out of the dependency list: this effect must
  // debounce the latest form snapshot, not recreate its timer for status-only renders.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, currentValuesKey, file, originalValues, validationError]);
  const remove = async () => { setBusy(true); setMessage({ type: '', text: '' }); try { const result = await googlePostAutomationApi.removeBrandingLogo(); setBranding(result.branding); setPreview(''); setMessage({ type: 'success', text: 'Logo removed.' }); } catch (error) { setMessage({ type: 'error', text: apiMessage(error, 'Unable to remove the logo.') }); } finally { setBusy(false); } };
  const image = preview || branding?.logoUrl;
  return <><PageHeading title="Branding Settings" description="Add optional workspace branding to future weekly promotional images." />
    <section className="card form-card">
      {message.text && <p role="alert" className={message.type === 'error' ? 'ai-settings-alert' : 'ai-settings-success'}>{message.text}</p>}
      {loading ? <p role="status">Loading branding settings…</p> : <>
        <p className="field-help">Branding is optional. Weekly automation continues when no logo or address is configured.</p>
        <label className="field-label">Business name override<span className="field-help">Leave blank to use the workspace Business name.</span><input value={businessName} maxLength={120} onChange={(event) => setBusinessName(event.target.value)} placeholder={branding?.businessName || 'Workspace business name'} /></label>
        <label className="field-label">Business logo<input type="file" accept="image/png,image/jpeg,image/svg+xml" onChange={chooseFile} /></label>
        {image ? <div className="branding-preview"><img src={image} alt="Business logo preview" /><button type="button" className="button button-secondary" onClick={remove} disabled={busy}><Trash2 size={16} /> Remove logo</button></div> : <p><Image size={18} /> No logo uploaded yet.</p>}
        <label className="field-label">Complete business address<span className="field-help">This exact text is rendered in the footer of branded weekly images.</span><textarea value={address} maxLength={500} rows={4} onChange={(event) => setAddress(event.target.value)} placeholder="Street, city, state/province, postal code, country" /><span className="field-count">{address.length}/500</span></label>
        <div className="form-grid"><label className="field-label">Phone number<input type="tel" value={phoneNumber} maxLength={40} onChange={(event) => setPhoneNumber(event.target.value)} placeholder="+1 555 123 4567" /></label><label className="field-label">Email address<input type="email" value={emailAddress} maxLength={254} onChange={(event) => setEmailAddress(event.target.value)} placeholder="hello@example.com" /></label><label className="field-label">Website URL<input type="url" value={websiteUrl} maxLength={2048} onChange={(event) => setWebsiteUrl(event.target.value)} placeholder="https://example.com" /></label><label className="field-label">Tagline<input value={tagline} maxLength={240} onChange={(event) => setTagline(event.target.value)} placeholder="A short approved brand statement" /></label><label className="field-label">Primary brand colour<input type="text" value={primaryBrandColor} maxLength={7} onChange={(event) => setPrimaryBrandColor(event.target.value)} placeholder="#123456" /></label><label className="field-label">Secondary brand colour<input type="text" value={secondaryBrandColor} maxLength={7} onChange={(event) => setSecondaryBrandColor(event.target.value)} placeholder="#F5C542" /></label></div>
        <div className="form-grid"><label className="field-label">Instagram URL<input type="url" value={socialLinks.instagram} onChange={(event) => setSocialLinks({ ...socialLinks, instagram: event.target.value })} placeholder="https://instagram.com/business" /></label><label className="field-label">Facebook URL<input type="url" value={socialLinks.facebook} onChange={(event) => setSocialLinks({ ...socialLinks, facebook: event.target.value })} placeholder="https://facebook.com/business" /></label><label className="field-label">LinkedIn URL<input type="url" value={socialLinks.linkedin} onChange={(event) => setSocialLinks({ ...socialLinks, linkedin: event.target.value })} placeholder="https://linkedin.com/company/business" /></label></div>
        {validationError && <p role="alert" className="ai-settings-alert">{validationError}</p>}
        <button type="button" className="button button-primary" onClick={save} disabled={busy || loading || !hasChanges || Boolean(validationError)}><Save size={16} />{busy ? 'Saving…' : 'Save Branding Settings'}</button>
      </>}
    </section></>;
}
