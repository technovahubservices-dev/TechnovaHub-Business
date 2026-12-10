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
});
