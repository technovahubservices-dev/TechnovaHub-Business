import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, CalendarClock, ImagePlus, X } from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import { useDrafts, useGoogle } from '../hooks/contexts';
import { apiMessage, googlePostAutomationApi, instagramApi, mediaApi } from '../services/api';
import { googleId, googlePosts, postActions, postTypes, targetComplete } from '../services/googlePosts';
import PostConfirmation from './PostConfirmation';
import PostTargetFields from './PostTargetFields';
import { Badge, Field, Notice, PageHeading } from './ui';

const imageTypes = ['image/jpeg', 'image/png', 'image/webp'];
const legacyActions = { 'Learn more': 'LEARN_MORE', Book: 'BOOK', 'Order online': 'ORDER', Buy: 'SHOP', 'Sign up': 'SIGN_UP', 'Call now': 'CALL' };

function asLocalInput(value) {
  if (!value) return '';
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function initialize(draft, post, day) {
  const event = post?.event ?? draft?.event;
  const cta = post?.callToAction ?? draft?.callToAction;
  const offer = post?.offer ?? draft?.offer;
  return {
    title: draft?.title ?? '', content: post?.summary ?? draft?.content ?? '',
    topicType: post?.topicType ?? draft?.topicType ?? 'STANDARD',
    media: (post?.media ?? draft?.media ?? []).join('\n'), image: draft?.image ?? '',
    action: cta?.actionType ?? legacyActions[draft?.cta] ?? '', actionUrl: cta?.url ?? '',
    eventTitle: event?.title ?? '', start: event?.start ?? '', end: event?.end ?? '',
    allDay: Boolean(event?.start && event.start.length === 10), couponCode: offer?.couponCode ?? '',
    redeemOnlineUrl: offer?.redeemOnlineUrl ?? '', termsConditions: offer?.termsConditions ?? '',
    planned: asLocalInput(draft?.scheduledAt) || (day ? `${day}T09:00` : ''),
    alsoPublishToInstagram: Boolean(draft?.instagramCrossPublish?.enabled),
    instagramConnectionId: draft?.instagramCrossPublish?.connection ? String(draft.instagramCrossPublish.connection) : '',
    instagramMediaAssetId: draft?.instagramCrossPublish?.mediaAsset ? String(draft.instagramCrossPublish.mediaAsset) : '',
    instagramIdempotencyKey: '',
  };
}

function imageUrl(value) {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password; }
  catch { return false; }
}

