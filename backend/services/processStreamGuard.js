import fs from 'node:fs';

function megabytes(value) {
  return Number.isFinite(value) ? Number((value / 1024 / 1024).toFixed(1)) : undefined;
}

function readCgroupBytes(paths) {
  for (const path of paths) {
    try {
      const value = fs.readFileSync(path, 'utf8').trim();
      if (value && value !== 'max' && /^\d+$/.test(value)) return Number(value);
    } catch { /* cgroup files are not present on every runtime */ }
  }
  return undefined;
}

export function processRuntimeDiagnostics() {
  const memory = process.memoryUsage();
  const cgroupCurrent = readCgroupBytes(['/sys/fs/cgroup/memory.current', '/sys/fs/cgroup/memory/memory.usage_in_bytes']);
  const cgroupLimit = readCgroupBytes(['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']);
  return {
    pid: process.pid,
    parentPid: process.ppid,
    uptimeMs: Math.round(process.uptime() * 1000),
    memory: {
      rssMb: megabytes(memory.rss),
      heapUsedMb: megabytes(memory.heapUsed),
      heapTotalMb: megabytes(memory.heapTotal),
      externalMb: megabytes(memory.external),
      arrayBuffersMb: megabytes(memory.arrayBuffers),
      ...(cgroupCurrent === undefined ? {} : { cgroupCurrentMb: megabytes(cgroupCurrent) }),
      ...(cgroupLimit === undefined ? {} : { cgroupLimitMb: megabytes(cgroupLimit) }),
      ...(cgroupCurrent !== undefined && cgroupLimit > 0 ? { cgroupUsagePercent: Number((cgroupCurrent / cgroupLimit * 100).toFixed(1)) } : {}),
    },
    cpu: (() => {
      const usage = process.cpuUsage();
      return { userMs: Math.round(usage.user / 1000), systemMs: Math.round(usage.system / 1000) };
    })(),
  };
}

function safeFatalMessage(error) {
  return String(error?.message ?? error ?? 'Unknown process error')
    .replace(/https?:\/\/[^\s]+/gi, '[endpoint]')
    .replace(/bearer\s+[^\s]+/gi, 'Bearer [redacted]')
    .replace(/(?:api[_-]?key|token|secret|password)[=:]?[^\s]+/gi, '[redacted]')
    .slice(0, 300);
}

function rawDiagnostic(message, details) {
  try { process._rawDebug?.(`${message} ${JSON.stringify(details)}`); } catch { /* broken diagnostics pipe */ }
}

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
      errorMessage: safeFatalMessage(error),
      stackLocation: typeof error?.stack === 'string' ? error.stack.split('\n').slice(0, 3).join('\n') : undefined,
      runtime: processRuntimeDiagnostics(),
    };
    rawDiagnostic('Unhandled process error', details);
  });
  process.on('unhandledRejection', (reason) => {
    const error = reason instanceof Error ? reason : Object.assign(new Error(safeFatalMessage(reason)), { code: 'unhandled_rejection' });
    rawDiagnostic('Unhandled promise rejection', { errorName: error.name, code: error.code, errorMessage: safeFatalMessage(error), runtime: processRuntimeDiagnostics() });
    process.nextTick(() => { throw error; });
  });
  process.on('exit', (code) => rawDiagnostic('Process exiting', { code, runtime: processRuntimeDiagnostics() }));
}
