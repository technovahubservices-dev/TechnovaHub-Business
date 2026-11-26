import { isDatabaseConnected } from '../config/db.js';

export function getHealth(_req, res) {
  const connected = isDatabaseConnected();

  res.set('Cache-Control', 'no-store');
  res.status(connected ? 200 : 503).json({
    status: connected ? 'ok' : 'degraded',
    server: 'up',
    database: connected ? 'connected' : 'disconnected',
  });
}
