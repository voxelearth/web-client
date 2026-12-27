import assert from 'node:assert/strict';
import { batchPackedVoxelChunks } from '../src/packed-voxel-batching.js';
import { meshVoxelChunks } from '../src/greedy-mesher.js';
import { makeStore } from './voxel-fixtures.mjs';

// Exercise all 32 occupancy bits across a seam, including a full row and
// isolated bits 0 and 31. Sparse export stores reuse the same decode buffer.
const sample = (x, y, z) => y === 0 || (x % 32 === 31 && z % 3) || (x % 32 === 0 && y === 3)
  ? (0xff000000 | x << 8 | y << 16 | z) >>> 0 : 0;
const store = makeStore(70, 5, 34, sample);
const scratch = new Uint32Array(32 ** 3);
for (const packed of [false, true]) {
  const baseline = meshVoxelChunks(store, { packed });
  const shared = meshVoxelChunks({ ...store, readChunk(chunk) {
    scratch.set(chunk.data);
    return scratch;
  } }, { packed });
  assert.deepEqual(shared, baseline);
}

// Uniform faces have no atlas. Their descriptor budget must still be
// enforced, including for scenes wider than the shader's coordinate range.
const solid = makeStore(32 * 5, 1, 1, () => 0xff123456);
const { packedChunks } = meshVoxelChunks(solid, { packed: true });
const batches = batchPackedVoxelChunks(packedChunks, 2048 ** 2, 9);
assert.deepEqual(batches.map(b => b.quadCount), [9, 8, 5]);
assert.ok(batches.every(b => !b.atlas));
const distant = packedChunks.map((chunk, index) => {
  const move = p => [p[0] + (index > 1 ? 32768 : 0), p[1], p[2]];
  return { ...chunk, bounds: { min: move(chunk.bounds.min), max: move(chunk.bounds.max) } };
});
const wide = batchPackedVoxelChunks(distant);
assert.deepEqual(wide.map(b => b.quadCount), [9, 13]);
assert.deepEqual(wide.map(b => b.bounds.min[0]), [0, 32832]);
assert.deepEqual(wide.map(b => b.bounds.max[0]), [64, 32928]);
assert.deepEqual([...wide[1].chunkOffsets], [0,0,0,0,1,1,1,1,2,2,2,2,2]);
console.log('Preview row masks, reusable export buffers, draw budgets and distant chunks passed.');
