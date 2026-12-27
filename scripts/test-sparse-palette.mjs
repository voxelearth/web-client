import assert from 'node:assert/strict';
import { meshVoxelChunks } from '../src/greedy-mesher.js';
import { SparsePaletteStore } from '../src/sparse-palette-store.js';
import { makeStore } from './voxel-fixtures.mjs';

// Include a dense chunk, sparse chunks, all six neighbor slabs, a partial
// corner chunk, isolated voxels and mutable scratch reuse across chunks.
const dims = [69,67,65];
const sample = (x,y,z) => {
  const n = (x ^ Math.imul(y, 0x10001) ^ Math.imul(z, 0x31337)) >>> 0;
  const dense = x >= 32 && x < 64 && y >= 32 && y < 64 && z >= 32 && z < 64;
  return dense || n % 53 === 0 || x === y || y === z || x === z ? (0xff000000 | n) >>> 0 : 0;
};
const baseline = makeStore(...dims, sample);
const sparse = new SparsePaletteStore(...dims);
for (const { cx,cy,cz,data } of baseline.chunks.values()) {
  for (let i = data.length - 1; i >= 0; i--) if (data[i]) {
    sparse.set(cx*32 + (i&31), cy*32 + ((i>>>5)&31), cz*32 + (i>>>10), data[i]);
  }
}
for (const packed of [false,true]) {
  const expected = meshVoxelChunks(baseline, { packed });
  assert.deepEqual(meshVoxelChunks(sparse, { packed }), expected);
}
const far = new SparsePaletteStore(32769, 32123, 10000);
far.set(32767, 32122, 9999, 1);
far.set(32768, 32122, 9999, 1);
assert.equal(meshVoxelChunks(far).meshStats.visibleFaceCount, 10);
console.log('Sparse palette masks match dense geometry and packed descriptors, including wide grids.');
