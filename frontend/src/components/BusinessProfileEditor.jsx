import { useEffect, useState } from 'react';
import { Save } from 'lucide-react';
import PostTargetFields from './PostTargetFields';
import { api, apiMessage, googleApi } from '../services/api';
import { googleId } from '../services/googlePosts';
import { Field, Notice } from './ui';

function complete(target) { return Boolean(target?.business?.id && googleId(target.account) && googleId(target.location)); }
function setAdditionalPhone(form, index, value) {
  const additionalPhones = [...form.additionalPhones];
  while (additionalPhones.length <= index) additionalPhones.push('');
  additionalPhones[index] = value;
  return { ...form, additionalPhones: additionalPhones.slice(0, 2) };
}

export default function BusinessProfileEditor({ target, setTarget, selectedConnectionId, onProfileLoaded }) {
  const scope = JSON.stringify([target?.business?.id, target?.account?.id, target?.location?.id, selectedConnectionId]);
  const [profile, setProfile] = useState(null);
  const [loadedScope, setLoadedScope] = useState('');
  const [form, setForm] = useState({ description: '', websiteUri: '', primaryPhone: '', additionalPhones: [] });
  const [phoneSnapshot, setPhoneSnapshot] = useState(null);
  const [state, setState] = useState({ loading: false, saving: false, message: null });
  useEffect(() => {
    if (!complete(target) || !selectedConnectionId) return undefined;
    const controller = new AbortController();
    googleApi.location(target, selectedConnectionId, controller.signal).then(({ location }) => {
      if (controller.signal.aborted) return;
      setProfile({ scope, location });
      onProfileLoaded?.(location);
      setLoadedScope(scope);
      const primaryPhone = location?.phoneNumbers?.primaryPhone;
      const additionalPhones = location?.phoneNumbers?.additionalPhones;
      const phoneComplete = typeof primaryPhone === 'string' && primaryPhone.trim().length >= 3 && Array.isArray(additionalPhones) && additionalPhones.every((phone) => typeof phone === 'string');
      const safeAdditionalPhones = phoneComplete ? additionalPhones.map((phone) => String(phone)) : [];
      setForm({ description: location?.profile?.description ?? '', websiteUri: location?.websiteUri ?? '', primaryPhone: phoneComplete ? primaryPhone : '', additionalPhones: safeAdditionalPhones });
      setPhoneSnapshot(phoneComplete ? { primaryPhone, additionalPhones: safeAdditionalPhones } : null);
      setState({ loading: false, saving: false, message: null });
    }).catch((error) => { if (!controller.signal.aborted) { setLoadedScope(scope); setState({ loading: false, saving: false, message: { tone: 'error', text: apiMessage(error, 'Unable to load the selected profile.') } }); } });
    return () => controller.abort();
  }, [target, selectedConnectionId, scope, onProfileLoaded]);
  async function save(event) {
    event.preventDefault();
    if (!complete(target) || !selectedConnectionId) return;
    setState({ loading: false, saving: true, message: null });
    try {
      const payload = { description: form.description, websiteUri: form.websiteUri, confirmed: true };
      const phoneChanged = phoneSnapshot && (form.primaryPhone !== phoneSnapshot.primaryPhone || JSON.stringify(form.additionalPhones) !== JSON.stringify(phoneSnapshot.additionalPhones));
      if (phoneChanged) Object.assign(payload, { primaryPhone: form.primaryPhone, additionalPhones: form.additionalPhones });
      const { data } = await api.patch(`/google/businesses/${target.business.id}/accounts/${googleId(target.account)}/locations/${googleId(target.location)}/profile`, payload, { params: { connectionId: selectedConnectionId } });
      setProfile({ scope, location: data.location });
      setPhoneSnapshot(data.location?.phoneNumbers && Array.isArray(data.location.phoneNumbers.additionalPhones)
        ? { primaryPhone: data.location.phoneNumbers.primaryPhone, additionalPhones: data.location.phoneNumbers.additionalPhones }
        : phoneSnapshot);
      setForm((current) => ({ ...current, primaryPhone: data.location?.phoneNumbers?.primaryPhone ?? current.primaryPhone, additionalPhones: data.location?.phoneNumbers?.additionalPhones ?? current.additionalPhones }));
      setState({ loading: false, saving: false, message: { tone: 'success', text: 'Google confirmed the profile update.' } });
    } catch (error) { setState({ loading: false, saving: false, message: { tone: 'error', text: apiMessage(error, 'Unable to save profile changes.') } }); }
  }
  const currentProfile = profile?.scope === scope ? profile.location : null;
  const loading = complete(target) && loadedScope !== scope;
  const phoneEditable = phoneSnapshot && form.additionalPhones.length <= 2;
  return <section className="card form-card"><div className="section-intro"><h2>Business profile</h2><p>Edit supported Google Business Profile fields for the selected linked location.</p></div><PostTargetFields target={target} onChange={setTarget} />{state.message && <Notice tone={state.message.tone}>{state.message.text}</Notice>}{loading && <p role="status">Loading profile…</p>}{complete(target) && !loading && currentProfile && <form className="stack-form" onSubmit={save}><Field id="profile-description" label="Description"><textarea rows={5} maxLength={750} value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} /></Field><Field id="profile-website" label="Website (HTTPS)"><input type="url" inputMode="url" value={form.websiteUri} onChange={(event) => setForm({ ...form, websiteUri: event.target.value })} placeholder="https://example.com" /></Field>{phoneEditable ? <><Field id="profile-phone" label="Primary phone"><input type="tel" value={form.primaryPhone} onChange={(event) => setForm({ ...form, primaryPhone: event.target.value })} /></Field>{[0, 1].map((index) => <Field key={index} id={`profile-additional-phone-${index}`} label={`Additional phone ${index + 1}`}><input type="tel" value={form.additionalPhones[index] ?? ''} onChange={(event) => setForm(setAdditionalPhone(form, index, event.target.value))} /></Field>)}</> : <p className="detail-text">Phone editing is unavailable because Google did not return the complete phone-number object or more than two additional numbers exist.</p>}<p className="detail-text">Saving sends an explicit update to Google. Unsupported fields remain unchanged.</p><button className="button button-primary" type="submit" disabled={state.saving}><Save size={16} /> {state.saving ? 'Saving…' : 'Save profile changes'}</button></form>}</section>;
}
