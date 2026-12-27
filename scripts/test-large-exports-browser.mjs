import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { chromium } from 'playwright';

// Run the real module worker and atlas lookup, with no API key or external tiles.
const server = await createServer({ server: { host: '127.0.0.1', port: 0, hmr: false } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ headless: true, args: ['--disable-gpu'] });
  const page = await browser.newPage({ hasTouch: true, serviceWorkers: 'block' });
  await page.route('**/fixture', route => route.fulfill({ contentType: 'text/html', body: '<html></html>' }));
  // Reproduce the cold-start failure when atlas requests are unavailable.
  await page.route('**/vanilla.atlas', route => route.abort());
  await page.route('**/vanilla.png', route => route.request().resourceType() === 'image' ? route.abort() : route.continue());
  await page.goto(server.resolvedUrls.local[0] + 'fixture');
  const results = await page.evaluate(async () => {
    const { VoxelExportSession } = await import('/src/voxel-export.js');
    const session = new VoxelExportSession();
    const count = 2784520, x = 1200, y = 96, z = 1200;
    const indices = new Uint32Array(count), colors = new Uint32Array(count);
    for (let i = 0; i < count; i++) {
      const col = i % x, row = Math.floor(i / x) % z;
      const level = Math.floor(94 * row / (z - 1)) + (i < x * z ? 1 : 0);
      indices[i] = col + x * (level + y * row);
      colors[i] = 0xff000000 | Math.imul((col >> 2) + 256 * (row >> 2), 2654435761);
    }
    const grid = { sparse: { indices, colors }, gridSize: { x,y,z }, unit: { x: 1,y: 1,z: 1 },
      bbox: { min: [0,0,0], max: [x,y,z] }, colorSpace: 'linear', blockMatching: 'packed' };
    const matrix = [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];
    const results = {};
    try {
      await session.run(grid, 'nbt', () => session.dispose());
      throw new Error('Cancellation failed');
    } catch (error) {
      if (error.message !== 'Export canceled') throw error;
    }
    // Exercise the same worker retirement boundary without a GiB fixture.
    session.outputBytes = 1024 ** 3 - 1;
    const startNbt = performance.now(), updates = [];
    const nbt = await session.run(grid, 'nbt', (_, p) => updates.push(p), matrix, true);
    const ms = Math.round(performance.now() - startNbt);
    if (session.worker || session.outputBytes || session.grid) throw new Error('Large export worker was retained');
    const header = [...new Uint8Array(await nbt.slice(0, 4).arrayBuffer())];
    // Check the entire gzip stream without allocating millions of JS objects.
    const reader = nbt.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
    }
    if (bytes < count * 36) throw new Error('Truncated structure');
    results.nbt = { size: nbt.size, ms, header, progress: updates };
    for (const format of ['schem', 'schematic', 'mcfunction', 'glb-color', 'glb-blocks']) {
      const start = performance.now(), progress = [];
      const file = await session.run(grid, format, (_, p) => progress.push(p), matrix, true);
      const header = [...new Uint8Array(await file.slice(0, 4).arrayBuffer())];
      results[format] = { size: file.size, ms: Math.round(performance.now() - start), header, progress };
    }
    session.dispose();
    if (indices.length !== count) throw new Error('Preview grid detached');
    return results;
  });
  for (const [format, { size, ms, header, progress }] of Object.entries(results)) {
    console.log(format, size, 'bytes', ms, 'ms', progress.length, 'updates');
    assert.ok(size > 100);
    const magic = format.startsWith('glb') ? [103,108,84,70] : format === 'mcfunction' ? [115,101,116] : [31,139];
    assert.deepEqual(header.slice(0, magic.length), magic);
    assert.equal(progress.at(-1), 1);
    assert.ok(progress.every((f,i) => f >= (progress[i-1] ?? 0) && f <= 1));
  }
} finally {
  await browser?.close();
  await server.close();
}
