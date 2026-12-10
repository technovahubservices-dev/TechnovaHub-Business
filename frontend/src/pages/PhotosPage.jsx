import { useEffect, useState } from 'react';
import { Image as ImageIcon, Play, Store } from 'lucide-react';
import { Link } from 'react-router-dom';
import PostTargetFields from '../components/PostTargetFields';
import PostConfirmation from '../components/PostConfirmation';
import { EmptyState, Notice, PageHeading } from '../components/ui';
import { useGoogle } from '../hooks/contexts';
import { apiMessage } from '../services/api';
import { googlePosts, targetComplete } from '../services/googlePosts';
import { googlePhotos } from '../services/googlePhotos';
import { isVideoMedia, mediaPreviewUrl } from '../utils/mediaPreview';

const categories = ['ADDITIONAL', 'PROFILE', 'COVER', 'EXTERIOR', 'INTERIOR', 'PRODUCT', 'AT_WORK', 'FOOD_AND_DRINK', 'MENU', 'COMMON_AREA', 'ROOMS', 'TEAMS'];
const label = (value) => value?.replaceAll('_', ' ').toLowerCase() || 'Uncategorized';

function Gallery({ target, selectedConnectionId }) {
  const [filter, setFilter] = useState('ALL');
  const [formatFilter, setFormatFilter] = useState('ALL');
  const [pages, setPages] = useState([undefined]);
  const [version, setVersion] = useState(0);
  const [result, setResult] = useState(null);
  const [message, setMessage] = useState(null);
  const [file, setFile] = useState(null);
  const [category, setCategory] = useState('ADDITIONAL');
  const [mediaFormat, setMediaFormat] = useState('PHOTO');
  const [preview, setPreview] = useState(null);
  const [selected, setSelected] = useState(null);
  const [failedPreviews, setFailedPreviews] = useState(() => new Set());
  const [confirmation, setConfirmation] = useState(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const customer = filter === 'CUSTOMER';
  const token = pages.at(-1);
  const requestKey = JSON.stringify([customer, token, version, selectedConnectionId]);
  const current = result?.key === requestKey ? result : null;
  useEffect(() => {
    const controller = new AbortController();
    googlePhotos.list(target, customer, token, controller.signal, selectedConnectionId).then((data) => setResult({ key: requestKey, data })).catch((error) => { if (!controller.signal.aborted) setResult({ key: requestKey, error: apiMessage(error, 'Unable to load Google media.'), code: error.response?.data?.code }); });
    return () => controller.abort();
  }, [target, customer, token, requestKey, selectedConnectionId]);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);
  const refresh = () => { setPages([undefined]); setVersion((v) => v + 1); };
  function chooseFile(candidate) {
    setMessage(null);
    const videoTypes = ['video/mp4', 'video/quicktime', 'video/webm', 'video/mpeg']; const valid = mediaFormat === 'VIDEO' ? videoTypes.includes(candidate?.type) && candidate.size <= 75 * 1024 * 1024 : ['image/jpeg', 'image/png'].includes(candidate?.type) && candidate.size <= 5 * 1024 * 1024;
    if (!candidate || !valid) { setFile(null); setMessage({ tone: 'error', text: mediaFormat === 'VIDEO' ? 'Choose a supported video no larger than 75 MB.' : 'Choose a JPEG or PNG image no larger than 5 MB.' }); return; }
    setFile(candidate); setPreview(URL.createObjectURL(candidate));
  }
  async function perform() {
    setBusy(true); setMessage(null);
    try {
      if (confirmation.type === 'upload') { await googlePhotos.upload(target, file, category, (event) => setProgress(event.total ? Math.round(event.loaded * 100 / event.total) : 0), selectedConnectionId, mediaFormat); setFile(null); setMessage({ tone: 'success', text: `Google confirmed the ${mediaFormat === 'VIDEO' ? 'video' : 'photo'} upload.` }); }
      else if (confirmation.type === 'delete') { await googlePhotos.remove(target, confirmation.item.id, selectedConnectionId); setMessage({ tone: 'success', text: 'Google confirmed the media was deleted.' }); }
      else { await googlePhotos.update(target, confirmation.item.id, confirmation.category, selectedConnectionId); setMessage({ tone: 'success', text: 'Google confirmed the category change.' }); }
      refresh();
    } catch (error) { setMessage({ tone: 'error', text: apiMessage(error, 'Google did not confirm the change. Refresh before trying again.') }); }
    finally { setBusy(false); setConfirmation(null); setProgress(0); }
  }
  async function link() { setBusy(true); try { await googlePosts.link(target); refresh(); } catch (error) { setMessage({ tone: 'error', text: apiMessage(error, 'Unable to link location.') }); } finally { setBusy(false); } }
  const items = current?.data?.mediaItems?.filter((item) => (formatFilter === 'ALL' || item.mediaFormat === formatFilter) && (filter === 'ALL' || filter === 'CUSTOMER' || (filter === 'BUSINESS' ? !item.attribution : item.category === filter))) ?? [];
  return <div className="reviews-dashboard">
    {message && <Notice tone={message.tone}>{message.text}</Notice>}
    <section className="card form-card"><h2>Upload media</h2><p className="detail-text">Photos: JPEG or PNG, up to 5 MB. Videos: supported video, up to 75 MB, 30 seconds and 720p minimum.</p>
      <div className="photo-drop" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); chooseFile(e.dataTransfer.files[0]); }}><label htmlFor="photo-file">Drop media here or choose a file</label><input id="photo-file" type="file" accept={mediaFormat === 'VIDEO' ? 'video/mp4,video/quicktime,video/webm,video/mpeg' : 'image/jpeg,image/png'} onChange={(e) => chooseFile(e.target.files[0])} /></div>
      {file && preview && <img className="photo-upload-preview" src={preview} alt="Selected upload preview" />}
      <div className="button-row"><select aria-label="Upload media type" value={mediaFormat} onChange={(e) => { setMediaFormat(e.target.value); setCategory('ADDITIONAL'); }}><option value="PHOTO">Photo</option><option value="VIDEO">Video</option></select>{mediaFormat === 'PHOTO' && <select aria-label="Upload category" value={category} onChange={(e) => setCategory(e.target.value)}>{categories.map((c) => <option key={c} value={c}>{label(c)}</option>)}</select>}<button className="button button-primary" disabled={!file || busy} onClick={() => setConfirmation({ type: 'upload' })}>Review upload</button>{busy && progress > 0 && <span>Upload {progress}%</span>}</div>
    </section>
    <section className="card dashboard-card"><div className="card-heading"><div><h2>Google media</h2>{current?.data?.totalMediaItemCount !== undefined && <p>Approximately {current.data.totalMediaItemCount} items</p>}</div><div className="button-row"><select aria-label="Filter media format" value={formatFilter} onChange={(e) => setFormatFilter(e.target.value)}><option value="ALL">All media</option><option value="PHOTO">Photos</option><option value="VIDEO">Videos</option></select><select aria-label="Filter media" value={filter} onChange={(e) => { setFilter(e.target.value); setPages([undefined]); }}><option value="ALL">All categories</option><option value="BUSINESS">Business media</option><option value="CUSTOMER">Customer photos</option>{categories.map((c) => <option key={c} value={c}>{label(c)}</option>)}</select><button className="button button-secondary" onClick={refresh}>Refresh</button></div></div>
      {!current && <p role="status">Loading Google media…</p>}
      {current?.error && <><Notice tone="error">{current.error}</Notice><div className="button-row">{current.code === 'location_not_linked' && target.business.isOwner && <button className="button button-primary" onClick={link} disabled={busy}>Link location</button>}{current.code === 'reauthorization_required' && <Link className="button button-secondary" to="/business-profiles">Reconnect Google</Link>}<button className="button button-secondary" onClick={refresh}>Retry</button></div></>}
      {current?.data && (items.length ? <div className="photo-grid">{items.map((item) => { const video = isVideoMedia(item); const previewUrl = mediaPreviewUrl(item); const failed = failedPreviews.has(item.name); return <article className="photo-card" key={item.name}><button className="photo-image" onClick={() => setSelected(item)} aria-label={`View ${video ? 'video' : 'photo'} preview`}>{previewUrl && !failed ? <span className="photo-preview-wrap"><img src={previewUrl} onError={() => setFailedPreviews((currentSet) => new Set(currentSet).add(item.name))} alt={item.description || (video ? 'Google Business Profile video preview' : 'Google Business Profile photo')} />{video && <span className="video-preview-badge"><Play size={14} fill="currentColor" /> VIDEO</span>}</span> : <span>{video ? 'Video preview unavailable' : 'Preview unavailable'}</span>}</button><div><strong>{label(item.category)}</strong><p>{item.mediaFormat} · {item.createTime ? new Date(item.createTime).toLocaleDateString() : 'Date unavailable'}</p>{item.attribution && <p>By {item.attribution.profileName}{item.attribution.profileUrl && <> · <a href={item.attribution.profileUrl} target="_blank" rel="noreferrer">Profile</a></>}{item.attribution.profilePhotoUrl && <img className="photo-attribution" src={item.attribution.profilePhotoUrl} alt="Contributor profile" />}{item.attribution.takedownUrl && <> · <a href={item.attribution.takedownUrl} target="_blank" rel="noreferrer">Report</a></>}</p>}
        {!customer && !item.attribution && <div className="button-row"><select aria-label="Change category" defaultValue="" onChange={(e) => { if (e.target.value) setConfirmation({ type: 'update', item, category: e.target.value }); e.target.value = ''; }}><option value="">Change category</option>{categories.filter((c) => !['PROFILE', 'COVER'].includes(c)).map((c) => <option key={c} value={c}>{label(c)}</option>)}</select><button className="button button-secondary button-small" onClick={() => setConfirmation({ type: 'delete', item })}>Delete</button></div>}</div></article> })}</div> : <EmptyState icon={ImageIcon} title={customer ? 'No customer media on this page' : 'No media on this page'} description="Google returned no media matching this filter on the current page." />)}
      {current?.data && (pages.length > 1 || current.data.nextPageToken) && <div className="directory-pagination"><button className="button button-secondary" disabled={pages.length === 1} onClick={() => setPages(pages.slice(0, -1))}>Previous</button><span>Page {pages.length}</span><button className="button button-secondary" disabled={!current.data.nextPageToken || pages.includes(current.data.nextPageToken)} onClick={() => setPages([...pages, current.data.nextPageToken])}>Next</button></div>}
    </section>
    {selected && <PostConfirmation title="Media preview" action="Close" onConfirm={() => setSelected(null)} onCancel={() => setSelected(null)}>{mediaPreviewUrl(selected) && !failedPreviews.has(selected.name) ? <img className="photo-viewer" src={mediaPreviewUrl(selected)} onError={() => setFailedPreviews((currentSet) => new Set(currentSet).add(selected.name))} alt={selected.description || 'Google media preview'} /> : <p role="status">{isVideoMedia(selected) ? 'Google provided no accessible video preview image.' : 'Preview unavailable.'}</p>}{isVideoMedia(selected) && <p className="detail-text">Google provided a preview image. Playback is unavailable in this app because no playable video URL was provided.</p>}<p>{label(selected.category)} · {selected.mediaFormat}</p>{selected.attribution?.profileName && <p>By {selected.attribution.profileName}</p>}</PostConfirmation>}
    {confirmation && <PostConfirmation title={confirmation.type === 'upload' ? 'Upload this photo to Google?' : confirmation.type === 'delete' ? 'Delete this business media?' : 'Change this media category?'} action="Confirm" pending={busy} onConfirm={perform} onCancel={() => setConfirmation(null)}><p>{target.location.name || target.location.id}</p><p>{confirmation.type === 'upload' ? `${file?.name} · ${label(category)}` : confirmation.type === 'update' ? label(confirmation.category) : 'Google will remove this business media item.'}</p></PostConfirmation>}
  </div>;
}
export default function PhotosPage() {
  const { connection, selectedConnectionId } = useGoogle();
  const [target, setTarget] = useState({ business: null, account: null, location: null });
  return <><PageHeading title="Photos" description="Manage media for your Google Business Profile." /><section className="card form-card review-location"><div className="connection-main"><span className="tinted-icon tint-violet"><Store size={19} /></span><div className="section-intro"><h2>Photo location</h2><p>Choose your business and Google location.</p></div></div><PostTargetFields target={target} onChange={setTarget} /></section>{targetComplete(target) && connection?.connected ? <Gallery key={[target.business.id, target.account.id, target.location.id, selectedConnectionId].join('/')} target={target} selectedConnectionId={selectedConnectionId} /> : <section className="card"><EmptyState icon={ImageIcon} title="Choose a Google location" description="Your Google media will appear here." /></section>}</>;
}
