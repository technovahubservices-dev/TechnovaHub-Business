import { useCallback, useEffect, useMemo, useState } from 'react';
import { ImagePlus, RefreshCw } from 'lucide-react';
import { Notice } from './ui';
import { apiMessage, googlePostAutomationApi } from '../services/api';
import { googleId } from '../services/googlePosts';

export default function GooglePostMediaLibrary({ workspaceId, target, selectedConnectionId }) {
  const accountId = googleId(target?.account);
  const locationId = googleId(target?.location);
  const scope = useMemo(() => ({ businessId: workspaceId, connectionId: selectedConnectionId, accountId, locationId }), [workspaceId, selectedConnectionId, accountId, locationId]);
  const complete = Boolean(scope.businessId && scope.connectionId && scope.accountId && scope.locationId);
  const [state, setState] = useState({ loading: false, uploading: false, error: '', message: '', data: null, progress: 0 });
  const load = useCallback(async () => { if (!complete) return; setState((s) => ({ ...s, loading: true, error: '' })); try { const data = await googlePostAutomationApi.media(scope); setState((s) => ({ ...s, loading: false, data })); } catch (error) { setState((s) => ({ ...s, loading: false, error: apiMessage(error, 'Unable to load the media library.') })); } }, [complete, scope]);
  useEffect(() => { void load(); }, [load]);
  async function upload(event) { const files = [...event.target.files]; event.target.value = ''; if (files.length < 10) { setState((s) => ({ ...s, error: 'Upload at least 10 images for a new batch.' })); return; } setState((s) => ({ ...s, uploading: true, error: '', message: '', progress: 0 })); try { await googlePostAutomationApi.uploadMedia(scope, files, (progress) => setState((s) => ({ ...s, progress: progress.total ? Math.round(progress.loaded / progress.total * 100) : 0 }))); await load(); setState((s) => ({ ...s, uploading: false, message: `${files.length} images uploaded to the workspace media library.` })); } catch (error) { setState((s) => ({ ...s, uploading: false, error: apiMessage(error, 'Unable to upload the media batch.') })); } }
  if (!complete) return null;
  const data = state.data ?? { counts: { available: 0, consumed: 0, total: 0 }, media: [] };
  return <section className="post-media-library" aria-label="Google Post media library"><div className="post-automation-heading"><div className="section-intro"><h3>Image rotation library</h3><p>Internal Google Drive media. A batch of at least 10 images is required before image-based automation can run.</p></div><button type="button" className="button button-quiet button-small" onClick={() => void load()} disabled={state.loading}><RefreshCw size={15} /> Refresh</button></div>{state.error && <Notice tone="error">{state.error}</Notice>}{state.message && <Notice tone="success">{state.message}</Notice>}<div className="post-scheduler-grid"><div><strong>{data.counts.available}</strong><span>Available</span></div><div><strong>{data.counts.consumed}</strong><span>Published/consumed</span></div><div><strong>{data.counts.total}</strong><span>Total history</span></div></div><label className="button button-secondary post-media-upload"><ImagePlus size={16} /> {state.uploading ? `Uploading ${state.progress}%` : 'Upload a new batch'}<input type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={upload} disabled={state.uploading} hidden /></label>{data.counts.available === 0 && data.counts.total > 0 && <Notice tone="warning">The current batch is exhausted. Upload another batch of at least 10 images to resume image-based automation.</Notice>}</section>;
}
