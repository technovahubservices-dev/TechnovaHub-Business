import { useEffect, useState } from 'react';
import { apiMessage, googleApi } from '../services/api';
import { GoogleContext } from './contexts';

async function readStatus(signal, connectionId) {
  try {
    const connection = await googleApi.status(signal, connectionId);
    return { connection: connection ? { ...connection, ...(connectionId ? { connectionId } : {}) } : connection, error: '', loading: false };
  } catch (failure) {
    const status = failure.response?.status;
    if (status === 503 || status === 404) {
      return { connection: { status: status === 404 ? 'endpoint_missing' : 'unavailable' }, error: '', loading: false };
    }
    const error = failure.response?.data?.status === 'refresh_unavailable'
      ? 'Google could not refresh the connection. Try again shortly.'
      : apiMessage(failure, 'Unable to check the Google connection.');
    return { connection: null, error, loading: false };
  }
}

export default function GoogleProvider({ children }) {
  const [status, setStatus] = useState({ connection: null, error: '', loading: true });
  const [connections, setConnections] = useState({ items: [], loading: true, error: '' });
  const [selectedConnectionId, setSelectedConnectionId] = useState(() => { try { return window.sessionStorage.getItem('technovahub.googleConnection') || ''; } catch { return ''; } });
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const requestedConnectionId = selectedConnectionId;
    readStatus(controller.signal, requestedConnectionId).then((result) => {
      if (!controller.signal.aborted) setStatus(result);
    });
    return () => controller.abort();
  }, [selectedConnectionId]);

  useEffect(() => {
    const controller = new AbortController();
    googleApi.connections(controller.signal).then((data) => {
      if (controller.signal.aborted) return;
      const items = data.connections ?? [];
      setConnections({ items, loading: false, error: '' });
      setSelectedConnectionId((current) => {
        const valid = items.some((item) => item.connectionId === current);
        const next = valid ? current : (items.length === 1 ? items[0].connectionId : '');
        try { if (next) window.sessionStorage.setItem('technovahub.googleConnection', next); else window.sessionStorage.removeItem('technovahub.googleConnection'); } catch { /* memory state remains usable */ }
        setStatus((currentStatus) => currentStatus.connection ? { ...currentStatus, connection: { ...currentStatus.connection, connectionId: next } } : currentStatus);
        return next;
      });
    }).catch((failure) => { if (!controller.signal.aborted) setConnections({ items: [], loading: false, error: apiMessage(failure, 'Unable to load Google connections.') }); });
    return () => controller.abort();
  }, []);

  function selectConnection(connectionId) {
    setSelectedConnectionId(connectionId);
    setStatus((current) => current.connection ? { ...current, connection: { ...current.connection, connectionId } } : current);
    try { if (connectionId) window.sessionStorage.setItem('technovahub.googleConnection', connectionId); else window.sessionStorage.removeItem('technovahub.googleConnection'); } catch { /* no-op */ }
  }

  async function connect() {
    setBusy('connect');
    setActionError('');
    try {
      const destination = new URL(await googleApi.connect(selectedConnectionId));
      if (destination.origin !== 'https://accounts.google.com') {
        setActionError('The API returned an unexpected Google authorization URL.');
        return;
      }
      window.location.assign(destination.href);
    } catch (failure) {
      setActionError(apiMessage(failure, 'Unable to start Google authorization.'));
    } finally {
      setBusy('');
    }
  }

  async function disconnect() {
    setBusy('disconnect');
    setActionError('');
    try {
      await googleApi.disconnect();
    } catch (failure) {
      setActionError(apiMessage(failure, 'Unable to disconnect Google.'));
    } finally {
      setStatus(await readStatus(undefined, selectedConnectionId));
      setBusy('');
    }
  }

  async function retry() {
    setStatus((current) => ({ ...current, loading: true }));
    setActionError('');
    setStatus(await readStatus(undefined, selectedConnectionId));
  }

  return <GoogleContext.Provider value={{ ...status, connections: connections.items, connectionsLoading: connections.loading, connectionsError: connections.error, selectedConnectionId, selectConnection, actionError, busy, connect, disconnect, retry }}>{children}</GoogleContext.Provider>;
}