export default function GooglePostComposer({ draft, post, day, target, setTarget, onSaved, onClose }) {
  const { save, remove } = useDrafts();
  const { connection, retry: retryConnection, selectedConnectionId } = useGoogle();
  const navigate = useNavigate();
  const [form, setForm] = useState(() => initialize(draft, post, day));
  const [mediaChanged, setMediaChanged] = useState(false);
  const [confirmation, setConfirmation] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState('');
  const [reading, setReading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadedImageUrl, setUploadedImageUrl] = useState('');
  const [uploadedMediaId, setUploadedMediaId] = useState('');
  const [uploadedMediaMimeType, setUploadedMediaMimeType] = useState('');
  const [instagramState, setInstagramState] = useState({ loading: !post, error: '', connections: [] });
  const uploadSequence = useRef(0);
  const previewUrls = useRef(new Set());
  const [linked, setLinked] = useState('');
  const [unconfirmed, setUnconfirmed] = useState(false);
  const complete = targetComplete(target);
  const targetId = complete ? `${target.business.id}/${target.account.id}/${target.location.id}` : '';
  const media = form.media.split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
  const preview = uploadedImageUrl || form.image || media.find(imageUrl) || '';
  const isOffer = form.topicType === 'OFFER';
  const hasEvent = form.topicType !== 'STANDARD';
  const instagramConnections = instagramState.connections.filter((item) => item.status === 'CONNECTED');
  const selectedInstagramConnection = instagramConnections.find((item) => item.connectionId === form.instagramConnectionId) || instagramConnections[0];

  useEffect(() => () => {
    previewUrls.current.forEach((url) => URL.revokeObjectURL(url));
    previewUrls.current.clear();
  }, []);

  useEffect(() => {
    if (post) return undefined;
    let active = true;
    instagramApi.status().then((value) => {
      if (!active) return;
      const connections = Array.isArray(value?.connections) ? value.connections : [];
      setInstagramState({ loading: false, error: '', connections });
      const first = connections.find((item) => item.status === 'CONNECTED');
      if (first) setForm((current) => current.instagramConnectionId ? current : ({ ...current, instagramConnectionId: first.connectionId }));
    }).catch((failure) => { if (active) setInstagramState({ loading: false, error: apiMessage(failure, 'Unable to load Instagram connection status.'), connections: [] }); });
    return () => { active = false; };
  }, [post]);

  function change(field) {
    return (event) => setForm((current) => ({ ...current, [field]: event.target.value }));
  }

  function toggleAllDay() {
    setForm((current) => ({ ...current, allDay: !current.allDay,
      start: current.allDay || !current.start ? current.start && `${current.start}T09:00` : current.start.slice(0, 10),
      end: current.allDay || !current.end ? current.end && `${current.end}T17:00` : current.end.slice(0, 10),
    }));
  }

  function contentValues() {
    return {
      topicType: form.topicType, summary: form.content, media,
      ...(hasEvent && { event: { title: form.eventTitle, start: form.start, end: form.end } }),
      ...(isOffer ? { offer: { couponCode: form.couponCode, redeemOnlineUrl: form.redeemOnlineUrl, termsConditions: form.termsConditions } }
        : { callToAction: form.action ? { actionType: form.action, ...(form.action !== 'CALL' && { url: form.actionUrl }) } : null }),
    };
  }

  function instagramCrossValues() {
    return form.alsoPublishToInstagram ? {
      alsoPublishToInstagram: true,
      instagramConnectionId: form.instagramConnectionId || selectedInstagramConnection?.connectionId || '',
      instagramMediaAssetId: uploadedMediaId || form.instagramMediaAssetId || '',
      instagramIdempotencyKey: form.instagramIdempotencyKey || undefined,
    } : {};
  }

  function instagramCrossError() {
    if (!form.alsoPublishToInstagram) return '';
    if (instagramState.loading) return 'Wait for Instagram connection status to load.';
    if (instagramState.error || !selectedInstagramConnection) return 'Connect an Instagram account before cross-publishing.';
    if (!selectedConnectionId || !connection?.connected) return 'Connect or select Google Drive before cross-publishing.';
    if (!(uploadedMediaId || form.instagramMediaAssetId)) return 'Upload a JPEG image to Google Drive before cross-publishing.';
    if (uploadedMediaMimeType && uploadedMediaMimeType !== 'image/jpeg') return 'Instagram cross-publishing requires a JPEG image no larger than 5 MB.';
    return '';
  }

  function chooseImage(event) {
    setError(null);
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    if (!imageTypes.includes(file.type) || file.size > 5 * 1024 * 1024) {
      setError({ text: 'Choose a JPG, PNG or WebP image no larger than 5 MB.' });
      return;
    }
    if (form.alsoPublishToInstagram && file.type !== 'image/jpeg') {
      setError({ text: 'Instagram cross-publishing requires a JPEG image no larger than 5 MB.' });
      return;
    }
    const sequence = ++uploadSequence.current;
    if (form.image?.startsWith('blob:')) URL.revokeObjectURL(form.image);
    const previousUploadedUrl = uploadedImageUrl;
    const previousUploadedId = uploadedMediaId;
    if (previousUploadedId) mediaApi.remove(previousUploadedId).catch(() => {});
    if (previousUploadedUrl) setForm((current) => ({ ...current, media: current.media.split(/\r?\n/).filter((value) => value.trim() !== previousUploadedUrl).join('\n') }));
    setUploadedImageUrl(''); setUploadedMediaId(''); setUploadedMediaMimeType(''); setForm((current) => ({ ...current, instagramMediaAssetId: '' }));
    const previewUrl = URL.createObjectURL(file);
    previewUrls.current.add(previewUrl);
    setForm((current) => ({ ...current, image: previewUrl }));
    setUploading(true);
    setUploadProgress(0);
    setReading(true);
    if (!complete || !selectedConnectionId) { setForm((current) => ({ ...current, image: '' })); URL.revokeObjectURL(previewUrl); setError({ text: 'Select a connected Google location before uploading an image.' }); setUploading(false); setReading(false); return; }
    mediaApi.upload(file, (progress) => { if (uploadSequence.current === sequence && progress.total) setUploadProgress(Math.round(progress.loaded * 100 / progress.total)); }, { businessId: target.business.id, connectionId: selectedConnectionId, accountId: target.account.id, locationId: target.location.id })
      .then(({ media: uploadedMedia }) => { if (uploadSequence.current !== sequence) return; URL.revokeObjectURL(previewUrl); previewUrls.current.delete(previewUrl); setUploadedImageUrl(uploadedMedia.url); setUploadedMediaId(uploadedMedia._id || uploadedMedia.id || ''); setUploadedMediaMimeType(uploadedMedia.mimeType || file.type); setForm((current) => ({ ...current, media: [current.media, uploadedMedia.url].filter(Boolean).join('\n'), image: '', instagramMediaAssetId: uploadedMedia._id || uploadedMedia.id || '' })); setError(null); })
      .catch((failure) => { if (uploadSequence.current === sequence) { setForm((current) => ({ ...current, image: '' })); setError({ text: apiMessage(failure, 'Unable to upload the image.') }); } })
      .finally(() => { if (uploadSequence.current === sequence) { setUploading(false); setReading(false); setUploadProgress(0); } });
  }

  function removeSelectedImage() {
    ++uploadSequence.current;
    const blobPreview = form.image?.startsWith('blob:') ? form.image : '';
    const urlToRemove = uploadedImageUrl || (!blobPreview ? media.find(imageUrl) : '');
    if (blobPreview) {
      URL.revokeObjectURL(blobPreview);
      previewUrls.current.delete(blobPreview);
    }
    if (uploadedMediaId) mediaApi.remove(uploadedMediaId).catch(() => {});
    setUploadedImageUrl(''); setUploadedMediaId(''); setUploadedMediaMimeType('');
    setUploading(false);
    setReading(false);
    setUploadProgress(0);
    setForm((current) => ({ ...current, image: '', instagramMediaAssetId: '', media: urlToRemove ? current.media.split(/\r?\n/).filter((value) => value.trim() !== urlToRemove).join('\n') : current.media }));
  }

  async function saveDraft(planned) {
    setError(null);
    const title = form.title.trim() || form.eventTitle.trim() || form.content.trim().slice(0, 65);
    if (!title) { setError({ text: 'Add a draft title, event title, or description.' }); return; }
    const date = new Date(form.planned);
    if (planned && !Number.isFinite(date.getTime())) { setError({ text: 'Choose a date and time for your local plan.' }); return; }
    try {
      const values = { title, content: form.content, topicType: form.topicType, media, ...(uploadedMediaId ? { mediaAssetId: uploadedMediaId } : {}), suggestedCta: form.action || null, scheduledAt: planned ? date.toISOString() : null, scheduledTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
      if (draft?._id) await googlePostAutomationApi.updateDraft(draft._id, values);
      else await save({ ...contentValues(), id: draft?.id, title, content: form.content, image: imageUrl(form.image) ? form.image : '', scheduledAt: planned ? date.toISOString() : null });
      navigate(planned ? '/posts?view=planned' : '/posts');
    } catch { setError({ text: 'Unable to save the workspace draft. Please try again.' }); }
  }

  async function link() {
    setBusy('link');
    setError(null);
    try { await googlePosts.link(target); setLinked(targetId); }
    catch (failure) { setError({ text: apiMessage(failure, 'Unable to link this location.'), code: failure.response?.data?.code }); }
    finally { setBusy(''); }
  }

  function review() {
    setError(null);
    const fail = (text) => setError({ text });
    if (!complete || !connection?.connected) return fail('Select a business, Google account, and location.');
    if ((!post || mediaChanged) && (media.length > 10 || media.some((value) => !imageUrl(value)))) return fail('Enter up to 10 public HTTPS image URLs, one per line.');
    if (uploading) return fail('Wait for the image upload to finish before publishing.');
    if (!post && form.planned) {
      const plannedAt = new Date(form.planned);
      if (Number.isFinite(plannedAt.getTime()) && plannedAt > new Date()) return fail('This post has a future date. Use “Schedule for publishing” instead of immediate publish.');
    }
    if (form.image && !media.length) return fail('Upload the selected image or remove it before publishing.');
    const crossError = instagramCrossError();
    if (crossError) return fail(crossError);
    if (!hasEvent && !form.content.trim() && !media.length) return fail('Add a description or image to the update.');
    if (hasEvent && (!form.eventTitle.trim() || !form.start || !form.end)) return fail('Enter the event or offer title and its start and end dates.');
    if (!isOffer && form.action && form.action !== 'CALL' && !form.actionUrl.trim()) return fail('Enter a URL for this call to action.');
    const values = { ...contentValues(), ...instagramCrossValues() };
    if (post && !mediaChanged) delete values.media;
    setConfirmation({ values, target });
  }

  async function scheduleForPublishing() {
    setError(null);
    if (post) return setError({ text: 'Edit the existing Google post directly; scheduled editing is not supported.' });
    if (!complete || !connection?.connected || !selectedConnectionId) return setError({ text: 'Select a connected business, Google account, and location.' });
    if (uploading) return setError({ text: 'Wait for the image upload to finish before scheduling.' });
    const plannedAt = new Date(form.planned);
    if (!form.planned || !Number.isFinite(plannedAt.getTime()) || plannedAt <= new Date()) return setError({ text: 'Choose a future date and time for publishing.' });
    const crossError = instagramCrossError();
    if (crossError) return setError({ text: crossError, code: 'instagram_cross_publish_invalid' });
    if (media.length > 10 || media.some((value) => !imageUrl(value))) return setError({ text: 'Enter up to 10 public HTTPS image URLs, one per line.' });
    if (!hasEvent && !form.content.trim() && !media.length) return setError({ text: 'Add a description or image before scheduling.' });
    if (hasEvent && (!form.eventTitle.trim() || !form.start || !form.end)) return setError({ text: 'Enter the event or offer title and its start and end dates.' });
    if (!isOffer && form.action && form.action !== 'CALL' && !form.actionUrl.trim()) return setError({ text: 'Enter a URL for this call to action.' });
    const title = form.title.trim() || form.eventTitle.trim() || form.content.trim().slice(0, 65);
    if (!title) return setError({ text: 'Add a draft title, event title, or description.' });
    setBusy('schedule');
    try {
      const { settings } = await googlePostAutomationApi.settings({ businessId: target.business.id, connectionId: selectedConnectionId, accountId: target.account.id, locationId: target.location.id });
      const consentAt = settings?.consentAcceptedAt ? new Date(settings.consentAcceptedAt) : null;
      if (settings?.automaticPostsEnabled !== true || settings?.postMode !== 'AUTOMATIC' || settings?.consentStatus !== 'GRANTED' || settings?.consentVersion !== 'v1' || !consentAt || !Number.isFinite(consentAt.getTime()) || consentAt > new Date() || settings?.consentRevokedAt) throw Object.assign(new Error('Enable Automatic Publishing and record valid consent before scheduling a Google post.'), { response: { data: { code: 'automatic_consent_required' } } });
      const accountId = googleId(target.account);
      const locationId = googleId(target.location);
      const payload = { businessId: target.business.id, connectionId: selectedConnectionId, accountId, locationId, title, content: form.content, topicType: form.topicType, media, suggestedCta: form.action || null, ...instagramCrossValues(), callToAction: form.action ? { actionType: form.action, ...(form.action !== 'CALL' ? { url: form.actionUrl } : {}) } : null, ...(hasEvent ? { event: { title: form.eventTitle, start: form.start, end: form.end } } : {}), ...(isOffer ? { offer: { couponCode: form.couponCode, redeemOnlineUrl: form.redeemOnlineUrl, termsConditions: form.termsConditions } } : {}), scheduledAt: form.planned, scheduledTimezone: 'Asia/Kolkata' };
      const created = draft?._id
        ? await googlePostAutomationApi.updateDraft(draft._id, payload)
        : await googlePostAutomationApi.createDraft(payload);
      const serverDraft = created.draft;
      await googlePostAutomationApi.approveDraft(serverDraft._id, payload);
      const scheduled = await googlePostAutomationApi.schedule(serverDraft._id, { ...payload, scheduledAt: new Date(serverDraft.scheduledAt).toISOString() });
      if (scheduled.manualAuthorizationRequired) throw Object.assign(new Error('Automatic Publishing with valid consent is required for scheduled Google posts.'), { response: { data: { code: 'automatic_consent_required' } } });
      onSaved({ state: 'SCHEDULED', operation: scheduled.operation }, true, scheduled.instagramPublication);
    } catch (failure) {
      setError({ text: apiMessage(failure, 'Unable to schedule this Google post.') });
    } finally { setBusy(''); }
  }

  async function publish() {
    if (!confirmation || busy) return;
    setBusy('publish');
    setError(null);
    const values = { ...confirmation.values, confirmed: true };
    try {
      const result = post
        ? { post: await googlePosts.update(confirmation.target, post.id, values, selectedConnectionId) }
        : form.alsoPublishToInstagram
          ? await googlePosts.createResult(confirmation.target, values, selectedConnectionId)
          : { post: await googlePosts.create(confirmation.target, values, selectedConnectionId) };
      const saved = result.post;
      let draftKept = Boolean(draft && saved.state === 'REJECTED');
      if (draft && !draftKept) {
        try { remove(draft.id); } catch { draftKept = true; }
      }
      onSaved(saved, draftKept, result.instagramPublication);
    } catch (failure) {
      const code = failure.response?.data?.code;
      const uncertain = code === 'mutation_unconfirmed' || !failure.response;
      setUnconfirmed(uncertain);
      const instagramPublication = failure.response?.data?.instagramPublication;
      setError({ text: instagramPublication
        ? `Google failed, but Instagram remains ${String(instagramPublication.status || 'queued').toLowerCase()} independently.`
        : uncertain ? 'Google did not confirm the change. Check the Google posts list before retrying.' : apiMessage(failure, 'Unable to save this Google post.'), code });
    } finally { setConfirmation(null); setBusy(''); }
  }

  const dateType = form.allDay ? 'date' : 'datetime-local';
  return <>
    <PageHeading title={post ? 'Edit Google post' : draft ? 'Edit draft' : 'Create post'} description="Write a draft or publish an update to the Google location you select.">
      {post || unconfirmed ? <button type="button" className="button button-secondary" onClick={onClose}><ArrowLeft size={16} /> Google posts</button> : <Link className="button button-secondary" to="/posts"><ArrowLeft size={16} /> Back to posts</Link>}
    </PageHeading>
    <div className="editor-grid">
      <form className="card form-card stack-form" onSubmit={(event) => event.preventDefault()}>
        {error && <Notice tone="error">{error.text}</Notice>}
        {error?.code === 'reauthorization_required' && <Link className="text-link" to="/business-profiles" onClick={retryConnection}>Reconnect Google</Link>}
        <fieldset className="stack-form post-fieldset" disabled={Boolean(busy)}>
          <div className="section-intro"><h2>Publishing destination</h2></div>
          {post ? <p className="detail-text">{target.business.name} · {target.account.name || target.account.id} · {target.location.name || target.location.id}</p> : <PostTargetFields target={target} onChange={setTarget} />}
          {!post && complete && target.business.isOwner && linked !== targetId && <button type="button" className="button button-secondary" onClick={link}>Link location to business</button>}
          {linked && linked === targetId && <Notice tone="success">Location linked to {target.business.name}.</Notice>}
          <Field id="post-type" label="Post type"><select id="post-type" value={form.topicType} onChange={change('topicType')} disabled={Boolean(post)}>{['STANDARD', 'EVENT', 'OFFER'].map((type) => <option key={type} value={type}>{postTypes[type]}</option>)}</select></Field>
          {!post && <Field id="post-title" label="Draft title (optional)" value={form.title} onChange={change('title')} placeholder="Private title for this draft" maxLength={100} />}
          <Field id="post-content" label="Description" hint="Use the Call action to show the verified phone number."><textarea id="post-content" rows={6} value={form.content} onChange={change('content')} maxLength={1500} /><span className="field-count">{form.content.length} / 1,500</span></Field>
          {hasEvent && <>
            <Field id="event-title" label={isOffer ? 'Offer title' : 'Event title'} value={form.eventTitle} onChange={change('eventTitle')} maxLength={200} />
            <label className="post-checkbox"><input type="checkbox" checked={form.allDay} onChange={toggleAllDay} /> All-day {isOffer ? 'offer' : 'event'}</label>
            <div className="field-row"><Field id="event-start" label="Starts" type={dateType} value={form.start} onChange={change('start')} /><Field id="event-end" label="Ends" type={dateType} value={form.end} onChange={change('end')} /></div>
            <p className="detail-text">Times use the Google location’s local time.</p>
          </>}
          {isOffer ? <>
            <Field id="coupon-code" label="Coupon code (optional)" value={form.couponCode} onChange={change('couponCode')} maxLength={200} />
            <Field id="redeem-url" label="Redemption link (optional)" type="url" value={form.redeemOnlineUrl} onChange={change('redeemOnlineUrl')} />
            <Field id="terms" label="Offer terms (optional)"><textarea id="terms" rows={3} value={form.termsConditions} onChange={change('termsConditions')} maxLength={1500} /></Field>
          </> : <>
            <Field id="post-action" label="Call to action"><select id="post-action" value={form.action} onChange={change('action')}><option value="">None</option>{Object.entries(postActions).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></Field>
            {form.action && form.action !== 'CALL' && <Field id="action-url" label="Button link" type="url" value={form.actionUrl} onChange={change('actionUrl')} />}
          </>}
          <Field id="media-urls" label="Public image URLs (optional)" hint="Enter one public HTTPS image URL per line."><textarea id="media-urls" rows={3} value={form.media} onChange={(event) => { change('media')(event); setMediaChanged(true); setUploadedMediaId(''); setUploadedMediaMimeType(''); setForm((current) => ({ ...current, instagramMediaAssetId: '' })); }} /></Field>
          {!post && <>
            <label className="post-checkbox"><input type="checkbox" checked={form.alsoPublishToInstagram} onChange={(event) => setForm((current) => ({ ...current, alsoPublishToInstagram: event.target.checked, instagramIdempotencyKey: event.target.checked ? (current.instagramIdempotencyKey || globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`) : '' }))} /> Also publish to Instagram</label>
            {form.alsoPublishToInstagram && <>
              {instagramConnections.length > 1 && <Field id="instagram-connection" label="Instagram account"><select id="instagram-connection" value={form.instagramConnectionId || selectedInstagramConnection?.connectionId || ''} onChange={change('instagramConnectionId')}><option value="">Select an Instagram account</option>{instagramConnections.map((item) => <option key={item.connectionId} value={item.connectionId}>@{item.instagramUsername || item.instagramAccountId || 'connected account'}</option>)}</select></Field>}
              <p className="detail-text">Cross-publishing uses the uploaded JPEG stored in the selected Google Drive connection. Google-only posts can still use PNG, WebP, or public image URLs.</p>
              {instagramState.error && <Notice tone="error">{instagramState.error} <Link className="text-link" to="/instagram">Manage Instagram</Link></Notice>}
              {!instagramState.loading && !instagramState.error && !selectedInstagramConnection && <Notice tone="warning">Connect Instagram before using cross-publishing. <Link className="text-link" to="/instagram">Manage Instagram</Link></Notice>}
            </>}
          </>}
          {!post && <>
          <label className="upload-control" htmlFor="post-image"><ImagePlus size={19} />{uploading ? `Uploading image… ${uploadProgress}%` : reading ? 'Reading image…' : 'Choose and upload an image'}<input id="post-image" type="file" accept={imageTypes.join(',')} onChange={chooseImage} disabled={reading || uploading} /></label>
          <Field id="post-date" label="Schedule date and time (Asia/Kolkata)" type="datetime-local" value={form.planned} onChange={change('planned')} />
          </>}
          <div className="button-row">
            <button className="button button-primary" type="button" onClick={review} disabled={reading || !complete || unconfirmed}>{post ? 'Review changes' : 'Review and publish'}</button>
            {!post && <><button className="button button-secondary" type="button" onClick={() => saveDraft(false)} disabled={reading || Boolean(busy)}>Save draft</button><button className="button button-primary" type="button" onClick={scheduleForPublishing} disabled={reading || Boolean(busy)}><CalendarClock size={17} /> Schedule for publishing</button><button className="button button-quiet" type="button" onClick={() => saveDraft(true)} disabled={reading || Boolean(busy)}><CalendarClock size={17} /> Plan locally</button></>}
            {unconfirmed && <button className="button button-secondary" type="button" onClick={onClose}>Check Google posts</button>}
          </div>
        </fieldset>
      </form>
      <section className="card form-card preview-card"><div className="inline-title"><h2>Post preview</h2><Badge tone="purple">{postTypes[form.topicType]}</Badge></div>
        {preview ? <div className="post-image"><img src={preview} alt="Selected post media" referrerPolicy="no-referrer" /><button type="button" className="icon-button" aria-label="Remove selected image" onClick={removeSelectedImage}><X size={17} /></button></div> : <div className="image-placeholder"><ImagePlus size={24} /><span>Image preview</span></div>}
        {hasEvent && <h3>{form.eventTitle || (isOffer ? 'Offer title' : 'Event title')}</h3>}
        <p className="preview-text">{form.content || 'The post description will appear here.'}</p>
        {(isOffer || form.action) && <Badge tone="purple">{isOffer ? 'View offer' : postActions[form.action]}</Badge>}
        {!post && <p className="detail-text">Use Schedule for publishing for a queued Google post, or Plan locally for a workspace-only calendar note.</p>}
      </section>
    </div>
    {confirmation && <PostConfirmation title={post ? 'Confirm changes to Google post' : 'Publish this Google post?'} action={post ? 'Confirm changes' : 'Confirm publish'} pending={busy === 'publish'} onConfirm={publish} onCancel={() => setConfirmation(null)}>
      <p><strong>{confirmation.target.location.name || confirmation.target.location.id}</strong> · {confirmation.target.account.name || confirmation.target.account.id}</p>
      <p>{postTypes[form.topicType]}{form.eventTitle && hasEvent ? ` · ${form.eventTitle}` : ''}</p>
      {confirmation.values.summary && <p className="preview-text">{confirmation.values.summary}</p>}
      {confirmation.values.event && <p>{confirmation.values.event.start.replace('T', ' ')} to {confirmation.values.event.end.replace('T', ' ')} · location time</p>}
      {confirmation.values.callToAction && <p>{postActions[confirmation.values.callToAction.actionType]}{confirmation.values.callToAction.url ? ` · ${confirmation.values.callToAction.url}` : ''}</p>}
      {confirmation.values.offer && <>
        {confirmation.values.offer.couponCode && <p>Coupon {confirmation.values.offer.couponCode}</p>}
        {confirmation.values.offer.redeemOnlineUrl && <p>{confirmation.values.offer.redeemOnlineUrl}</p>}
        {confirmation.values.offer.termsConditions && <p>{confirmation.values.offer.termsConditions}</p>}
      </>}
      {confirmation.values.media?.length > 0 && <div className="post-confirm-images">{confirmation.values.media.map((source, index) => <img key={`${source}-${index}`} src={source} alt={`Post image ${index + 1}`} referrerPolicy="no-referrer" />)}</div>}
      {confirmation.values.alsoPublishToInstagram && <p>Also publish to Instagram: <strong>@{selectedInstagramConnection?.instagramUsername || 'connected account'}</strong></p>}
      <p>Google reviews posts before they appear on Search and Maps.</p>
    </PostConfirmation>}
  </>;
}
