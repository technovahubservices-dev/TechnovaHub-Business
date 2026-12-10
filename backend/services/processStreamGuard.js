/**
 * Render can close the service log pipe while a process is still flushing a
 * log line. Node otherwise treats the resulting EPIPE as an unhandled stream
 * error and terminates the process. Only expected broken-pipe conditions are
 * absorbed; all other stream errors remain fatal.
 */
export function installProcessStreamGuards(streams = { stdout: process.stdout, stderr: process.stderr }) {
  const cleanups = [];
  for (const stream of Object.values(streams)) {
    if (!stream || typeof stream.on !== 'function') continue;
    let broken = false;
    const originalWrite = typeof stream.write === 'function' ? stream.write.bind(stream) : null;
    const onError = (error) => {
      if (error?.code !== 'EPIPE' && error?.code !== 'ERR_STREAM_DESTROYED') {
        process.nextTick(() => { throw error; });
        return;
      }
      broken = true;
      if (originalWrite) stream.write = () => false;
    };
    stream.on('error', onError);
    cleanups.push(() => {
      stream.removeListener?.('error', onError);
      if (originalWrite && broken) stream.write = originalWrite;
    });
  }
  return () => cleanups.forEach((cleanup) => cleanup());
}

/** Log the original fatal error before a parent process observes child exit. */
export function installProcessFatalDiagnostics() {
  process.on('uncaughtExceptionMonitor', (error, origin) => {
    const details = {
      origin,
      errorName: error?.name,
      code: error?.code,
      syscall: error?.syscall,
      stackLocation: typeof error?.stack === 'string' ? error.stack.split('\n').slice(0, 3).join('\n') : undefined,
    };
    try { process._rawDebug?.(`Unhandled process error ${JSON.stringify(details)}`); } catch { /* broken diagnostics pipe */ }
  });
}
