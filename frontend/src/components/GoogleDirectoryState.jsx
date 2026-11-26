import { ChevronLeft, ChevronRight, LoaderCircle } from 'lucide-react';
import { Link } from 'react-router-dom';
import { EmptyState, Notice } from './ui';
import { connectionLabel } from '../services/presentation';

export default function GoogleDirectoryState({ directory, icon, resource, items, children }) {
  const { loading, connected, connection, error, connectionError, code, retry, retryConnection, first, next, previous, pageNumber } = directory;
  if (loading) return <div className="directory-state route-loading" role="status"><LoaderCircle className="spinner" size={18} /> Loading {resource}…</div>;
  if (error || connectionError) return <div className="directory-state"><Notice tone="error">{error || connectionError}</Notice>
    <div className="button-row"><button className="button button-secondary" onClick={connectionError ? retryConnection : retry}>Try again</button>
      {pageNumber > 1 && <button className="button button-quiet" onClick={first}>Back to first page</button>}
      {code === 'reauthorization_required' && <button className="button button-quiet" onClick={retryConnection}>Refresh Google connection</button>}
    </div>
  </div>;
  if (!connected) {
    const [label, , description] = connectionLabel(connection, false, '');
    return <EmptyState icon={icon} title={label} description={description}>
      {resource === 'locations' && <Link className="button button-secondary" to="/business-profiles">Manage Google connection</Link>}
    </EmptyState>;
  }

  return <>{items.length ? children : <EmptyState icon={icon} title={`No ${resource} found`} description={`Google returned no ${resource} on this page.`} />}
    {(previous || next) && <nav className="directory-pagination" aria-label={`${resource} pagination`}>
      <button className="button button-secondary button-small" disabled={!previous} onClick={previous}><ChevronLeft size={16} /> Previous</button>
      <span>Page {pageNumber}</span>
      <button className="button button-secondary button-small" disabled={!next} onClick={next}>Next <ChevronRight size={16} /></button>
    </nav>}
  </>;
}
