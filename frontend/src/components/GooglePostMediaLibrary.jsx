import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ImagePlus, RefreshCw, X } from 'lucide-react';
import { Notice } from './ui';
import { apiMessage, googlePostAutomationApi } from '../services/api';
import { googleId } from '../services/googlePosts';
import { nextMediaPreviewVariant, previewErrorDetails } from '../utils/mediaPreview';
import { createObjectUrlTracker } from '../utils/objectUrlTracker';

export function MediaThumbnail({ media }) {
  const [source, setSource] = useState('');
  const [failed, setFailed] = useState(false);
  const sourceRef = useRef('');
  const variantRef = useRef('thumbnail');
  const generationRef = useRef(0);
  const loaderRef = useRef(null);
  const objectUrlsRef = useRef(null);
  if (objectUrlsRef.current == null) objectUrlsRef.current = createObjectUrlTracker();

  const replaceSource = useCallback((nextSource) => {
    if (sourceRef.current && sourceRef.current !== nextSource) objectUrlsRef.current.revoke(sourceRef.current);
    sourceRef.current = nextSource || '';
    setSource(nextSource || '');
  }, []);

  useEffect(() => {
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    const controller = new AbortController();
    const context = { controller, disposed: false, attempted: new Set() };
    const isCurrent = () => !context.disposed && generationRef.current === generation;
    const isCancelled = (error) => context.controller.signal.aborted || error?.code === 'ERR_CANCELED' || error?.name === 'CanceledError';

    async function loadPreview(previewVariant) {
      if (context.attempted.has(previewVariant)) return;
      context.attempted.add(previewVariant);
      // Deferring the first call lets React StrictMode clean up its probe
      // effect before an unnecessary request is started.
      await Promise.resolve();
      if (!isCurrent()) return;
      try {
        const { data } = await googlePostAutomationApi.mediaPreview(media._id, previewVariant, controller.signal);
        if (!data?.type?.startsWith('image/')) throw Object.assign(new Error('The preview response was not an image.'), { code: 'preview_content_type_invalid' });
        if (!isCurrent()) return;
        const objectUrl = objectUrlsRef.current.track(data);
        if (!isCurrent()) {
          objectUrlsRef.current.revoke(objectUrl);
          return;
        }
        variantRef.current = previewVariant;
        replaceSource(objectUrl);
        setFailed(false);
      } catch (error) {
        if (!isCurrent() || isCancelled(error)) return;
        const next = nextMediaPreviewVariant(previewVariant);
        if (next) {
          console.warn('Google Drive image preview attempt failed; trying fallback', {
            mediaId: String(media?._id || ''),
            filename: media?.filename,
            variant: previewVariant,
            ...previewErrorDetails(error),
          });
          return loadPreview(next);
        }
        console.warn('Google Drive image preview failed', {
          mediaId: String(media?._id || ''),
          filename: media?.filename,
          variant: previewVariant,
          ...previewErrorDetails(error),
        });
        setFailed(true);
      }
    }
    if (media?._id) void loadPreview('thumbnail');
    loaderRef.current = { generation, loadPreview };
    return () => {
      context.disposed = true;
      controller.abort();
      if (loaderRef.current?.generation === generation) loaderRef.current = null;
      objectUrlsRef.current.revokeAll();
      sourceRef.current = '';
      setSource('');
      setFailed(false);
      variantRef.current = 'thumbnail';
    };
  }, [media?._id, media?.filename, replaceSource]);

  function onImageError() {
    const loader = loaderRef.current;
    if (!loader || loader.generation !== generationRef.current) return;
    if (variantRef.current === 'thumbnail') {
      replaceSource('');
      variantRef.current = 'full';
      setFailed(false);
      void loader.loadPreview('full');
      return;
    }
    replaceSource('');
    console.warn('Google Drive image preview could not be decoded by the browser', {
      mediaId: String(media?._id || ''),
      filename: media?.filename,
      variant: variantRef.current,
    });
    setFailed(true);
  }
  if (source && !failed) return <img className="post-media-thumbnail" src={source} alt={media.filename || 'Uploaded media'} onError={onImageError} />;
  return <div className="post-media-thumbnail post-media-thumbnail-empty" aria-label="Preview unavailable">{failed || !media?._id ? 'Preview unavailable' : 'Loading…'}</div>;
}

function mediaDate(media) {
  const value = media.uploadedAt || media.createdAt;
  if (!value) return 'Upload date unavailable';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Upload date unavailable' : date.toLocaleDateString(undefined, { dateStyle: 'medium' });
}

