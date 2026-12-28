import { useCallback, useEffect, useMemo, useState } from 'react';
import { Image, RefreshCw, X } from 'lucide-react';
import { Notice } from './ui';
import { apiMessage, googlePostAutomationApi } from '../services/api';
import { MediaThumbnail } from './GooglePostMediaLibrary';

export default function GooglePostMediaPicker({ workspaceId, value, onChange, disabled = false }) {
  const [state, setState] = useState({ loading: false, error: '', media: [] });
  const load = useCallback(async () => {
    if (!workspaceId) { setState({ loading: false, error: '', media: [] }); return; }
    setState((current) => ({ ...current, loading: true, error: '' }));
    try {
      const result = await googlePostAutomationApi.availableMedia(workspaceId);
      const media = (result.media ?? []).filter((item) => item.status === 'AVAILABLE');
      setState({ loading: false, error: '', media });
    } catch (error) {
      setState((current) => ({ ...current, loading: false, error: apiMessage(error, 'Unable to load approved Drive images.') }));
    }
  }, [workspaceId]);
  useEffect(() => { void load(); }, [load]);
  const selected = useMemo(() => state.media.find((item) => String(item._id) === String(value)), [state.media, value]);
  useEffect(() => { if (value && state.media.length > 0 && !selected) onChange(''); }, [onChange, selected, state.media.length, value]);
  return <fieldset className="post-media-picker" disabled={disabled} aria-label="Select an approved Google Drive image">
    <legend><Image size={15} /> Approved Drive image <small>(optional)</small></legend>
    <p className="detail-text">Only approved AVAILABLE images can be attached to this one-time post.</p>
    {state.error && <Notice tone="error" action={<button type="button" className="button button-quiet button-small" onClick={() => void load()}><RefreshCw size={14} /> Retry</button>}>{state.error}</Notice>}
    {state.loading && <p className="detail-text">Loading approved images…</p>}
    {!state.loading && !state.error && state.media.length === 0 && <p className="post-media-empty">No approved Drive images are available. You can schedule this post without an image.</p>}
    {state.media.length > 0 && <div className="post-media-picker-grid" role="radiogroup" aria-label="Available Drive images">{state.media.map((media) => <button type="button" className={`post-media-picker-option${String(media._id) === String(value) ? ' is-selected' : ''}`} key={media._id} role="radio" aria-checked={String(media._id) === String(value)} onClick={() => onChange(String(media._id))}><MediaThumbnail key={`thumbnail-${media._id}`} media={media} /><span>{media.filename || 'Uploaded image'}</span></button>)}</div>}
    {selected && <div className="post-media-picker-selected"><MediaThumbnail key={`selected-${selected._id}`} media={selected} /><div><strong>Selected image</strong><span>{selected.filename || 'Uploaded image'}</span></div><button type="button" className="button button-quiet button-small" onClick={() => onChange('')} aria-label="Remove selected Drive image"><X size={15} /> Remove</button></div>}
  </fieldset>;
}
