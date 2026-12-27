import { preview } from 'vite';
import { chromium } from 'playwright';
import { writeVoxelGlb } from '../src/voxel-glb.js';
import assert from 'node:assert/strict';
import { Matrix4 } from 'three';

// Exercise the production bundle with a deterministic, locally generated tileset.
const service = await preview({ preview: { host: '127.0.0.1', port: 0, open: false } });
let browser;
try {
  browser = await chromium.launch({ args: ['--use-angle=swiftshader','--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ serviceWorkers: 'block' });
  page.setDefaultTimeout(30000);
  const errors = [];
  page.on('pageerror', e => { errors.push(e.message); console.error(e.message); });
  let capture = false;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (['/vanilla.atlas','/vanilla.png'].includes(url.pathname)) return route.abort();
    if (url.pathname.endsWith('/root.json')) {
      const root = capture ? { geometricError: 100, children: Array.from({length:48}, (_,i) => ({content:{uri:i+'.glb'}})) }
        : { geometricError: 0, boundingVolume:{sphere:[6378137,0,0,1]}, children:[] };
      return route.fulfill({ headers: { 'access-control-allow-origin':'*' }, json:{asset:{version:'1.1'},geometricError:100,root} });
    }
    if (url.pathname.endsWith('.glb')) {
      const i = Number.parseInt(url.pathname.split('/').pop());
      const matrix = new Matrix4().makeTranslation(6378137, i % 6, Math.floor(i/6));
      const blob = await writeVoxelGlb({gridSize:{x:1,y:1,z:1},unit:{x:1},bbox:{min:[0,0,0]},colorSpace:'linear',
        sparse:{indices:Uint32Array.of(0),colors:Uint32Array.of(0xff225566 + i*1000)}}, null, matrix.toArray());
      return route.fulfill({headers:{'access-control-allow-origin':'*'},contentType:'model/gltf-binary',body:Buffer.from(await blob.arrayBuffer())});
    }
    if (url.hostname !== '127.0.0.1') return route.abort();
    return route.continue();
  });
  await page.goto(service.resolvedUrls.local[0]);
  await page.addStyleTag({content:'#policy-banner {visibility:hidden !important;}'});
  await page.waitForFunction(() => window.tiles && window.getVoxelLodStats);
  await page.click('#model-picker-btn');
  await page.click('[data-model=single-scene]');
  capture = true;
  await page.fill('#single-scene-radius-value','520');
  await page.click('#single-scene-fetch');
  await page.waitForFunction(() => !document.querySelector('#single-scene-fetch').disabled);
  console.log(await page.locator('#single-scene-log').innerText());
  await page.waitForFunction(() => window.singleSceneViewer.voxelizer?.voxelMesh);
  await page.click('.single-scene-res-pill[data-res="256"]');
  await page.waitForFunction(() => window.singleSceneViewer.voxelMeshes[0]?.userData.resolution === 256);
  console.log(await page.locator('#scene-stats').innerText());
  assert.equal(await page.evaluate(() => window.singleSceneViewer.gltfArray.length), 48);
  await page.check('#single-scene-confirm-no-photoreal');
  await page.check('#single-scene-confirm-rights');
  for (const format of ['nbt','schem','schematic','mcfunction','glb']) {
    if (format !== 'glb') await page.selectOption('#single-scene-export-format', format);
    const pending = page.waitForEvent('download');
    await page.click(format === 'glb' ? '#export-glb-btn' : '#single-scene-export-btn');
    const download = await pending;
    assert.ok(download.suggestedFilename().endsWith('.'+format));
    assert.equal(await download.failure(), null);
    console.log(download.suggestedFilename());
    await download.delete();
  }
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  service.httpServer.close();
}
