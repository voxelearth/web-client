import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import nbt from 'prismarine-nbt';
import { BlobReader, Uint8ArrayWriter, ZipReader } from '@zip.js/zip.js';
import { readFile } from 'node:fs/promises';
import { setExportBlockPalette, buildBlockGrid, writeStructureNBT, writeMcfunction, writeSpongeSchem, writeMCEditSchematic } from '../src/assignToBlocksForGLB.js';
import { SparseGzip } from '../src/sparse-gzip.js';
import { writeStructureGrid, writeMcfunctionZip } from '../src/structure-export.js';
import { buildVoxelExportSurface } from '../src/voxel-export-surface.js';
import { SingleSceneFetcher } from '../src/SingleSceneFetcher.js';

setExportBlockPalette([{ name: 'stone', oklab: { L: .5, a: 0, b: 0 } }]);
const size = 30, counts = new Uint32Array(size ** 3).fill(1), colors = new Float32Array(size ** 3 * 4).fill(.5);
const grid = { gridSize: { x: size, y: size, z: size }, voxelCounts: counts, voxelColors: colors,
  bbox: { min: [-5, 3, 20], max: [10, 18, 35] }, unit: { x: .5, y: .5, z: .5 }, colorSpace: 'srgb' };
const blocks = buildBlockGrid(grid);
assert.equal(blocks.data.length, size ** 3);
const surface = buildVoxelExportSurface(grid, blocks);
assert.equal(surface.stats.triangleCount, 12);
assert.equal(surface.stats.visibleFaceCount, 6 * size ** 2);
assert.equal(surface.geometries[0].groups.length, 1);
assert.equal(Math.max(...surface.geometries[0].uv), size);
assert.equal(Math.min(...surface.geometries[0].uv), -size);
const decode = bytes => nbt.simplify(nbt.parseUncompressed(gunzipSync(bytes)));
const structure = decode(await writeStructureNBT(blocks));
assert.equal(structure.blocks.length, size ** 3);
assert.deepEqual(structure.blocks.at(-1), { pos: [29, 29, 29], state: 0 });
assert.deepEqual(structure.palette, [{ Name: 'minecraft:stone' }]);
const commandZip = await writeMcfunctionZip(blocks, { asBlob: true });
const reader = new ZipReader(new BlobReader(commandZip), { useWebWorkers: false });
const commands = await reader.getEntries();
assert.equal(commands.length, 1);
assert.equal(commands[0].filename, 'structure.mcfunction');
assert.deepEqual(await commands[0].getData(new Uint8ArrayWriter(), { checkSignature: true }), await writeMcfunction(blocks));
await reader.close();
const lines = (await (await writeMcfunction(blocks, { asBlob: true })).text()).split('\n');
assert.equal(lines.length, size ** 3);
assert.equal(lines[8192], 'setblock ~2 ~3 ~9 minecraft:stone');
assert.equal(lines.at(-1), 'setblock ~29 ~29 ~29 minecraft:stone');

// Sparse, non-cubic data checks crop offsets, axes and empty cells.
const sparse = { size: { x: 3, y: 2, z: 5 }, palette: ['stone', 'dirt'], data: new Int32Array(30).fill(-1) };
sparse.data[0] = 1; sparse.data[19] = 0; sparse.data[29] = 1;
const compact = { ...sparse, indices: Uint32Array.of(0, 19, 29), data: Int16Array.of(1, 0, 1) };
assert.deepEqual(gunzipSync(await writeStructureGrid(sparse)), gunzipSync(await writeStructureNBT(compact)));
assert.deepEqual(decode(await writeStructureGrid(compact)).blocks, [
  { pos: [0, 0, 0], state: 1 }, { pos: [1, 0, 3], state: 0 }, { pos: [2, 1, 4], state: 1 }
]);
const sponge = decode(await writeSpongeSchem(compact));
assert.deepEqual(sponge.Palette, { 'minecraft:air': 0, 'minecraft:stone': 1, 'minecraft:dirt': 2 });
assert.deepEqual(sponge.BlockData, Array.from({length: 30}, (_, i) => i === 10 ? 1 : (i === 0 || i === 29 ? 2 : 0)));
assert.deepEqual(sponge, decode(await writeSpongeSchem(sparse)));
const wide = { size: { x: 3, y: 1, z: 1 }, palette: Array.from({length: 130}, (_, i) => 'block_' + i), data: Int16Array.of(126, -1, 129) };
assert.deepEqual(decode(await writeSpongeSchem(wide)).BlockData.map(b => b & 255), [127, 0, 130, 1]);

