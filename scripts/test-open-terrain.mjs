import { resolve } from 'node:path';
// npm run build && node scripts/test-open-terrain.mjs
// Public domain USGS 3DEP elevations, Twin Peaks, San Francisco. No external
// imagery or Google content is loaded. The local test server converts the DEM
// to georeferenced GLB tiles and drives the production UI through Playwright.
import assert from 'node:assert/strict';
import { open, stat } from 'node:fs/promises';
import { preview } from 'vite';
import { chromium } from 'playwright';
import { Box3, BufferGeometry, Float32BufferAttribute, Mesh, MeshBasicMaterial, Vector3 } from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';

const density = Number(process.env.VOXEL_DENSITY || 256);
const target = process.env.VOXEL_BASE_URL;
const radius = Number(process.env.VOXEL_RADIUS || 520);
assert.ok(radius >= 20 && radius <= 3000, 'USGS fixture covers radii up to 3000 m');
const lat = 37.755, lon = -122.447;
const span = radius > 2000 ? 1200 : radius > 1100 ? 800 : radius > 650 ? 480 : 320;
const width = span + 1;
const bbox = span === 1200 ? '-122.4845,37.725,-122.4095,37.785'
  : span === 800 ? '-122.472,37.735,-122.422,37.775'
  : span === 480 ? '-122.462,37.743,-122.432,37.767' : '-122.457,37.747,-122.437,37.763';
const source = `https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage?bbox=${bbox}&bboxSR=4326&imageSR=4326&format=tiff&pixelType=F32&compression=NONE&size=${width},${width}&adjustAspectRatio=false&f=image`;
const response = await fetch(source, { signal: AbortSignal.timeout(60000) });
assert.ok(response.ok, 'USGS returned ' + response.status);
const tiff = Buffer.from(await response.arrayBuffer());

// Decode only the uncompressed little-endian, tiled, single-band float layout
// requested above. Reject server/format changes rather than using dummy heights.
assert.equal(tiff.readUInt32LE(0), 0x2a4949);
const ifd = tiff.readUInt32LE(4), tags = new Map();
for (let i = 0; i < tiff.readUInt16LE(ifd); i++) {
  const start = ifd + 2 + i * 12;
  tags.set(tiff.readUInt16LE(start), tiff.readUInt32LE(start + 8));
}
assert.deepEqual([256,257,258,259,277,339].map(k => tags.get(k)), [width,width,32,1,1,3]);
const tw = tags.get(322), th = tags.get(323), offsets = tags.get(324);
assert.ok(tw && th && offsets);
function point(x, y) {
  const tile = Math.floor(x/tw) + Math.ceil(width/tw) * Math.floor(y/th);
  const height = tiff.readFloatLE(tiff.readUInt32LE(offsets + tile * 4) + ((y % th) * tw + x % tw) * 4);
  assert.ok(height > -50 && height < 500, 'Missing or invalid San Francisco elevation');
  const phi = (lat + (span/2-y)*(.016*span/320)/width) * Math.PI/180;
  const lambda = (lon + (x-span/2)*(.020*span/320)/width) * Math.PI/180;
  const e2 = 0.00669437999014, n = 6378137 / Math.sqrt(1 - e2 * Math.sin(phi)**2);
  const r = (n + height) * Math.cos(phi);
  return new Vector3(r*Math.cos(lambda), r*Math.sin(lambda), (n*(1-e2)+height)*Math.sin(phi));
}

