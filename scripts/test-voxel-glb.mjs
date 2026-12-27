import assert from 'node:assert/strict';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { Box3, Matrix4, Vector3 } from 'three';
import { writeVoxelGlb } from '../src/voxel-glb.js';
import { buildVoxelExportSurface } from '../src/voxel-export-surface.js';

const matrix = new Matrix4().makeTranslation(123, 4, 17).toArray();
const grid = {
  gridSize: { x: 895, y: 256, z: 895 },
  bbox: { min: [-5, 3, 20] }, unit: { x: .5, y: .5, z: .5 },
  sparse: { indices: new Uint32Array([31, 32, 895 * 256 * 895 - 1]), colors: new Uint32Array([255, 255, 128]) },
};
const blocks = {
  size: { x: 864, y: 256, z: 895 }, offset: { x: 31, y: 0, z: 0 },
  indices: new Uint32Array([0, 1, 864 * 256 * 895 - 1]), data: new Int32Array([0, 0, 1]), palette: ['stone', 'dirt']
};
assert.equal(buildVoxelExportSurface(grid, blocks).stats.visibleFaceCount, 16);
const progress = [];
const blob = await writeVoxelGlb(grid, null, matrix, (_, f) => progress.push(f));
assert.ok(progress.length > 2 && progress.every((p, i) => p >= (progress[i - 1] ?? 0) && p <= 1));
async function parse(blob) {
  const bytes = await blob.arrayBuffer();
  assert.equal(new DataView(bytes).getUint32(8, true), bytes.byteLength);
  return (await new GLTFLoader().parseAsync(bytes, '')).scene;
}
const scene = await parse(blob);
const box = new Box3().setFromObject(scene);
assert.deepEqual(box.min.toArray(), [133.5, 7, 37]);
assert.deepEqual(box.max.toArray(), [565.5, 135, 484.5]);
scene.traverse(node => {
  if (!node.isMesh) return;
  const { index, attributes: { position, color } } = node.geometry;
  assert.equal(index.count, 16 * 6, 'chunk seams should not appear');
  for (let at = 0; at < index.count; at += 3) {
    const a = new Vector3().fromBufferAttribute(position, index.getX(at)).applyMatrix4(node.matrixWorld);
    const b = new Vector3().fromBufferAttribute(position, index.getX(at + 1)).applyMatrix4(node.matrixWorld);
    const c = new Vector3().fromBufferAttribute(position, index.getX(at + 2)).applyMatrix4(node.matrixWorld);
    const center = a.x < 200 ? new Vector3(134, 7.25, 37.25) : new Vector3(565.25, 134.75, 484.25);
    assert.ok(b.sub(a).cross(c.sub(a)).dot(a.clone().sub(center)) > 0, 'outward winding');
    assert.equal(Math.round(color.getX(index.getX(at)) * 255), a.x < 200 ? 255 : 55);
  }
});
const count = 20000;
grid.sparse = { indices: Uint32Array.from({ length: count }, (_, i) => i * 2), colors: new Uint32Array(count) };
const many = await parse(await writeVoxelGlb(grid, null));
let triangles = 0, meshes = 0;
many.traverse(node => {
  if (!node.isMesh) return;
  triangles += node.geometry.index.count / 3;
  meshes++;
});
assert.ok(meshes > 1);
assert.equal(triangles, count * 12);
console.log('Voxel GLB round trip passed: sparse seams, UV grid crop, transforms, winding, colors and multi-batch indices.');

const { BlobReader, BlobWriter, ZipReader } = await import('@zip.js/zip.js');
const zipped = await writeVoxelGlb(grid, null, matrix, null, undefined, true);
const zippedReader = new ZipReader(new BlobReader(zipped), { useWebWorkers: false });
const compressedEntries = await zippedReader.getEntries();
assert.equal(compressedEntries.length, 1);
assert.equal(compressedEntries[0].compressionMethod, 8);
const restored = await compressedEntries[0].getData(new BlobWriter(), { checkSignature: true });
assert.deepEqual(await restored.arrayBuffer(), await (await writeVoxelGlb(grid, null, matrix)).arrayBuffer());
await zippedReader.close();
// Force a small split limit to test ZIP64 without allocating a 4 GiB scene.
const archive = await writeVoxelGlb(grid, null, matrix, null, 2 * 1024 * 1024);
assert.equal(archive.type, 'application/zip');
const reader = new ZipReader(new BlobReader(archive), { useWebWorkers: false });
const entries = await reader.getEntries();
assert.ok(entries.length > 1);
let total = 0;
for (const file of entries) {
  const part = await parse(await file.getData(new BlobWriter()));
  part.traverse(node => { if (node.isMesh) total += node.geometry.index.count / 3; });
}
await reader.close();
assert.equal(total, count * 12);
console.log('Multipart GLB round trip passed for ' + entries.length + ' parts.');

// Three's binary writer needs the browser FileReader interface.
const { BoxGeometry, Group, Mesh, MeshBasicMaterial } = await import('three');
const { writeTileGlb } = await import('../src/tile-glb.js');
globalThis.FileReader ??= class {
  async readAsArrayBuffer(blob) {
    this.result = await blob.arrayBuffer();
    this.onloadend();
  }
};
const tiles = new Group();
tiles.position.set(10, 10, 10);
for (const x of [1, 2, 3]) {
  const mesh = new Mesh(new BoxGeometry(), new MeshBasicMaterial());
  mesh.position.x = x;
  mesh.visible = x !== 2;
  tiles.add(mesh);
}
const raw = await writeTileGlb(tiles, null, () => {}, 1);
const rawZip = new ZipReader(new BlobReader(raw), { useWebWorkers: false });
const rawEntries = await rawZip.getEntries();
assert.equal(rawEntries.length, 2);
for (const [i, file] of rawEntries.entries()) {
  const part = await parse(await file.getData(new BlobWriter()));
  assert.deepEqual(new Box3().setFromObject(part).getCenter(new Vector3()).toArray(), [11 + 2 * i, 10, 10]);
}
await rawZip.close();
assert.ok(tiles.children.every(tile => tile.parent === tiles));
let canceled = false;
await assert.rejects(writeTileGlb(tiles, () => { canceled = true; }, () => {
  if (canceled) throw new Error('Export canceled');
}), /Export canceled/);
console.log('Original tile GLB visibility, parent transforms, split archives and cancellation passed.');
