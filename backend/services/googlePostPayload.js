const topics = new Set(['STANDARD', 'EVENT', 'OFFER']);
const actions = new Set(['BOOK', 'ORDER', 'SHOP', 'LEARN_MORE', 'SIGN_UP', 'CALL']);
const fields = new Set(['confirmed', 'topicType', 'summary', 'media', 'callToAction', 'event', 'offer']);
const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);

class PostValidationError extends Error {}

function text(value, maximum, label) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > maximum) throw new PostValidationError(`Enter ${label} using at most ${maximum} characters.`);
  return value.trim();
}

function url(value, protocols, label) {
  const parsed = typeof value === 'string' && value.length <= 2048 && URL.canParse(value) ? new URL(value) : null;
  if (!parsed || !protocols.includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new PostValidationError(`Enter a valid ${label}.`);
  }
  return parsed.href;
}

function mediaItems(images) {
  const seen = new Set();
  return images.map((image) => {
    const sourceUrl = url(image, ['https:'], 'public HTTPS image URL');
    if (seen.has(sourceUrl)) return null;
    seen.add(sourceUrl);
    return { mediaFormat: 'PHOTO', sourceUrl };
  }).filter(Boolean);
}

function dateTime(value) {
  const match = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(value);
  if (!match) throw new PostValidationError('Enter valid event start and end dates.');
  const [, y, m, d, h, min] = match;
  const date = { year: Number(y), month: Number(m), day: Number(d) };
  const stamp = Date.parse(`${y}-${m}-${d}T${h ?? '00'}:${min ?? '00'}:00Z`);
  if (!date.year || !Number.isFinite(stamp) || new Date(stamp).getUTCDate() !== date.day || Number(h) > 23) {
    throw new PostValidationError('Enter valid event start and end dates.');
  }
  return { date, stamp, time: h === undefined ? undefined : { hours: Number(h), minutes: Number(min) } };
}

function eventDetails(event) {
  if (!isObject(event)) throw new PostValidationError('An event title and dates are required for event and offer posts.');
  const title = text(event.title, 200, 'an event or offer title');
  if (!title) throw new PostValidationError('An event or offer title is required.');
  const start = dateTime(event.start);
  const end = dateTime(event.end);
  if (Boolean(start.time) !== Boolean(end.time) || end.stamp < start.stamp || (start.time && end.stamp === start.stamp)) {
    throw new PostValidationError('Enter an end date or time after the start, using the same date or time format.');
  }
  const schedule = { startDate: start.date, endDate: end.date };
  if (start.time) Object.assign(schedule, { startTime: start.time, endTime: end.time });
  return { title, schedule };
}

export function readPostPayload(body, editing = false) {
  try {
    if (!isObject(body) || body.confirmed !== true) throw new PostValidationError('Confirm this Google post action before continuing.');
    if (Object.keys(body).some((field) => !fields.has(field))) throw new PostValidationError('The post contains unsupported fields.');
    const { topicType } = body;
    if (!topics.has(topicType)) throw new PostValidationError('Choose a standard, event, or offer post.');

    const summary = text(body.summary, 1500, 'a description');
    const post = { summary };
    const mask = ['summary'];
    if (!editing) Object.assign(post, { topicType, languageCode: 'en' });

    if (body.media !== undefined) {
      if (!Array.isArray(body.media) || body.media.length > 10) throw new PostValidationError('Provide up to 10 public image URLs.');
      post.media = mediaItems(body.media);
      mask.push('media');
    }
    if (!editing && topicType === 'STANDARD' && !summary && !post.media?.length) {
      throw new PostValidationError('Add a description or image to the update.');
    }

    if (topicType !== 'STANDARD') {
      post.event = eventDetails(body.event);
      mask.push('event.title', 'event.schedule');
    }
    if (topicType === 'OFFER') {
      if (body.callToAction) throw new PostValidationError('Offer posts use Google’s offer action.');
      if (body.offer !== undefined && !isObject(body.offer)) throw new PostValidationError('Enter valid offer details.');
      const offer = body.offer ?? {};
      post.offer = {
        couponCode: text(offer.couponCode, 200, 'a coupon code'),
        termsConditions: text(offer.termsConditions, 1500, 'offer terms'),
        redeemOnlineUrl: offer.redeemOnlineUrl ? url(offer.redeemOnlineUrl, ['http:', 'https:'], 'redemption link') : '',
      };
      mask.push('offer');
    } else if (body.callToAction !== undefined) {
      const cta = body.callToAction;
      if (cta !== null) {
        if (!isObject(cta) || !actions.has(cta.actionType)) throw new PostValidationError('Choose a supported call to action.');
        post.callToAction = { actionType: cta.actionType };
        if (cta.actionType !== 'CALL') post.callToAction.url = url(cta.url, ['http:', 'https:'], 'call-to-action URL');
        else if (cta.url) throw new PostValidationError('Google uses the location’s verified phone number for the Call action.');
      }
      mask.push('callToAction');
    }
    return { post, topicType, updateMask: mask.join(',') };
  } catch (error) {
    if (error instanceof PostValidationError) return { error: error.message };
    throw error;
  }
}

// Scheduled drafts persist the editor's structured fields and are validated
// again immediately before publication, using the same Google contract as
// immediate publishing.
export function readStoredDraftPayload(draft) {
  return readPostPayload({
    confirmed: true,
    topicType: draft?.topicType,
    summary: draft?.content,
    media: draft?.media ?? [],
    ...(draft?.callToAction !== undefined ? { callToAction: draft.callToAction } : {}),
    ...(draft?.event !== undefined ? { event: draft.event } : {}),
    ...(draft?.offer !== undefined ? { offer: draft.offer } : {}),
  });
}

export function publicPost(data) {
  const { title, schedule } = data.event ?? {};
  const dateField = (date, time) => {
    if (!date?.year || !date.month || !date.day) return '';
    const pad = (number) => String(number).padStart(2, '0');
    const day = `${date.year}-${pad(date.month)}-${pad(date.day)}`;
    return time ? `${day}T${pad(time.hours ?? 0)}:${pad(time.minutes ?? 0)}` : day;
  };
  return {
    id: data.name.split('/').at(-1), summary: data.summary ?? '', topicType: data.topicType,
    state: data.state ?? 'LOCAL_POST_STATE_UNSPECIFIED', updatedAt: data.updateTime ?? data.createTime ?? null,
    media: (data.media ?? []).map((item) => item.sourceUrl || item.googleUrl).filter(Boolean),
    callToAction: data.callToAction ? { actionType: data.callToAction.actionType, url: data.callToAction.url } : null,
    event: title ? { title, start: dateField(schedule?.startDate, schedule?.startTime), end: dateField(schedule?.endDate, schedule?.endTime) } : null,
    offer: data.offer ? { couponCode: data.offer.couponCode, redeemOnlineUrl: data.offer.redeemOnlineUrl, termsConditions: data.offer.termsConditions } : null,
  };
}
