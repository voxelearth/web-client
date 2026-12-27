import assert from 'node:assert/strict';
import { BoxGeometry, MeshBasicMaterial, Mesh } from 'three';
import { serializeModel } from '../src/voxelize-model.js';
import { WorkerVoxelizer } from '../src/voxelizer.worker.js';
import { SparseHits } from '../src/sparse-hits.js';

// Compare page growth, repeated hits, ties and >32-bit addresses to a simple map.
const reference = new Map(), hits = new SparseHits();
for (const offset of [0, 2 ** 32, 2 ** 44]) {
  for (let i = 0; i < 50000; i++) {
    const key = offset + ((i * 131071) % 17573) + (1 << 20) - 5000;
    const distance = i % 5;
    const closer = !reference.has(key) || reference.get(key)[1] > distance;
    if (closer) reference.set(key, [i, distance]);
    assert.equal(hits.setIfCloser(key, i, distance), closer);
  }
}
assert.equal(hits.size, reference.size);
hits.forEach((key, tri, d) => {
  assert.deepEqual(reference.get(key), [tri,d]);
  reference.delete(key);
});
assert.equal(reference.size, 0);

const modelData = serializeModel(new Mesh(new BoxGeometry(895,96,895), new MeshBasicMaterial({ color: 0x998877 })));
const result = await new WorkerVoxelizer().init({ modelData, voxelSize: 1, needGrid: true, renderMode: 'packed' });
assert.equal(result.voxelCount, 1938194);
assert.equal(result.voxelGrid.sparse.indices.length, result.voxelCount);
assert.equal(result.voxelGrid.sparse.colors.length, result.voxelCount);
assert.ok(result.voxelGrid.sparse.colors.every(c => c === result.voxelGrid.sparse.colors[0]));
console.log(result.voxelCount, 'voxel shell in', Math.round(result.stats.totalMs), 'ms');
