import assert from 'node:assert/strict';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial } from 'three';
import { SparseHits } from '../src/sparse-hits.js';
import { serializeModel } from '../src/voxelize-model.js';
import { WorkerVoxelizer } from '../src/voxelizer.worker.js';

// The slot index widens above a 64k hash table. Test both sides of
// promotion, a page boundary, and reuse after releasing sampled pages.
const raster = new SparseHits();
const offset = 2 ** 38 + 2 ** 20 - 131;
for (let n = 0; n < 70000; n++) assert.ok(raster.setIfCloser(offset + n, n, 0.25));
for (let n = 0; n < 70000; n++) {
  assert.ok(!raster.setIfCloser(offset + n, 0, 0.25));
  assert.ok(raster.setIfCloser(offset + n, n + 1, 0.25 - Number.EPSILON));
}
let visited = 0;
raster.drain((key, tri, distance) => {
  assert.equal(key, offset + visited++);
  assert.equal(tri, key - offset + 1);
  assert.equal(distance, 0.25 - Number.EPSILON);
});
assert.equal(visited, 70000);
assert.equal(raster.size, 0);
assert.equal(raster.pages.size, 0);
assert.ok(raster.setIfCloser(0, 0, 0));

// Place the same small textured cube at both ends of a 68-billion-cell
// coordinate range. The far cube's occupied indices require 64-bit storage.
const group = new Group();
const side = 1 / 256;
for (const start of [0, 1]) {
  const mesh = new Mesh(new BoxGeometry(side, side, side), new MeshBasicMaterial());
  mesh.position.setScalar(start + side / 2);
  group.add(mesh);
}
const modelData = serializeModel(group);
for (const mat of modelData.materials) mat.map = { imageUuid: 'checker' };
modelData.imageDatas = [['checker', { width: 2, height: 2, data: new Uint8Array([
  255, 0, 0, 128, 0, 255, 0, 128,
  0, 0, 255, 128, 255, 255, 255, 128,
]) }]];
const result = await new WorkerVoxelizer().init({ modelData, voxelSize: 1 / 4096, needGrid: true, renderMode: 'packed' });
const { indices, colors } = result.voxelGrid.sparse;
assert.ok(indices instanceof Float64Array);
assert.ok(indices.some(i => i > 2 ** 32));
assert.equal(new Set(indices).size, result.voxelCount);
assert.ok(colors.every(c => (c >>> 24) === 128));
assert.ok(new Set(colors).size > 1);
assert.ok(result.packedChunks.length > 1);
console.log('Sparse hash promotion, replacement, release and high-address textured preview passed.');
