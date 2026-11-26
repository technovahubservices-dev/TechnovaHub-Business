import assert from 'node:assert/strict';
import test from 'node:test';
import createAISettingsRoutes from '../routes/aiSettingsRoutes.js';

test('AI review settings GET route is registered at the mounted API path', () => {
  const router = createAISettingsRoutes({ secret: 'test-only' });
  const routes = router.stack
    .map((layer) => layer.route)
    .filter(Boolean)
    .map((route) => ({ path: route.path, methods: Object.keys(route.methods) }));

  assert.deepEqual(routes.find((route) => route.path === '/review-replies' && route.methods.includes('get')), {
    path: '/review-replies',
    methods: ['get'],
  });
  assert.ok(routes.some((route) => route.path === '/review-replies/reviews/search' && route.methods.includes('get')));
});
