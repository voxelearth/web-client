import { Group } from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { zipGlbParts } from './glb-archive.js';

// Estimate decoded geometry and texture bytes before Three.js builds its
// contiguous GLB. This is a batching target, never a limit on a single tile.
function estimateTileBytes(tile) {
  let bytes = 0;
  const textures = new Set();
  tile.traverseVisible(node => {
    if (!node.geometry) return;
    for (const attr of Object.values(node.geometry.attributes)) bytes += attr.count * attr.itemSize * attr.array.BYTES_PER_ELEMENT;
    bytes += node.geometry.index?.array.byteLength ?? 0;
    for (const material of [node.material].flat()) {
      for (const value of Object.values(material ?? {})) {
        if (!value?.isTexture || !value.image || textures.has(value)) continue;
        textures.add(value);
        bytes += Math.min(4096, value.image.width) * Math.min(4096, value.image.height) * 4;
      }
    }
  });
  return bytes;
}

export async function writeTileGlb(container, onProgress, checkCanceled, target = 512 * 1024 * 1024, compress = false) {
  const batches = [[]];
  const visible = container.children.filter(tile => tile.visible);
  if (!container.visible || !visible.length) throw new Error('No visible tiles to export');
  let size = 0;
  for (const tile of visible) {
    const bytes = estimateTileBytes(tile);
    if (size && size + bytes > target) {
      batches.push([]);
      size = 0;
    }
    size += bytes;
    batches.at(-1).push(tile);
  }
  container.updateWorldMatrix(true, false);
  const root = new Group();
  root.matrixAutoUpdate = false;
  root.matrix.copy(container.matrixWorld);
  let complete = 0;
  async function encode(i) {
    checkCanceled();
    // Borrow the visible child references, preserving each tile's parent,
    // local transform, and shared resources in the active viewer.
    root.children = batches[i];
    let encoded = 0;
    const exporter = new GLTFExporter();
    exporter.register(() => ({
      writeNode(node) {
        checkCanceled();
        if (node.parent === container) {
          const progress = compress ? (i + .5 * ++encoded / batches[i].length) / batches.length
            : .95 * ++complete / visible.length;
          onProgress?.('Encoding original tiles…', progress);
        }
      }
    }));
    const bytes = await exporter.parseAsync(root, { binary: true, onlyVisible: true, maxTextureSize: 4096 });
    checkCanceled();
    return new Blob([bytes], { type: 'model/gltf-binary' });
  }
  onProgress?.('Encoding original tiles…', 0);
  const result = !compress && batches.length === 1 ? await encode(0) :
    await zipGlbParts(batches.length, encode, (i, f) => {
      checkCanceled();
      if (compress) onProgress?.('Compressing GLB', (i + .5 + .5 * f) / batches.length);
    }, compress);
  checkCanceled();
  onProgress?.('Finalizing download…', 1);
  return result;
}