// Check that XZY slab boundaries and multi-byte IDs do not shift later cells.
const boundary = {
  ...wide, size: { x: 1024, y: 2, z: 1024 },
  indices: Uint32Array.of(1024, 2096127, 1025), data: Int16Array.of(129, 126, 0)
};
const streamed = decode(await writeSpongeSchem(boundary)).BlockData;
assert.equal(streamed.length, 2097153);
assert.deepEqual(streamed.slice(1048575, 1048579).map(b => b & 255), [127, 130, 1, 1]);

// Check each literal, every zero-match length, output buffer rollover and
// zero spans crossing multiple slabs against the independent native decoder.
const gzip = new SparseGzip();
const expected = new Uint8Array(3 * 1024 * 1024);
let cursor = 0;
for (let i = 0; i < 70000; i++) {
  if (i < 1024) { gzip.air(i); cursor += i; }
  expected[cursor++] = i & 255;
  gzip.byte(i & 255);
}
gzip.air(expected.length - cursor);
const compressed = await gzip.finish().arrayBuffer();
assert.deepEqual(new Uint8Array(gunzipSync(new Uint8Array(compressed))), expected);

// Sparse and native dense encoders must produce identical NBT across the
// slab boundary, including XZY reordering, signed byte IDs and VarInts.
const parity = {
  size: { x: 257, y: 17, z: 257 },
  palette: Array.from({ length: 259 }, (_, i) => 'sample_' + i),
  indices: Uint32Array.from({length: 21007}, (_, i) => (i * 3741) % (257 * 17 * 257)),
  data: Int16Array.from({length: 21007}, (_, i) => i % 259)
};
const denseParity = { ...parity, indices: null, data: new Int16Array(257 * 17 * 257).fill(-1) };
parity.indices.forEach((at, j) => { denseParity.data[at] = parity.data[j]; });
assert.deepEqual(gunzipSync(await writeSpongeSchem(parity)), gunzipSync(await writeSpongeSchem(denseParity)));

// Do not truncate positions to 32 bits or allocate a 5-billion-cell array.
const huge = buildBlockGrid({ gridSize: { x: 50000, y: 1, z: 100000 },
  sparse: { indices: Float64Array.of(0, 4999999999), colors: Uint32Array.of(0, 0) } });
assert.equal(huge.indices[1], 4999999999);
assert.deepEqual(decode(await writeStructureGrid(huge)).blocks[1].pos, [49999, 0, 99999]);
// Only the export worker may consume its private, uncropped indices.
const source = { gridSize: { x: 50002, y: 1, z: 100002 },
  sparse: { indices: Float64Array.of(50003, 50002 * 100000 + 50000), colors: Uint32Array.of(0, 0) } };
