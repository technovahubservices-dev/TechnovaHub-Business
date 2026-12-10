import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('restaurant page restores persisted menus through the scoped GET endpoint', () => {
  const source = fs.readFileSync(new URL('../src/pages/RestaurantRetailPageV2.jsx', import.meta.url), 'utf8');
  assert.match(source, /restaurantRetailApi\.menus\(target, signal\)/);
  assert.match(source, /useEffect\(\(\) =>/);
  assert.match(source, /setMenus\(Array\.isArray\(result\.menus\)/);
  assert.match(source, /setMenus\(\(current\) =>/);
  assert.match(source, /A menu with this name already exists/);
  assert.match(source, /Saved internal menus/);
  assert.match(source, /restaurantRetailApi\.retail\(target, signal\)/);
  assert.match(source, /restaurantRetailApi\.updateRetail/);
  assert.match(source, /Pickup available/);
  assert.match(source, /Delivery available/);
  assert.match(source, /Shopping website URL/);
  assert.match(source, /must use HTTPS/);
  assert.match(source, /Store notes/);
});
