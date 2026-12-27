import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { buildBlockGrid, setExportBlockPalette, writeStructureNBT, writeSpongeSchem, writeMCEditSchematic, writeMcfunction } from '../src/assignToBlocksForGLB.js';

// Reproduce the failing voxel count and ~895-wide terrain. Spread the
// occupied cells across >50M positions (historical desktop limit).
const count = 1453800;
const gridSize = { x: 895, y: 96, z: 895 };
const cells = gridSize.x * gridSize.y * gridSize.z;
const indices = Uint32Array.from({ length: count }, (_, i) => Math.floor(i * (cells - 1) / (count - 1)));
const colors = Uint32Array.from(indices, i => (i * 2654435761) | 0xff000000);
setExportBlockPalette([
  { name: 'stone', oklab: { L: .5, a: 0, b: 0 } },
  { name: 'dirt', oklab: { L: .3, a: .1, b: .08 } }
]);
const started = performance.now();
const blocks = buildBlockGrid({ gridSize, sparse: { indices, colors }, colorSpace: 'linear', blockMatching: 'packed' });
const report = {
  environment: `Node ${process.version}, synthetic two-color terrain, compression included`,
  count, gridSize, cells, matchMs: performance.now() - started,
  storageBytes: blocks.data.byteLength + blocks.indices.byteLength,
  exports: {}
};
assert.equal(blocks.data.length, count);
assert.deepEqual(blocks.size, gridSize);

const realFetch = globalThis.fetch;
try {
  globalThis.fetch = async url => {
    assert.equal(url, '/legacy.json');
    return new Response(await readFile(new URL('../public/legacy.json', import.meta.url)));
  };
  for (const write of [writeStructureNBT, writeSpongeSchem, writeMCEditSchematic, writeMcfunction]) {
    let last = 0;
    const start = performance.now();
    const result = await write(blocks, { asBlob: true, onProgress(p) { assert(p >= last && p <= 1); last = p; } });
    report.exports[write.name] = { ms: performance.now() - start, bytes: result.size };
    assert.equal(last, 1);
    assert(result.size > 0);
  }
} finally { globalThis.fetch = realFetch; }

await mkdir('output/playwright', { recursive: true });
await writeFile('output/playwright/export-benchmark.json', JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
