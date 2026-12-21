import { ArrowUpRight, Image as InstagramIcon, RefreshCw, Unplug } from 'lucide-react';
import { useEffect, useState } from 'react';
import { instagramApi, apiMessage } from '../services/api';
import { Badge, Notice } from './ui';

export default function InstagramConnection() {
  const [state, setState] = useState({ loading: true, error: '', enabled: true, connections: [] });
  const [busy, setBusy] = useState('');
  const [actionError, setActionError] = useState('');

  async function load() {
    setState((current) => ({ ...current, loading: true, error: '' }));
    try { setState({ ...(await instagramApi.status()), loading: false, error: '' }); }
    catch (error) { setState({ loading: false, enabled: false, connections: [], error: apiMessage(error, 'Unable to load Instagram connection status.') }); }
  }
  useEffect(() => {
    let active = true;
    instagramApi.status().then((value) => { if (active) setState({ ...(value || {}), loading: false, error: '' }); }).catch((error) => { if (active) setState({ loading: false, enabled: false, connections: [], error: apiMessage(error, 'Unable to load Instagram connection status.') }); });
    return () => { active = false; };
  }, []);

  async function connect() {
    setBusy('connect'); setActionError('');
    try {
      const destination = new URL(await instagramApi.start());
      if (destination.origin !== 'https://www.facebook.com') throw new Error('Unexpected Instagram authorization URL.');
      window.location.assign(destination.href);
    } catch (error) { setActionError(apiMessage(error, 'Unable to start Instagram authorization.')); }
    finally { setBusy(''); }
  }
  async function disconnect(connectionId) {
    setBusy(`disconnect:${connectionId}`); setActionError('');
    try { await instagramApi.disconnect(connectionId); await load(); }
    catch (error) { setActionError(apiMessage(error, 'Unable to disconnect Instagram.')); }
    finally { setBusy(''); }
  }
  async function select(connectionId, accountId) {
    setBusy(`select:${accountId}`); setActionError('');
    try { await instagramApi.selectAccount(connectionId, accountId); await load(); }
    catch (error) { setActionError(apiMessage(error, 'Unable to connect the selected Instagram account.')); }
    finally { setBusy(''); }
  }

  const connected = state.connections.filter((item) => item.status === 'CONNECTED');
  return <section className="card connection-card" aria-labelledby="instagram-connection-title">
    <div className="connection-main"><span className="connection-brand"><InstagramIcon size={26} color="#c13584" /></span><div><div className="inline-title"><h2 id="instagram-connection-title">Instagram</h2><Badge tone={state.enabled ? (connected.length ? 'success' : 'neutral') : 'warning'}>{state.enabled ? (connected.length ? 'Connected' : 'Not connected') : 'Unavailable'}</Badge></div><p>Connect an eligible Instagram Professional account through Meta Unified Login.</p></div></div>
    {state.error && <Notice tone="error">{state.error}</Notice>}
    {actionError && <Notice tone="error">{actionError}</Notice>}
    {state.connections.map((connection) => <div className="ai-result-panel" key={connection.connectionId}><strong>{connection.instagramUsername ? `@${connection.instagramUsername}` : 'Instagram account'}</strong><span>{connection.accountType || 'Professional account'} · {connection.status}</span>{connection.pendingAccounts?.length > 0 && <div className="button-row">{connection.pendingAccounts.map((account) => <button key={account.id} className="button button-secondary button-small" disabled={Boolean(busy)} onClick={() => select(connection.connectionId, account.id)}>{busy === `select:${account.id}` ? 'Connecting…' : `Use @${account.username || account.id}`}</button>)}</div>}{connection.status === 'CONNECTED' && <button className="button button-quiet button-small" disabled={Boolean(busy)} onClick={() => disconnect(connection.connectionId)}><Unplug size={15} />{busy === `disconnect:${connection.connectionId}` ? 'Disconnecting…' : 'Disconnect'}</button>}</div>)}
    <div className="connection-actions">{state.enabled && <button className="button button-primary" disabled={state.loading || Boolean(busy)} onClick={connect}>{busy === 'connect' ? 'Opening Meta…' : connected.length ? 'Connect another account' : 'Connect Instagram'}<ArrowUpRight size={16} /></button>}<button className="button button-quiet" disabled={state.loading || Boolean(busy)} onClick={() => void load()}><RefreshCw size={15} /> Refresh status</button></div>
  </section>;
}