const expectedCrop = buildBlockGrid(source);
assert.equal(source.sparse.indices[0], 50003);
const owned = { indices: source.sparse.indices.slice(), uniformColor: 0 };
const reused = buildBlockGrid({ ...source, sparse: owned }, { reuseIndices: true });
assert.equal(reused.indices, owned.indices);
assert.deepEqual(reused, expectedCrop);
assert.equal(reused.indices[1], 4999999999);
const archive = await writeSpongeSchem(huge, { asBlob: true });
assert.equal(archive.type, 'application/zip');
const zip = new ZipReader(new BlobReader(archive), { useWebWorkers: false });
const files = await zip.getEntries();
assert.deepEqual(files.map(f => f.filename), ['x0_y0_z0.schem', 'x49999_y0_z99999.schem']);
for (const file of files) assert.deepEqual(decode(await file.getData(new Uint8ArrayWriter())).BlockData, [1]);
await zip.close();
assert.throws(() => buildBlockGrid(grid, { maxCells: 10 }), /too large/);
const nativeGzip = globalThis.CompressionStream;
try {
  globalThis.CompressionStream = undefined;
  assert.deepEqual(decode(await writeStructureNBT(blocks)), structure);
} finally { globalThis.CompressionStream = nativeGzip; }
const realFetch = globalThis.fetch;
let active = 0, peak = 0;
try {
  globalThis.fetch = async url => {
    assert.equal(url, '/legacy.json');
    return new Response(await readFile(new URL('../public/legacy.json', import.meta.url)));
  };
  const states = decode(await writeMCEditSchematic({
    size: { x: 2, y: 1, z: 1 }, data: Int16Array.of(0, 1), palette: ['grass_block', 'granite']
  }));
  assert.deepEqual(states.Blocks, [2, 1]);
  assert.deepEqual(states.Data, [0, 1]);
  const legacyPalette = ['grass_block', 'granite'];
  const legacyParity = { ...parity, palette: legacyPalette, data: parity.data.map(v => v % 2) };
  const legacyDense = { ...denseParity, palette: legacyPalette, data: denseParity.data.map(v => v % 2) };
  assert.deepEqual(gunzipSync(await writeMCEditSchematic(legacyParity)),
    gunzipSync(await writeMCEditSchematic(legacyDense)));
  const legacy = decode(await writeMCEditSchematic(compact));
  assert.deepEqual(legacy.Blocks, Array.from({length: 30}, (_, i) => i === 10 ? 1 : (i === 0 || i === 29 ? 3 : 0)));
  assert.deepEqual(legacy.Data, new Array(30).fill(0));
  assert.deepEqual(legacy, decode(await writeMCEditSchematic(sparse)));
  globalThis.fetch = async value => {
    active++; peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 5)); active--;
    const url = new URL(value);
    assert.equal(url.searchParams.has('key'), false);
    const root = url.pathname.endsWith('root.json') ? { geometricError: 100, children: Array.from({ length: 8 }, (_, i) => ({ content: { uri: `${i}.json` } })) }
      : { content: { uri: `${url.pathname.split('/').pop().split('.')[0]}.glb` } };
    return new Response(JSON.stringify({ root }), { status: 200 });
  };
  const urls = await new SingleSceneFetcher({ concurrency: 2 }).fetch3DTiles(0, 0, null, 20, '', null, 100, 'https://example.org/root.json');
  assert.equal(peak, 2);
  assert.deepEqual(urls, Array.from({ length: 8 }, (_, i) => `https://example.org/${i}.glb`));
} finally { globalThis.fetch = realFetch; }
console.log('Export: greedy surfaces, repeated UVs, occupied bounds, Minecraft round trips, large positions and tiled archives passed.');

// Span several output buffers, including coordinates outside the UTF-8 cache.
{
  const { generateMcfunction } = await import('../src/structure-export.js');
  const sample = { size: { x: 5200, y: 3, z: 4 }, data: new Int16Array(62400), palette: ['stone', 'dirt'] };
  for (let i = 0; i < sample.data.length; i++) sample.data[i] = i % 5 ? i % 2 : -1;
  const origin = { x: -100, y: -64, z: 99 };
  const out = await writeMcfunction(sample, { asBlob: true, origin });
  assert.equal(await out.text(), generateMcfunction(sample, origin));
}

for (const input of [blocks, {size:{x:10000,y:1000,z:1000},indices:Float64Array.of(1,2,9999999999,5000000000,17),data:new Int16Array(5),palette:['stone']}]) {
  const zipped = await writeMcfunctionZip(input, { asBlob:true, commandsPerPart: Math.ceil(input.data.length/3) });
  const parts = new ZipReader(new BlobReader(zipped), {useWebWorkers:false});
  const members = await parts.getEntries();
  assert.deepEqual(members.map(m=>m.filename),['structure-0001.mcfunction','structure-0002.mcfunction','structure-0003.mcfunction']);
  const decoded = [];
  for (const entry of members) decoded.push(new TextDecoder().decode(await entry.getData(new Uint8ArrayWriter(), {checkSignature:true})));
  await parts.close();
  assert.equal(decoded.join('\n'), await (await writeMcfunction(input, { asBlob:true })).text());
}