// Three's binary writer uses the browser FileReader API.
globalThis.FileReader ??= class {
  async readAsArrayBuffer(blob) { this.result = await blob.arrayBuffer(); this.onloadend(); }
};
const children = [], tiles = new Map();
for (let j = 0; j < span; j += 40) for (let i = 0; i < span; i += 40) {
  const start = point(i+20, j+20), vertices = [], indices = [], box = new Box3();
  for (let y = 0; y <= 40; y++) for (let x = 0; x <= 40; x++) {
    const p = point(i+x,j+y);
    box.expandByPoint(p);
    vertices.push(...p.sub(start).toArray());
    const k = x + 41*y;
    if (x && y) indices.push(k-42,k-1,k,k-42,k,k-41);
  }
  const center = box.getCenter(new Vector3()), radius = center.distanceTo(box.max);
  const name = 'dem-' + i + '-' + j + '.glb';
  children.push({ boundingVolume: { sphere: [...center.toArray(),radius] }, geometricError: 0, content: {uri:name} });
  tiles.set(name, async () => {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute(vertices, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    const mesh = new Mesh(geometry, new MeshBasicMaterial({color:0x63865c}));
    mesh.position.copy(start);
    return Buffer.from(await new GLTFExporter().parseAsync(mesh, { binary:true }));
  });
}
const service = target ? null : await preview({ preview: { host:'127.0.0.1', port:0, open:false } });
let browser;
try {
  browser = await chromium.launch({ downloadsPath: process.env.VOXEL_DOWNLOAD_DIR ? resolve(process.env.VOXEL_DOWNLOAD_DIR) : undefined, args:['--use-angle=swiftshader','--enable-unsafe-swiftshader','--disable-gpu'] });
  const page = await browser.newPage({ serviceWorkers:'block', viewport:{width:960,height:640} });
  page.setDefaultTimeout(300000);
  const errors = [];
  page.on('pageerror', e => { errors.push(e.message); console.error(e.message); });
  let capture = false;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    const headers = {'access-control-allow-origin':'*'};
    if (url.pathname.endsWith('/root.json')) {
      const root = capture ? { geometricError:25, children, content:{uri:'coarse.glb'} }
        : { geometricError:0, boundingVolume:{sphere:[6378137,0,0,1]}, children:[] };
      return route.fulfill({ headers, json:{asset:{version:'1.1'},geometricError:25,root} });
    }
    const tile = tiles.get(url.pathname.split('/').pop());
    if (tile) return route.fulfill({headers,contentType:'model/gltf-binary',body:await tile()});
    if (url.origin !== new URL(target || service.resolvedUrls.local[0]).origin) return route.abort();
    return route.continue();
  });
  await page.goto(target || service.resolvedUrls.local[0]);
  await page.addStyleTag({content:'#policy-banner {visibility:hidden !important;}'});
  await page.waitForFunction(() => window.tiles && window.getVoxelLodStats);
  await page.click('#model-picker-btn');
  await page.click('[data-model=single-scene]');
  capture = true;
  await page.fill('#single-scene-coords', lat + ',' + lon);
  await page.fill('#single-scene-radius-value',String(radius));
  await page.fill('#single-scene-sse-value','20');
  await page.fill('#single-scene-res-input', String(density));
  await page.locator('#single-scene-res-input').press('Enter');
  for (const [id, value] of [['radius',String(radius)],['sse','20'],['res-fine',String(density)]]) {
    assert.equal(await page.inputValue('#single-scene-' + id), value);
  }
  const started = performance.now();
  await page.click('#single-scene-fetch');
  await page.waitForFunction(() => !document.querySelector('#single-scene-fetch').disabled);
  console.log('Capture', performance.now()-started, await page.locator('#single-scene-log').innerText());
  const scene = await page.evaluate(() => {
    const v = window.singleSceneViewer;
    v.renderer.render(v.scene, v.camera);
    const gl = v.renderer.getContext();
    const pixels = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
    gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    const drawn = pixels.some((value,i) => i%4 !== 3 && value !== pixels[i%4]);
    return { drawn,
      triangles: v.renderer.info.render.triangles, tiles:v.gltfArray.length, voxels:v.voxelizer.voxelCount, grid:v.voxelizer._voxelGrid.gridSize,
      density:v.voxelMeshes[0].userData.resolution, ms:v.voxelizer.stats.totalMs };
  });
  console.log('USGS 3DEP', scene);
  assert.ok(scene.drawn);
  assert.ok(scene.tiles > 0 && scene.tiles < tiles.size);
  assert.equal(scene.density,density);
  assert.ok(scene.voxels > 0);
  assert.equal(await page.locator('#scene-full-detail, #scene-detail-row').count(), 0);
  await page.evaluate(async () => {
    const v = window.singleSceneViewer, root = v.voxelMeshes[0];
    const grid = v.voxelizer._voxelGrid;
    const check = () => {
      if (!root.visible || !root.children.length || root.children.some(c => !c.visible || c.userData.overview)
          || v.scene.getObjectByName('buildingOverview') || grid !== v.voxelizer._voxelGrid)
        throw new Error('Completed scene did not retain full detail');
    };
    check();
    const position = v.camera.position.clone();
    for (const scale of [.65, 1.2, 1]) {
      v.camera.position.copy(position).sub(v.controls.target).multiplyScalar(scale).add(v.controls.target);
      v.controls.update();
      await new Promise(requestAnimationFrame);
      check();
    }
  });
  await page.check('#single-scene-confirm-no-photoreal');
  await page.check('#single-scene-confirm-rights');
  for (const type of ['nbt','schem','schematic','mcfunction','mcfunction-zip','colored','textured','original']) {
    if (process.env.VOXEL_FORMATS && !process.env.VOXEL_FORMATS.split(',').includes(type)) continue;
    const glb = ['colored','textured','original'].includes(type);
    if (glb && process.env.VOXEL_GLB_ZIP === '1') await page.check('#scene-glb-zip');
    if (!glb) await page.selectOption('#single-scene-export-format',type);
    if (type === 'textured') {
      await page.evaluate(() => window.singleSceneViewer.setMinecraftEnabled(true));
      await page.waitForFunction(() => window.singleSceneViewer.voxelMeshes[0].userData.__mcApplied);
    }
    if (type === 'original') {
      await page.evaluate(() => document.querySelector('#toggle-vox').click());
      await page.waitForFunction(() => !window.singleSceneViewer.voxelMeshes[0].visible);
    }
    console.log("Starting", type);
    const dt = performance.now();
    const pending = page.waitForEvent('download');
    await page.click(glb ? '#export-glb-btn' : '#single-scene-export-btn');
    const download = await pending;
    assert.equal(await download.failure(),null);
    const downloadMs = Math.round(performance.now() - dt);
    const archive = download.suggestedFilename().endsWith('.zip');
    assert.ok(archive || download.suggestedFilename().endsWith('.' + (glb ? 'glb' : type)));
    const file = await download.path(), size = (await stat(file)).size;
    const handle = await open(file,'r');
    const header = Buffer.alloc(12);
    try { await handle.read(header,0,12,0); } finally { await handle.close(); }
    if (type === 'mcfunction-zip') assert.equal(download.suggestedFilename(), 'structure.mcfunction.zip');
    if (glb && process.env.VOXEL_GLB_ZIP === '1') assert.ok(archive);
    if (archive) assert.equal(header.readUInt32LE(0),0x04034b50);
    else if (glb) {
      assert.equal(header.toString('ascii',0,4),'glTF');
      assert.equal(header.readUInt32LE(8),size);
      // Read only GLB metadata, even for files that approach 4 GiB.
      const glbFile = await open(file, 'r');
      try {
        const chunk = Buffer.alloc(8);
        await glbFile.read(chunk, 0, 8, 12);
        assert.equal(chunk.readUInt32LE(4), 0x4e4f534a);
        const json = Buffer.alloc(chunk.readUInt32LE(0));
        await glbFile.read(json, 0, json.length, 20);
        const doc = JSON.parse(json.toString());
        const primitives = doc.meshes.flatMap(mesh => mesh.primitives);
        assert.ok(primitives.length);
        if (type === 'original') assert.equal(doc.meshes.length, scene.tiles);
        for (const view of doc.bufferViews) {
          assert.ok((view.byteOffset || 0) + view.byteLength <= doc.buffers[view.buffer].byteLength);
        }
        if (type !== 'original') for (const { attributes, indices } of primitives) {
          const positions = doc.accessors[attributes.POSITION];
          assert.ok(positions.count <= 65535);
          assert.equal(positions.count * 1.5, doc.accessors[indices].count);
          assert.ok(attributes[type === 'colored' ? 'COLOR_0' : 'TEXCOORD_0'] != null);
        }
        if (type === 'textured') assert.ok(doc.images?.length);
        console.log(type, primitives.length, 'GLB primitives');
      } finally { await glbFile.close(); }
    } else if (type === 'mcfunction') assert.equal(header.toString('ascii',0,8),'setblock');
    else assert.equal(header.readUInt16BE(0),0x1f8b);
    console.log(type, download.suggestedFilename(), size, 'bytes', downloadMs, 'ms');
    await download.delete();
  }
  assert.deepEqual(errors,[]);
} finally {
  await browser?.close();
  service?.httpServer.close();
}
