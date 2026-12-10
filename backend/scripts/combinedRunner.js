import { spawn } from 'node:child_process';
import { installProcessFatalDiagnostics, installProcessStreamGuards } from '../services/processStreamGuard.js';

installProcessStreamGuards();
installProcessFatalDiagnostics();

const children = new Map();
let stopping = false;
let exitCode = 0;

function start(name, args) {
  const child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    env: process.env,
    stdio: 'inherit',
  });
  children.set(name, child);
  child.once('error', (error) => {
    console.error('Combined process failed to start', { process: name, code: error.code ?? 'spawn_failed' });
    exitCode = 1;
    void stop('child_start_failure');
  });
  child.once('exit', (code, signal) => {
    children.delete(name);
    if (stopping) return;
    exitCode = code ?? 1;
    console.error('Combined process exited unexpectedly', { process: name, code, signal });
    void stop(`${name}_exit`);
  });
  return child;
}

function signalChild(child, signal) {
  if (!child || child.killed || child.exitCode !== null) return;
  try {
    child.kill(signal);
  } catch (error) {
    console.error('Combined process shutdown failed', { code: error.code ?? 'shutdown_failed' });
  }
}

async function stop(reason, requestedCode) {
  if (stopping) return;
  stopping = true;
  if (Number.isInteger(requestedCode)) exitCode = requestedCode;
  console.info(`Combined API/worker shutdown (${reason})`);
  for (const child of children.values()) signalChild(child, 'SIGTERM');
  const deadline = Date.now() + 10_000;
  while (children.size && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  for (const child of children.values()) signalChild(child, 'SIGKILL');
  process.exitCode = exitCode;
}

export function runCombinedProcesses() {
  if (children.size) throw new Error('Combined runner already started.');
  const preload = './scripts/processStreamPreload.js';
  start('api', ['--import', preload, 'server.js']);
  start('worker', ['--import', preload, 'worker.js']);
}

process.once('SIGTERM', () => { void stop('SIGTERM', 0); });
process.once('SIGINT', () => { void stop('SIGINT', 0); });

if (process.argv[1] && process.argv[1].endsWith('combinedRunner.js')) runCombinedProcesses();
