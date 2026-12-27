import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const server = await createServer({ server: { hmr: false, host: '127.0.0.1', port: 0, open: false } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ headless: true, args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => { errors.push(error.message); console.error(error); });
  await page.route('**/*', route => {
    const url = route.request().url();
    if (url.includes('/v1/3dtiles/')) return route.fulfill({ json: {
      asset: { version: '1.1' }, geometricError: 0,
      root: { boundingVolume: { sphere: [6378137, 0, 0, 1] }, geometricError: 0, children: [] },
    } });
    return url.startsWith(server.resolvedUrls.local[0]) ? route.continue() : route.abort();
  });
  await page.goto(server.resolvedUrls.local[0]);
  await page.addStyleTag({ content: '#policy-banner { visibility:hidden !important; }' });
  await page.waitForFunction(() => window.tiles && window.getVoxelLodStats);
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    const button = await page.locator('#open-scene').boundingBox();
    const camera = await page.locator('#camera-controls').boundingBox();
    assert.ok(button.x + button.width < camera.x);
  }
  await page.locator('#open-scene').click();
  await page.waitForFunction(() => window.singleSceneViewer !== undefined);
  const currentSection = page.locator('#scene-nav [aria-current="location"]');
  assert.equal(await currentSection.textContent(), 'Area');
  const glb = page.locator('#export-glb-btn');
  assert.equal(await glb.textContent(), 'Export colored voxels as GLB');
  const toggle = id => page.locator('#toggle-' + id).evaluate(el => el.click());
  await toggle('mc');
  assert.equal(await glb.textContent(), 'Export Minecraft blocks as GLB');
  await toggle('vox');
  assert.equal(await glb.textContent(), 'Export original tiles as GLB');
  await toggle('vox');
  assert.equal(await glb.textContent(), 'Export colored voxels as GLB');
  await page.evaluate(async () => {
    const { reportSceneProgress } = await import('/src/scene-progress.js');
    window.report = reportSceneProgress;
    for (let i = 1; i <= 500; ++i) window.report('Fetched glTF ' + i + '/1000', i / 1000);
  });
  const progress = page.locator('#scene-progress progress');
  await progress.waitFor();
  assert.equal(await progress.getAttribute('value'), '0.5');
  assert.equal(await page.locator('#single-scene-log').innerText(), 'Loading tiles · 500 of 1000');
  assert.equal(await page.locator('#single-scene-map.leaflet-container').count(), 1);
  for (const [width, height] of [[1280, 800], [390, 844], [320, 568], [844, 390]]) {
    await page.setViewportSize({ width, height });
    const bounds = await page.locator('#single-scene-panel').boundingBox();
    assert.ok(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= width && bounds.y + bounds.height <= height);
    assert.ok(await page.locator('#scene-fields').evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.deepEqual(await page.locator('#scene-nav button').allTextContents(), ['Area', 'Voxels', 'Export']);
    await page.locator('[data-section="capture-area"]').click();
    assert.equal(await currentSection.textContent(), 'Area');
    if (width <= 768 || height <= 600) {
      assert.ok(await page.locator('#single-scene-fetch').evaluate(button => {
        const rect = button.getBoundingClientRect();
        const fields = document.querySelector('#scene-fields');
        const sheet = fields.getBoundingClientRect();
        return fields.scrollTop === 0 && rect.top >= sheet.top && rect.bottom <= sheet.bottom + 1 &&
          document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === button;
      }), 'Fetch Tiles must be reachable without scrolling at ' + width + 'x' + height);
    }
    await page.locator('[data-section="single-scene-voxel-controls"]').click();
    assert.equal(await currentSection.textContent(), 'Voxels');
    const options = page.locator('#single-scene-voxel-controls h3 #single-scene-options');
    await options.click();
    const popup = page.locator('#settings-menu .glass');
    await popup.waitFor();
    const box = await popup.boundingBox();
    assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= height, JSON.stringify(box));
    if (width > 768) {
      const anchor = await options.boundingBox();
      assert.ok(Math.abs(box.x - bounds.x - bounds.width) < 24);
      assert.ok(box.y <= anchor.y + anchor.height && box.y + box.height >= anchor.y);
    }
    assert.equal(await options.getAttribute('aria-expanded'), 'true');
    await page.keyboard.press('Escape');
    await popup.waitFor({ state: 'hidden' });
    assert.equal(await options.getAttribute('aria-expanded'), 'false');
    assert.equal(await currentSection.textContent(), 'Voxels');
    await page.locator('#scene-fields').evaluate(el => el.scrollTop = el.scrollHeight);
    await page.locator('[data-section="scene-export"][aria-current]').waitFor();
    await page.locator('#scene-fields').evaluate(el => el.scrollTop = 0);
    await page.locator('[data-section="capture-area"][aria-current]').waitFor();

  }
  await page.locator('[data-section="scene-export"]').click();
  assert.equal(await currentSection.textContent(), 'Export');
  assert.ok(await page.locator('#scene-fields').evaluate(el => el.scrollTop > 0));
  await page.locator('#single-scene-panel-toggle').click();
  assert.ok(await progress.isVisible());
  await page.evaluate(() => window.report('Export failed: test reason'));
  await progress.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#single-scene-log').innerText(), 'Export failed: test reason');
  await page.evaluate(() => {
    window.report('Voxelization error: invalid mesh');
    window.report('Loaded 17 of 17 tiles');
  });
  await page.waitForFunction(() => document.querySelector('#scene-stats').textContent === '17 tiles');
  assert.equal(await page.locator('#single-scene-log').innerText(), 'Voxelization error: invalid mesh');
  assert.deepEqual(errors, []);
  console.log('Scene progress and dashboard layout checks passed');
} finally {
  await browser?.close();
  await server.close();
}
