import assert from 'node:assert/strict';
import { BoxGeometry, MeshBasicMaterial, Mesh } from 'three';
import { serializeModel } from '../src/voxelize-model.js';
import { WorkerVoxelizer } from '../src/voxelizer.worker.js';

const model = new Mesh(new BoxGeometry(60,45,161), new MeshBasicMaterial({ color: 0x998877 }));
model.rotation.set(.1,.2,.3);
model.updateMatrixWorld();
const modelData = serializeModel(model);
async function build(slice) {
  const worker = new WorkerVoxelizer();
  worker.slice = slice;
  return worker.init({ modelData, voxelSize: 1, needGrid: true, renderMode: 'packed' });
}
const whole = await build();
const { indices, colors } = whole.voxelGrid.sparse;
const expected = new Map(Array.from(indices, (id,i) => [id,colors[i]]));
assert.ok(whole.stats.mesh.visibleFaceCount > 0);
let faces = 0, triangles = 0;
for (let index = 0; index < 3; index++) {
  const section = await build({ index, count: 3 });
  faces += section.stats.mesh.visibleFaceCount;
  triangles += section.stats.mesh.triangleCount;
  const grid = section.voxelGrid.sparse;
  assert.equal(grid.indices.length, section.voxelCount);
  grid.indices.forEach((id,i) => {
    assert.equal(grid.colors[i], expected.get(id));
    assert.ok(expected.delete(id));
  });
}
assert.equal(expected.size,0);
assert.equal(faces,whole.stats.mesh.visibleFaceCount);
assert.equal(triangles,whole.stats.mesh.triangleCount);
console.log('Section geometry and colors match single-worker result');
