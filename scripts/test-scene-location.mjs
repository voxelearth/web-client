import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createServer } from 'vite';

// Run with node scripts/test-scene-location.mjs. No imagery or real geocoding.
const target = process.env.VOXEL_BASE_URL;
const server = target ? null : await createServer({ server: { hmr: false, host: '127.0.0.1', port: 0 } });
let browser;
try {
  await server?.listen();
  const base = target || server.resolvedUrls.local[0];
  browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-gpu'] });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, serviceWorkers: 'block' });
  const errors = [], searches = [];
  let captures = 0;
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/root.json')) {
      captures++;
      return route.fulfill({ json: {
        asset: { version: '1.1' }, geometricError: 0,
        root: { boundingVolume: { sphere: [6378137, 0, 0, 1] }, geometricError: 0, children: [] },
      } });
    }
    if (url.hostname === 'geocoding-api.open-meteo.com') {
      const name = url.searchParams.get('name');
      searches.push(name);
      return route.fulfill({ json: { results: name === 'Portland' ? [
        { name, admin1: 'Oregon', country: 'USA', latitude: 45.52, longitude: -122.68 },
        { name, admin1: 'Maine', country: 'USA', latitude: 43.6591, longitude: -70.2568 },
      ] : [] } });
    }
    if (url.hostname === 'nominatim.openstreetmap.org') {
      searches.push(url.searchParams.get('q'));
      return route.fulfill({ json: [{ display_name: 'Royal Observatory, Greenwich', lat: '51.4779', lon: '0' }] });
    }
    return url.origin === new URL(base).origin ? route.continue() : route.abort();
  });
  const openScene = async () => {
    await page.goto(base);
    await page.addStyleTag({ content: '#policy-banner {visibility:hidden !important;}' });
    await page.waitForFunction(() => window.tiles && window.getVoxelLodStats);
    await page.locator('#open-scene').tap();
    await page.waitForFunction(() => !!window.singleSceneViewer);
  };
  await openScene();
  const field = page.locator('#single-scene-coords');
  const saved = () => page.evaluate(() => localStorage.getItem('coords'));
  const waitValue = value => page.waitForFunction(s => document.querySelector('#single-scene-coords').value === s, value);
  await field.fill('Portland');
  await page.getByRole('option', { name: /Maine/ }).tap();
  assert.equal(await saved(), '43.659100,-70.256800');
  await field.fill('37.755123,-122.447456');
  await page.setViewportSize({ width: 1024, height: 700 });
  await page.locator('#single-scene-map .leaflet-control-zoom-in').click();
  await page.waitForTimeout(400); // Leaflet zoom animation and resize events
  assert.equal(await field.inputValue(), '37.755123,-122.447456');
  await page.locator('#single-scene-fetch').click();
  await page.waitForFunction(() => !document.querySelector('#single-scene-fetch').disabled);
  assert.equal(await saved(), '37.755123,-122.447456');
  assert.deepEqual(searches, ['Portland']);
  const beforeInvalid = captures;
  await field.fill('91,-122');
  await field.press('Enter');
  await page.locator('#single-scene-fetch').click();
  assert.match(await page.locator('#scene-location-status').textContent(), /valid latitude/);
  assert.equal(captures, beforeInvalid);
  await field.fill('Royal Observatory');
  await page.locator('#single-scene-fetch').click();
  await waitValue('51.477900,0.000000');
  await page.waitForFunction(() => !document.querySelector('#single-scene-fetch').disabled);
  assert.ok(captures > beforeInvalid);
  await openScene();
  assert.equal(await field.inputValue(), '51.477900,0.000000');
  await field.fill('Portland');
  await page.getByRole('option', { name: /Oregon/ }).waitFor();
  await field.press('ArrowDown');
  await field.press('Enter');
  assert.equal(await saved(), '45.520000,-122.680000');
  assert.deepEqual(errors, []);
  console.log('Scene location passed: mobile selection, keyboard, resize, zoom, capture, fallback, validation and reload.');
} finally {
  await browser?.close();
  await server?.close();
}
