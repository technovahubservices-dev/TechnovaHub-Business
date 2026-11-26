import { useState } from 'react';
import { MessageSquare, Store } from 'lucide-react';
import GoogleReviewsDashboard from '../components/GoogleReviewsDashboard';
import PostTargetFields from '../components/PostTargetFields';
import { EmptyState, PageHeading } from '../components/ui';
import { useGoogle } from '../hooks/contexts';
import { targetComplete } from '../services/googlePosts';

export default function ReviewsPage() {
  const { connection } = useGoogle();
  const [target, setTarget] = useState({ business: null, account: null, location: null });
  const selected = targetComplete(target) && connection?.connected;
  return <>
    <PageHeading title="Reviews" description="Read Google Business Profile reviews and manage your business replies." />
    <section className="card form-card review-location" aria-labelledby="review-location-heading">
      <div className="connection-main"><span className="tinted-icon tint-violet"><Store size={19} /></span><div className="section-intro"><h2 id="review-location-heading">Review location</h2><p>Choose the business and Google location you want to manage.</p></div></div>
      <PostTargetFields target={target} onChange={setTarget} />
    </section>
    {selected ? <GoogleReviewsDashboard key={[target.business.id, target.account.id, target.location.id].join('/')} target={target} />
      : <section className="card"><EmptyState icon={MessageSquare} title="Choose a Google location" description="Your reviews and replies will appear here when you select a linked location." /></section>}
  </>;
}
