import { useRef, useState } from 'react';
import { FlaskConical } from 'lucide-react';
import { apiMessage, creativeTestingApi } from '../services/api';
import { Notice, PageHeading } from '../components/ui';
import { Navigate } from 'react-router-dom';
import { creativeTestingProductionEnabled } from '../layouts/navigation';
import { useAuth } from '../hooks/contexts';

export default function CreativeTestingPage() {
  const { user } = useAuth();
  const [state, setState] = useState({ running: false, error: '', result: null });
  const inFlight = useRef(false);
  if (creativeTestingProductionEnabled && !['business_owner', 'administrator'].includes(user?.role)) return <Navigate replace to="/dashboard" />;

  async function generate() {
    if (inFlight.current) return;
    inFlight.current = true;
    setState({ running: true, error: '', result: null });
    try {
      const result = await creativeTestingApi.generate();
      setState({ running: false, error: '', result });
    } catch (error) {
      const message = error?.code === 'ECONNABORTED'
        ? 'Creative Testing took longer than expected. No publishing action was performed; please try again.'
        : apiMessage(error, 'Unable to generate creative test content.');
      setState({ running: false, error: message, result: null });
    } finally {
      inFlight.current = false;
    }
  }

  return <section className="page-section creative-testing-page">
    <PageHeading title="Creative Testing" description="Temporary development-only testing for the promotional caption and branded image pipeline." />
    <div className="card form-card">
      <Notice>Nothing is published, scheduled, approved, uploaded to Google Drive, or saved as a production draft.</Notice>
      {state.error && <Notice tone="error">{state.error}</Notice>}
      <button className="button button-primary" type="button" onClick={() => void generate()} disabled={state.running}>
        <FlaskConical size={16} /> {state.running ? 'Generating…' : 'Generate Test Content'}
      </button>
    </div>
    {state.result && <div className="card creative-testing-result">
      <div className="section-intro"><h2>{state.result.caption?.title || 'Generated caption'}</h2><p>Development test result · {state.result.deduplicated ? 'deduplicated' : 'generated'}</p></div>
      <p className="creative-testing-caption">{state.result.caption?.content}</p>
      {state.result.caption?.suggestedCta && <p><strong>CTA:</strong> {state.result.caption.suggestedCta}</p>}
      {state.result.image?.dataUrl && <>
        <img className="creative-testing-image" src={state.result.image.dataUrl} alt="Generated branded promotional test image" />
        <a className="button button-secondary" href={state.result.image.dataUrl} download={state.result.image.filename || 'creative-testing-image.png'}>Download Image</a>
      </>}
      <small>Saved locally as {state.result.image?.filename || 'the development test image'}.</small>
    </div>}
  </section>;
}
