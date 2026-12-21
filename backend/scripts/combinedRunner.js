import { spawn } from 'node:child_process';
import { installProcessFatalDiagnostics, installProcessStreamGuards, processRuntimeDiagnostics } from '../services/processStreamGuard.js';

installProcessStreamGuards();
installProcessFatalDiagnostics();

const workerRestartBaseDelayMs = 5_000;
const workerRestartMaxDelayMs = 60_000;
const workerStableRuntimeMs = 30_000;

/**
 * The combined entry point is retained for the single-service deployment.
 * The API is the availability-critical child: a worker failure must not take
 * the HTTP listener down with it. A failed worker is restarted with backoff;
 * the worker's BullMQ idempotency and lease fencing handle any job it left
 * behind.
 */
export function createCombinedSupervisor({
  spawnProcess = spawn,
  processRef = process,
  logger = console,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  apiArgs = [],
  workerArgs = [],
} = {}) {
  const children = new Map();
  let stopping = false;
  let exitCode = 0;
  let workerRestartTimer;
  let workerRestartAttempt = 0;

  function signalChild(child, signal) {
    if (!child || child.killed || child.exitCode !== null) return;
    try {
      logger.info?.('Combined child signal sent', { pid: child.pid, signal, runtime: processRuntimeDiagnostics() });
      child.kill(signal);
    } catch (error) {
      logger.error?.('Combined process shutdown failed', { process: 'child', code: error.code ?? 'shutdown_failed', errorMessage: String(error?.message || 'child shutdown failed').slice(0, 240), runtime: processRuntimeDiagnostics() });
    }
  }

  function scheduleWorkerRestart(reason) {
    if (stopping || workerRestartTimer) return;
    const delayMs = Math.min(workerRestartBaseDelayMs * (2 ** workerRestartAttempt), workerRestartMaxDelayMs);
    workerRestartAttempt = Math.min(workerRestartAttempt + 1, 10);
    logger.warn?.('Combined worker restart scheduled; API remains available', {
      reason,
      delayMs,
      attempt: workerRestartAttempt,
      runtime: processRuntimeDiagnostics(),
    });
    workerRestartTimer = setTimer(() => {
      workerRestartTimer = undefined;
      if (!stopping) start('worker', workerArgs);
    }, delayMs);
    workerRestartTimer.unref?.();
  }

  function handleChildExit(name, child, { code, signal, error, startedAt } = {}) {
    if (children.get(name) !== child) return;
    children.delete(name);
    const details = {
      process: name,
      code: error?.code ?? code,
      signal,
      ...(error ? { errorName: error.name, errorMessage: String(error.message || 'child process failure').slice(0, 240) } : {}),
      runtime: processRuntimeDiagnostics(),
    };

    if (stopping) return;
    logger.error?.('Combined child exited unexpectedly', details);
    if (name === 'api') {
      exitCode = code ?? 1;
      void stop('api_exit', exitCode);
      return;
    }

    if (Date.now() - startedAt >= workerStableRuntimeMs) workerRestartAttempt = 0;
    scheduleWorkerRestart(error ? 'worker_start_failure' : 'worker_exit');
  }

  function start(name, args) {
    if (stopping || children.has(name)) return null;
    logger.info?.('Combined child starting', { process: name, args, runtime: processRuntimeDiagnostics() });
    let child;
    try {
      child = spawnProcess(processRef.execPath, args, {
        cwd: processRef.cwd?.() ?? process.cwd(),
        env: processRef.env ?? process.env,
        stdio: 'inherit',
      });
    } catch (error) {
      logger.error?.('Combined process failed to start', { process: name, code: error.code ?? 'spawn_failed', errorMessage: String(error?.message || 'child start failed').slice(0, 240), runtime: processRuntimeDiagnostics() });
      if (name === 'api') {
        exitCode = 1;
        void stop('api_start_failure', 1);
      } else {
        scheduleWorkerRestart('worker_start_failure');
      }
      return null;
    }

    children.set(name, child);
    const startedAt = Date.now();
    child.once('error', (error) => handleChildExit(name, child, { error, startedAt }));
    child.once('exit', (code, signal) => handleChildExit(name, child, { code, signal, startedAt }));
    return child;
  }

  function startAll() {
    if (children.size) throw new Error('Combined runner already started.');
    start('api', apiArgs);
    start('worker', workerArgs);
  }

  async function stop(reason, requestedCode) {
    if (stopping) return;
    stopping = true;
    if (Number.isInteger(requestedCode)) exitCode = requestedCode;
    if (workerRestartTimer) {
      clearTimer(workerRestartTimer);
      workerRestartTimer = undefined;
    }
    const started = Date.now();
    logger.info?.('Combined API/worker shutdown started', { reason, requestedCode, runtime: processRuntimeDiagnostics() });
    for (const child of children.values()) signalChild(child, 'SIGTERM');
    const deadline = Date.now() + 10_000;
    while (children.size && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    for (const child of children.values()) signalChild(child, 'SIGKILL');
    logger.info?.('Combined API/worker shutdown finished', { reason, requestedCode, elapsedMs: Date.now() - started, remainingChildren: children.size, runtime: processRuntimeDiagnostics() });
    processRef.exitCode = exitCode;
  }

  return { startAll, stop, start, children };
}

let activeSupervisor;

export function runCombinedProcesses() {
  if (activeSupervisor) throw new Error('Combined runner already started.');
  const preload = './scripts/processStreamPreload.js';
  activeSupervisor = createCombinedSupervisor({
    apiArgs: ['--import', preload, 'server.js'],
    workerArgs: ['--import', preload, 'worker.js'],
  });
  activeSupervisor.startAll();
  return activeSupervisor;
}

process.once('SIGTERM', () => { void activeSupervisor?.stop('SIGTERM', 0); });
process.once('SIGINT', () => { void activeSupervisor?.stop('SIGINT', 0); });

if (process.argv[1] && process.argv[1].endsWith('combinedRunner.js')) runCombinedProcesses();