export default function GooglePostMediaLibrary({ workspaceId, target, selectedConnectionId, workspaceRole }) {
  const accountId = googleId(target?.account);
  const locationId = googleId(target?.location);
  const scope = useMemo(() => ({ businessId: workspaceId, connectionId: selectedConnectionId, accountId, locationId }), [workspaceId, selectedConnectionId, accountId, locationId]);
  const uploadReady = Boolean(scope.businessId && scope.connectionId && scope.accountId && scope.locationId);
  const [state, setState] = useState({ loading: false, uploading: false, reviewBusy: '', error: '', message: '', data: null, progress: 0 });
  const canReview = ['business_owner', 'administrator'].includes(workspaceRole);
  const load = useCallback(async () => { if (!workspaceId) return; setState((s) => ({ ...s, loading: true, error: '' })); try { const data = await googlePostAutomationApi.mediaLibrary(workspaceId); setState((s) => ({ ...s, loading: false, data })); } catch (error) { setState((s) => ({ ...s, loading: false, error: apiMessage(error, 'Unable to load the media library.') })); } }, [workspaceId]);
  useEffect(() => { void load(); }, [load]);
  async function upload(event) { const files = [...event.target.files]; event.target.value = ''; if (!uploadReady) { setState((s) => ({ ...s, error: 'Select a connected Google location before uploading a batch.' })); return; } if (files.length < 10) { setState((s) => ({ ...s, error: 'Upload at least 10 images for a new batch.' })); return; } setState((s) => ({ ...s, uploading: true, error: '', message: '', progress: 0 })); try { await googlePostAutomationApi.uploadMedia(scope, files, (progress) => setState((s) => ({ ...s, progress: progress.total ? Math.round(progress.loaded / progress.total * 100) : 0 }))); await load(); setState((s) => ({ ...s, uploading: false, message: `${files.length} images uploaded to the workspace media library.` })); } catch (error) { setState((s) => ({ ...s, uploading: false, error: apiMessage(error, 'Unable to upload the media batch.') })); } }
  async function review(media, action) {
    const filename = media.filename || 'this image';
    if (action === 'approve' && !window.confirm(`Approve ${filename} for future Google Post use?`)) return;
    let reason = '';
    if (action === 'reject') {
      reason = window.prompt(`Optional rejection reason for ${filename}:`, '');
      if (reason === null) return;
      if (!window.confirm(`Reject ${filename}? Rejected media will never be selected for publication.`)) return;
    }
    setState((s) => ({ ...s, reviewBusy: `${action}:${media._id}`, error: '', message: '' }));
    try {
      const result = action === 'approve'
        ? await googlePostAutomationApi.approveMedia(media._id)
        : await googlePostAutomationApi.rejectMedia(media._id, reason);
      const updated = result.media;
      setState((s) => ({ ...s, reviewBusy: '', data: s.data ? { ...s.data, media: s.data.media.map((item) => item._id === updated?._id ? updated : item) } : s.data, message: action === 'approve' ? `${filename} is now available for future Google Posts.` : `${filename} was rejected.` }));
      await load();
    } catch (error) {
      setState((s) => ({ ...s, reviewBusy: '', error: apiMessage(error, `Unable to ${action} this media.`) }));
    }
  }
  if (!workspaceId) return <section className="post-media-library" aria-label="Google Drive Media Library"><div className="section-intro"><h3>Google Drive Media Library</h3><p>Select a workspace to view workspace images.</p></div></section>;
  const data = state.data ?? { counts: { available: 0, pendingReview: 0, rejected: 0, consumed: 0, total: 0 }, media: [] };
  return <section className="post-media-library" aria-label="Google Drive Media Library"><div className="post-automation-heading"><div className="section-intro"><h3>Google Drive Media Library</h3><p>Internal Google Drive media. New GMBOT images stay pending until an authorized workspace reviewer approves them.</p></div><button type="button" className="button button-quiet button-small" onClick={() => void load()} disabled={state.loading}><RefreshCw size={15} /> Refresh</button></div>{state.error && <Notice tone="error">{state.error}</Notice>}{state.message && <Notice tone="success">{state.message}</Notice>}<div className="post-scheduler-grid"><div><strong>{data.counts.pendingReview ?? 0}</strong><span>Pending review</span></div><div><strong>{data.counts.available}</strong><span>Available</span></div><div><strong>{data.counts.rejected ?? 0}</strong><span>Rejected</span></div><div><strong>{data.counts.consumed}</strong><span>Published/consumed</span></div><div><strong>{data.counts.total}</strong><span>Total history</span></div></div>{data.media.length > 0 ? <ul className="post-media-list" aria-label="Uploaded images">{data.media.map((item) => <li className="post-media-item" key={item._id || item.driveFileId}><MediaThumbnail key={`thumbnail-${item._id || item.driveFileId}`} media={item} /><div className="post-media-details"><span className="post-media-filename">{item.filename || 'Uploaded image'}</span><span className="post-media-date">{mediaDate(item)}</span><span className={`post-media-status post-media-status-${String(item.status || '').toLowerCase()}`}>{item.status || 'UNKNOWN'}</span></div>{item.status === 'PENDING_REVIEW' && canReview && <div className="post-media-actions"><button type="button" className="button button-primary button-small" disabled={state.reviewBusy === `approve:${item._id}` || Boolean(state.reviewBusy)} onClick={() => void review(item, 'approve')}><Check size={15} /> {state.reviewBusy === `approve:${item._id}` ? 'Approving…' : 'Approve'}</button><button type="button" className="button button-secondary button-small" disabled={state.reviewBusy === `reject:${item._id}` || Boolean(state.reviewBusy)} onClick={() => void review(item, 'reject')}><X size={15} /> {state.reviewBusy === `reject:${item._id}` ? 'Rejecting…' : 'Reject'}</button></div>}</li>)}</ul> : <p className="post-media-empty">No images uploaded yet. Upload a batch of at least 10 images to start image rotation.</p>}{data.media.some((item) => item.status === 'PENDING_REVIEW') && !canReview && <Notice tone="warning">Only a workspace owner or administrator can approve or reject pending media.</Notice>}{uploadReady ? <label className="button button-secondary post-media-upload"><ImagePlus size={16} /> {state.uploading ? `Uploading ${state.progress}%` : 'Upload a new batch'}<input type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={upload} disabled={state.uploading} hidden /></label> : <p className="detail-text">Select a connected Google location to upload a new batch.</p>}{data.counts.available === 0 && data.counts.total > 0 && <Notice tone="warning">No approved images are currently available for image-based automation.</Notice>}</section>;
}
