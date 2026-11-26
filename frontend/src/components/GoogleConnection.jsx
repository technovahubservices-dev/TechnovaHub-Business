import { ArrowUpRight, RefreshCw, Unplug } from 'lucide-react';
import { useGoogle } from '../hooks/contexts';
import { connectionLabel } from '../services/presentation';
import { Badge, Notice } from './ui';

function GoogleMark() {
  return <span className="google-mark" aria-hidden="true">G</span>;
}

export default function GoogleConnection() {
  const { connection, loading, error, actionError, busy, connect, disconnect, retry } = useGoogle();
  const [label, tone, description] = connectionLabel(connection, loading, error);
  const state = connection?.status;
  const canConnect = state === 'disconnected' || state === 'reauthorization_required';
  const canDisconnect = state === 'connected' || state === 'disconnect_pending';

  return <section className="card connection-card" aria-labelledby="google-connection-title">
    <div className="connection-main">
      <span className="connection-brand"><GoogleMark /></span>
      <div><div className="inline-title"><h2 id="google-connection-title">Google Business Profile</h2><Badge tone={tone}>{label}</Badge></div>
        <p>{description}</p>
        {connection?.connectedAt && <p className="detail-text">Connected on {new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(connection.connectedAt))}</p>}
      </div>
    </div>
    {error && <Notice tone="error">{error}</Notice>}
    {actionError && <Notice tone="error">{actionError}</Notice>}
    <div className="connection-actions">
      {!loading && canConnect && <button className="button button-primary" disabled={Boolean(busy)} onClick={connect}>
        {busy === 'connect' ? 'Opening Google…' : state === 'reauthorization_required' ? 'Reconnect Google' : 'Connect Google Account'}<ArrowUpRight size={16} />
      </button>}
      {!loading && (state === 'unavailable' || state === 'endpoint_missing') && <button className="button button-primary" disabled>Connect Google Account<ArrowUpRight size={16} /></button>}
      {!loading && canDisconnect && <button className="button button-secondary" disabled={Boolean(busy)} onClick={disconnect}>
        <Unplug size={16} />{busy === 'disconnect' ? 'Disconnecting…' : state === 'disconnect_pending' ? 'Retry disconnect' : 'Disconnect'}
      </button>}
      <button className="button button-quiet" disabled={loading || Boolean(busy)} onClick={retry}><RefreshCw size={15} /> Refresh status</button>
    </div>
  </section>;
}
