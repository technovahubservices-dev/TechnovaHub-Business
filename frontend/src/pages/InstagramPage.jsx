import { CalendarClock, Image as InstagramIcon, ImagePlus, LoaderCircle, Send, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import InstagramConnection from '../components/InstagramConnection';
import { Badge, EmptyState, Notice, PageHeading } from '../components/ui';
import { apiMessage, googleApi, instagramApi } from '../services/api';

const statusTone = (status) => ({ PUBLISHED: 'success', FAILED: 'danger', PROCESSING: 'info', SCHEDULED: 'purple', CANCELLED: 'neutral' }[status] || 'neutral');

export default function InstagramPage() {
  const [connections, setConnections] = useState([]); const [googleConnections, setGoogleConnections] = useState([]); const [googleConnectionId, setGoogleConnectionId] = useState(''); const [media, setMedia] = useState(null); const [caption, setCaption] = useState(''); const [scheduledAt, setScheduledAt] = useState(''); const [publications, setPublications] = useState([]); const [loading, setLoading] = useState(true); const [busy, setBusy] = useState(''); const [error, setError] = useState(''); const [driveError, setDriveError] = useState(''); const [success, setSuccess] = useState('');
  const connection = useMemo(() => connections.find((item) => item.status === 'CONNECTED'), [connections]);

  const loadGoogleConnections = useCallback(async () => {
    try { const result = await googleApi.connections(); const connected = (result.connections || []).filter((item) => item.status === 'connected'); setGoogleConnections(connected); setDriveError(connected.length ? '' : 'Connect or reconnect Google before uploading Instagram media.'); }
    catch { setGoogleConnections([]); setDriveError('Connect or reconnect Google before uploading Instagram media.'); }
  }, []);

  const load = useCallback(async () => {
    try { const [status, history] = await Promise.all([instagramApi.status(), instagramApi.publications()]); setConnections(status.connections || []); setPublications(history.publications || []); await loadGoogleConnections(); }
    catch (failure) { setError(apiMessage(failure, 'Unable to load Instagram publishing data.')); }
    finally { setLoading(false); }
  }, [loadGoogleConnections]);
  useEffect(() => {
    let active = true;
    Promise.all([instagramApi.status(), instagramApi.publications()]).then(([status, history]) => { if (active) { setConnections(status.connections || []); setPublications(history.publications || []); } }).catch((failure) => { if (active) setError(apiMessage(failure, 'Unable to load Instagram publishing data.')); }).finally(() => { if (active) setLoading(false); });
    googleApi.connections().then((result) => { if (active) { const connected = (result.connections || []).filter((item) => item.status === 'connected'); setGoogleConnections(connected); setDriveError(connected.length ? '' : 'Connect or reconnect Google before uploading Instagram media.'); } }).catch(() => { if (active) { setGoogleConnections([]); setDriveError('Connect or reconnect Google before uploading Instagram media.'); } });
    return () => { active = false; };
  }, []);
  useEffect(() => { if (!publications.some((item) => ['SCHEDULED', 'PROCESSING'].includes(item.status))) return undefined; const timer = setInterval(() => { void load(); }, 5000); return () => clearInterval(timer); }, [load, publications]);

  async function upload(event) {
    const file = event.target.files?.[0]; if (!file) return;
    if (!googleConnectionId) { setError('Select the Google Drive connection that should store this Instagram image.'); event.target.value = ''; return; }
    setBusy('upload'); setError(''); setSuccess('');
    try { const result = await instagramApi.uploadMedia(file, googleConnectionId); setMedia(result.media); }
    catch (failure) { setError(apiMessage(failure, 'Unable to upload the JPEG image.')); }
    finally { setBusy(''); event.target.value = ''; }
  }
  async function submit(schedule) {
    if (!connection) return setError('Connect an Instagram account before publishing.');
    if (!media) return setError('Choose a JPEG image before publishing.');
    setBusy(schedule ? 'schedule' : 'publish'); setError(''); setSuccess('');
    try {
      const input = { connectionId: connection.connectionId, mediaAssetId: media.id, caption, ...(schedule ? { scheduledAt: new Date(scheduledAt).toISOString() } : {}) };
      const result = schedule ? await instagramApi.schedule(input) : await instagramApi.publish(input);
      setSuccess(schedule ? 'Instagram post scheduled.' : 'Instagram post queued for publication.'); setPublications((current) => [result.publication, ...current.filter((item) => item.id !== result.publication.id)]); if (schedule) setScheduledAt('');
    } catch (failure) { setError(apiMessage(failure, 'Unable to queue the Instagram post.')); }
    finally { setBusy(''); }
  }
  async function cancel(id) { setBusy(`cancel:${id}`); setError(''); try { const result = await instagramApi.cancel(id); setPublications((current) => current.map((item) => item.id === id ? result.publication : item)); } catch (failure) { setError(apiMessage(failure, 'Unable to cancel the scheduled post.')); } finally { setBusy(''); } }

  return <><PageHeading title="Instagram" description="Create and schedule single-image Instagram feed posts through Meta Unified Login." /><InstagramConnection />{error && <Notice tone="error">{error}</Notice>}{success && <Notice tone="success">{success}</Notice>}<section className="card form-card"><div className="card-heading"><div><h2>Google Drive media storage</h2><p>Instagram images are kept private in the selected workspace Google Drive connection.</p></div><Badge tone={googleConnectionId ? 'success' : 'neutral'}>{googleConnectionId ? 'Selected' : 'Select a connection'}</Badge></div><div className="stack-form" style={{ marginTop: 18 }}><label>Google Drive connection<select value={googleConnectionId} onChange={(event) => { setGoogleConnectionId(event.target.value); setMedia(null); }} disabled={Boolean(busy)}><option value="">Select a connected Google account</option>{googleConnections.map((item, index) => <option value={item.connectionId} key={item.connectionId}>Google connection {index + 1}</option>)}</select></label>{driveError && <Notice tone="error">{driveError} <a className="text-link" href="/settings">Manage Google connection</a></Notice>}{!driveError && !googleConnections.length && !loading && <p className="detail-text">Connect Google before uploading Instagram media.</p>}</div></section><section className="card form-card"><div className="card-heading"><div><h2>Image post</h2><p>Instagram’s publishing API requires a publicly reachable JPEG image.</p></div><Badge tone={connection ? 'success' : 'neutral'}>{connection ? `@${connection.instagramUsername || 'connected'}` : 'Connect an account'}</Badge></div><div className="stack-form" style={{ marginTop: 18 }}><label>Image<input type="file" accept="image/jpeg,.jpg,.jpeg" onChange={upload} disabled={!googleConnectionId || Boolean(busy)} /></label>{media && <div className="instagram-preview"><img src={media.url} alt="Instagram post preview" /><button className="button button-quiet button-small" type="button" onClick={() => setMedia(null)}><Trash2 size={15} /> Remove image</button></div>}<label>Caption<textarea value={caption} maxLength={2200} onChange={(event) => setCaption(event.target.value)} placeholder="Write a caption for your Instagram post…" /><small>{caption.length}/2,200 characters</small></label><div className="button-row"><button className="button button-primary" disabled={!connection || !media || Boolean(busy)} onClick={() => void submit(false)}><Send size={16} />{busy === 'publish' ? 'Queueing…' : 'Publish now'}</button><label className="field" style={{ minWidth: 220 }}><span>Schedule time</span><input type="datetime-local" value={scheduledAt} onChange={(event) => setScheduledAt(event.target.value)} /></label><button className="button button-secondary" disabled={!connection || !media || !scheduledAt || Boolean(busy)} onClick={() => void submit(true)}><CalendarClock size={16} />{busy === 'schedule' ? 'Scheduling…' : 'Schedule post'}</button></div></div></section><section className="card table-card"><div className="table-top"><div className="section-intro"><h2>Publication history</h2><p>Queued, scheduled, published and failed Instagram image posts for this workspace.</p></div><InstagramIcon size={20} color="#c13584" /></div>{loading ? <p className="directory-state" role="status"><LoaderCircle size={17} className="spinner" /> Loading Instagram history…</p> : !publications.length ? <EmptyState icon={ImagePlus} title="No Instagram posts yet" description="Upload a JPEG and publish or schedule the first post." /> : <div className="table-scroll"><table><thead><tr><th>Status</th><th>Caption</th><th>Scheduled</th><th>Result</th><th /></tr></thead><tbody>{publications.map((item) => <tr key={item.id}><td><Badge tone={statusTone(item.status)}>{item.status}</Badge></td><td>{item.caption || 'No caption'}</td><td>{item.scheduledAt ? new Date(item.scheduledAt).toLocaleString() : '—'}</td><td>{item.status === 'FAILED' ? item.error?.message || 'Publication failed.' : item.publishedAt ? new Date(item.publishedAt).toLocaleString() : item.status === 'PROCESSING' ? 'Publishing…' : '—'}</td><td>{item.status === 'SCHEDULED' && <button className="button button-quiet button-small" disabled={Boolean(busy)} onClick={() => void cancel(item.id)}>Cancel</button>}</td></tr>)}</tbody></table></div>}</section></>;
}
