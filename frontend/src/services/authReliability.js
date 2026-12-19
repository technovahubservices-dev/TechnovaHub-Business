function abortError() {
  const error = new Error('The readiness check was cancelled.');
  error.name = 'AbortError';
  return error;
}

function sleep(milliseconds, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function waitForApiReady(request, {
  signal,
  attempts = 12,
  delayMs = 2_000,
  timeoutMs = 5_000,
  pause = sleep,
} = {}) {
  const count = Math.max(1, Math.floor(Number(attempts) || 1));
  let lastError;

  for (let attempt = 0; attempt < count; attempt += 1) {
    try {
      const response = await request({ signal, timeout: timeoutMs });
      if (response?.data?.status === 'ok' && response?.data?.database === 'connected') return response.data;
      lastError = Object.assign(new Error('The database is not ready.'), { code: 'database_not_ready' });
    } catch (error) {
      if (signal?.aborted) throw error;
      lastError = error;
    }

    if (attempt + 1 < count) await pause(delayMs, signal);
  }

  const error = new Error('The authentication service is still starting.');
  error.code = 'auth_readiness_timeout';
  error.isAuthReadinessTimeout = true;
  error.lastErrorCode = lastError?.code;
  throw error;
}
