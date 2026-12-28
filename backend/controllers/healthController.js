import { isDatabaseConnected, isDatabaseReady } from '../config/db.js';

export function getHealth(_req, res) {
  const connected = isDatabaseConnected();
  const ready = isDatabaseReady();

  res.set('Cache-Control', 'no-store');
  res.status(ready ? 200 : 503).json({
    status: ready ? 'ok' : 'degraded',
    server: 'up',
    database: connected ? 'connected' : 'disconnected',
    initialization: ready ? 'complete' : 'incomplete',
  });
}
