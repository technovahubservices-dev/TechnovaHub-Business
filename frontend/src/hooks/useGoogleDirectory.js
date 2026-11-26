import { useEffect, useState } from 'react';
import { apiMessage, countGoogleLocations, googleApi } from '../services/api';
import { useGoogle } from './contexts';

const loaders = { accounts: googleApi.accounts, locations: googleApi.locations, locationCount: countGoogleLocations };

export function useGoogleDirectory(resource, { accountId, active = true } = {}) {
  const { connection, loading, error: connectionError, retry: retryConnection } = useGoogle();
  const enabled = active && connection?.connected === true && !loading;
  const connectionId = connection?.connectionId;
  const scope = JSON.stringify([connection?.connectedAt, connectionId, accountId]);
  const [page, setPage] = useState({ connectionDate: null, tokens: [undefined] });
  const tokens = page.connectionDate === scope ? page.tokens : [undefined];
  const pageToken = tokens.at(-1);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState(null);
  const requestId = JSON.stringify([scope, pageToken, attempt]);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    loaders[resource]({ pageToken, accountId, connectionId }, controller.signal).then((data) => {
      if (!controller.signal.aborted) setResult({ requestId, data });
    }).catch((failure) => {
      if (!controller.signal.aborted) setResult({
        requestId, error: failure.response || failure.isAxiosError
          ? apiMessage(failure, 'Google Business Profile data is unavailable.') : failure.message,
        code: failure.response?.data?.code,
      });
    });
    return () => controller.abort();
  }, [accountId, connectionId, enabled, pageToken, requestId, resource]);

  const current = enabled && result?.requestId === requestId ? result : null;
  const next = current?.data?.nextPageToken;
  return {
    connected: enabled, connection, loading: loading || (enabled && !current), connectionError, retryConnection,
    data: current?.data, error: current?.error, code: current?.code,
    retry: () => setAttempt((value) => value + 1),
    pageNumber: tokens.length,
    previous: tokens.length > 1 ? () => setPage({ connectionDate: scope, tokens: tokens.slice(0, -1) }) : null,
    next: next && !tokens.includes(next) ? () => setPage({ connectionDate: scope, tokens: [...tokens, next] }) : null,
    first: () => { setPage({ connectionDate: scope, tokens: [undefined] }); setAttempt((value) => value + 1); },
  };
}
