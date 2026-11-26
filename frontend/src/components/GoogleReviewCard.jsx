import { MessageSquareReply, Pencil, Star, Trash2, UserRound } from 'lucide-react';
import { Badge, Field } from './ui';

const replyLabels = { APPROVED: ['Approved', 'success'], PENDING: ['Pending Google moderation', 'warning'], REJECTED: ['Rejected by Google', 'warning'] };
const formatter = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const replyBytes = (value) => new TextEncoder().encode(value.trim()).length;

function timeLabel(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? <time dateTime={value}>{formatter.format(date)}</time> : null;
}

function photoUrl(input) {
  if (!input || !URL.canParse(input)) return null;
  const url = new URL(input);
  return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
}

export default function GoogleReviewCard({ review, editing, disabled, onEdit, onDelete, onChange, onCancel, onReview }) {
  const { reviewer, reply } = review;
  const name = reviewer?.isAnonymous ? 'Anonymous reviewer' : reviewer?.displayName || 'Google reviewer';
  const photo = reviewer?.isAnonymous ? null : photoUrl(reviewer?.profilePhotoUrl);
  const rating = review.starRating;
  const [state, tone] = replyLabels[reply?.state] ?? [];
  const bytes = editing ? replyBytes(editing.comment) : 0;
  const fieldId = `review-reply-${review.id}`;

  return <article className="google-review card">
    <header className="google-review-header">
      {photo ? <img className="avatar review-avatar" src={photo} alt="" loading="lazy" referrerPolicy="no-referrer" /> : <span className="avatar review-avatar"><UserRound size={18} aria-hidden="true" /></span>}
      <div className="google-review-identity"><h3>{name}</h3><p>{timeLabel(review.createTime)}{review.updateTime && review.updateTime !== review.createTime && <> · Updated {timeLabel(review.updateTime)}</>}</p></div>
      {rating ? <span className="star-row review-rating" aria-label={`${rating} out of 5 stars`}>{Array.from({ length: 5 }, (_, index) => <Star key={index} size={16} fill={index < rating ? 'currentColor' : 'none'} aria-hidden="true" />)}</span> : <small>Rating unavailable</small>}
    </header>
    {review.comment ? <p className="review-copy">{review.comment}</p> : <p className="detail-text">Rating only</p>}
    {reply && <section className="review-owner-reply" aria-label="Business reply">
      <div className="inline-title"><strong>Business reply</strong>{state && <Badge tone={tone}>{state}</Badge>}</div>
      {timeLabel(reply.updateTime)}
      {reply.comment && <p className="review-copy">{reply.comment}</p>}
      {reply.state === 'REJECTED' && reply.policyViolation && <p className="detail-text">Google policy reason: {reply.policyViolation.toLowerCase().replaceAll('_', ' ')}</p>}
    </section>}
    {editing ? <form className="stack-form" onSubmit={(event) => { event.preventDefault(); onReview(); }}>
      <Field id={fieldId} label={reply ? 'Edit business reply' : 'Write a business reply'}>
        <textarea id={fieldId} rows={4} value={editing.comment} onChange={(event) => onChange(event.target.value)} disabled={disabled} aria-describedby={`${fieldId}-size`} />
        <span className="field-count" id={`${fieldId}-size`}>{bytes.toLocaleString()} / 4,096 bytes</span>
      </Field>
      <div className="button-row">
        <button className="button button-primary button-small" disabled={disabled || bytes === 0 || bytes > 4096 || editing.comment.trim() === reply?.comment}>Review reply</button>
        <button className="button button-quiet button-small" type="button" disabled={disabled} onClick={onCancel}>Cancel</button>
      </div>
    </form> : <div className="button-row">
      <button className="button button-secondary button-small" type="button" disabled={disabled} onClick={onEdit}>{reply ? <Pencil size={15} /> : <MessageSquareReply size={15} />}{reply ? 'Edit reply' : 'Reply'}</button>
      {reply && <button className="button button-quiet button-small" type="button" disabled={disabled} onClick={onDelete}><Trash2 size={15} /> Delete reply</button>}
    </div>}
  </article>;
}
