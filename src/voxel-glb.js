import { Matrix4 } from 'three';
import { zipGlbParts } from './glb-archive.js';
import { BLOCKS } from './assignToBlocksForGLB.js';
import { meshExportGrid } from './voxel-export-surface.js';

// All batches share one index pattern. Keep the largest vertex below 65535,
// which glTF reserves for primitive restart in UNSIGNED_SHORT accessors.
const MAX_QUADS = 8192;
const padding = n => (4 - n % 4) % 4;
function checkLength(length) {
  if (length > 0xffffffff) throw new Error('GLB files must be smaller than 4 GiB. Export a smaller area or reduce voxel density.');
}

// Batches and images become immutable Blob parts as soon as they're ready.
// No second scene graph, duplicate index streams, or final contiguous buffer.
export async function writeVoxelGlb(grid, blocks, matrix, onProgress, pageBytes = 0xfe000000) {
  const byMaterial = new Map();
  const limit = blocks ? 2048 : MAX_QUADS;
  const pages = [[]];
  let pageSize = 0;
  const stride = blocks ? 5 : 4;
  const min = grid.bbox.min;
  const origin = Array.isArray(min) ? min : [min.x, min.y, min.z];
  const unit = grid.unit.x;
  const world = matrix ? new Matrix4().fromArray(matrix) : new Matrix4();
  matrix = world.multiply(new Matrix4().makeScale(unit, unit, unit).setPosition(...origin)).toArray();
  function allocate(batch, capacity) {
    const positions = new Float32Array(capacity * 4 * stride);
    const words = new Uint32Array(positions.buffer);
    if (batch.words && batch.count) words.set(batch.words);
    batch.positions = positions;
    batch.words = words;
    batch.capacity = capacity;
    return batch;
  }
  function flush(batch) {
    const count = batch.count;
    if (!count) return;
    const vertices = batch.positions.subarray(0, count * 4 * stride);
    if (pageSize && pageSize + vertices.byteLength > pageBytes) {
      pages.push([]);
      pageSize = 0;
    }
    pages.at(-1).push({ blob: new Blob([vertices]), key: batch.key, count, min: batch.min, max: batch.max });
    pageSize += vertices.byteLength;
    batch.count = 0;
  }

  const point = [0, 0, 0];
  function onQuad(base, d, u, v, plane, i, j, w, h, sign, id) {
    const key = blocks ? (id & 0xffffff) - 1 : 0;
    let batch = byMaterial.get(key);
    if (!batch) {
      batch = allocate({ count: 0, key }, blocks ? 64 : MAX_QUADS);
      byMaterial.set(key, batch);
    }
    if (batch.count === batch.capacity) {
      if (batch.capacity === limit) flush(batch);
      else allocate(batch, batch.capacity * 2);
    }
    if (!batch.count) {
      batch.min = [Infinity, Infinity, Infinity];
      batch.max = [-Infinity, -Infinity, -Infinity];
    }
    const { positions, words } = batch;
    let at = batch.count++ * stride * 4;
    point[d] = plane;
    for (let c = 0; c < 4; c++, at += stride) {
      // Reverse the corner order for back faces so all batches use CCW.
      const corner = sign > 0 ? c : (5 - c) & 3;
      point[u] = i + (corner === 1 || corner === 2 ? w : 0);
      point[v] = j + (corner >= 2 ? h : 0);
      for (let a = 0; a < 3; a++) {
        positions[at + a] = base[a] + point[a];
        if (corner === 0) batch.min[a] = Math.min(batch.min[a], positions[at + a]);
        if (corner === 2) batch.max[a] = Math.max(batch.max[a], positions[at + a]);
      }
      if (blocks) {
        // Axis pairs match the preview shader; use integer voxel distances
        // to avoid UV drift on merged rectangles far from the origin.
        const x = point[u] - i, y = point[v] - j;
        positions[at + 3] = d === 0 ? sign * y : d === 1 ? y : sign * x;
        positions[at + 4] = d === 0 ? x : d === 1 ? sign * x : y;
      } else words[at + 3] = id;
    }
  }

  onProgress?.('Indexing voxel surfaces…', 0);
  let last = -1;
  meshExportGrid(grid, blocks, { onQuad, onChunk(index, total) {
    const fraction = index / total;
    if (fraction - last >= .01) {
      last = fraction;
      onProgress?.('Meshing voxel surfaces…', .08 + fraction * (blocks ? .72 : .88));
    }
  } });
  if (!byMaterial.size) throw new Error('No visible voxels to export');
  for (const batch of byMaterial.values()) {
    flush(batch);
    batch.positions = batch.words = null;
  }
  if (pages.length === 1) return encodePage(pages[0], blocks, matrix, onProgress);

  // A GLB has a 32-bit file length. Keep all parts in the original coordinate
  // system and stream a ZIP64 container instead of truncating any faces.
  const start = blocks ? .8 : .96;
  return zipGlbParts(pages.length, async i => {
    const file = await encodePage(pages[i], blocks, matrix);
    pages[i] = null;
    return file;
  }, (i, fraction) => onProgress?.('Archiving GLB parts', start + (1 - start) * (i + fraction) / pages.length));
}

async function encodePage(page, blocks, matrix, onProgress) {
  const primitives = [], parts = [], bufferViews = [], accessors = [], materials = [];
  const doc = {
    asset: { version: '2.0', generator: 'Voxel Earth' },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, matrix }],
    extensionsUsed: ['KHR_materials_unlit'],
    meshes: [{ primitives }], materials, bufferViews, accessors,
  };
  let length = 0;
  function append(blob, attributes = {}) {
    const byteLength = blob.size;
    const view = bufferViews.push({ buffer: 0, byteOffset: length, byteLength, ...attributes }) - 1;
    parts.push(blob);
    if (padding(byteLength)) parts.push(new Uint8Array(padding(byteLength)));
    length += byteLength + padding(byteLength);
    checkLength(length);
    return view;
  }

  const byCount = new Map(), byMaterial = new Map();
  const stride = blocks ? 5 : 4;
  for (const batch of page) {
    const { count, key } = batch;
    if (!byMaterial.has(key)) {
      byMaterial.set(key, { material: byMaterial.size });
      materials.push({ extensions: { KHR_materials_unlit: {} } });
    }
    const bufferView = append(batch.blob, { byteStride: stride * 4, target: 34962 });
    const attributes = {
      POSITION: accessors.push({ bufferView, componentType: 5126, count: count * 4,
        type: 'VEC3', min: batch.min, max: batch.max }) - 1
    };
    attributes[blocks ? 'TEXCOORD_0' : 'COLOR_0'] = accessors.push({
      bufferView, byteOffset: 12, count: count * 4,
      ...(blocks ? { componentType: 5126, type: 'VEC2' } : { componentType: 5121, type: 'VEC4', normalized: true })
    }) - 1;
    if (!byCount.has(count)) {
      byCount.set(count, accessors.push({ type: 'SCALAR', count: count * 6, componentType: 5123 }) - 1);
    }
    primitives.push({ attributes, indices: byCount.get(count), material: byMaterial.get(batch.key).material });
  }
  const indices = new Uint16Array(Math.max(...byCount.keys()) * 6);
  for (let i = 0, vertex = 0; i < indices.length; i += 6, vertex += 4) {
    indices[i] = indices[i + 3] = vertex;
    indices[i + 1] = vertex + 1;
    indices[i + 2] = indices[i + 4] = vertex + 2;
    indices[i + 5] = vertex + 3;
  }
  const indexView = append(new Blob([indices]), { target: 34963 });
  for (const accessor of byCount.values()) accessors[accessor].bufferView = indexView;
  if (blocks) {
    onProgress?.('Packing block textures…', .8);
    await embedTextures(doc, byMaterial, blocks.palette, append, onProgress);
  }
  onProgress?.('Finalizing GLB…', .99);
  doc.buffers = [{ byteLength: length }];
  const json = new TextEncoder().encode(JSON.stringify(doc));
  const metadataLength = json.length + padding(json.length);
  const fileLength = 28 + metadataLength + length;
  checkLength(fileLength);
  return new Blob([
    new Uint32Array([0x46546c67, 2, fileLength, metadataLength, 0x4e4f534a]),
    json, new Uint8Array(padding(json.length)).fill(32),
    new Uint32Array([length, 0x004e4942]), ...parts
  ], { type: 'model/gltf-binary' });
}

async function embedTextures(doc, batches, palette, append, onProgress) {
  doc.samplers = [{ magFilter: 9728, minFilter: 9728, wrapS: 10497, wrapT: 10497 }];
  doc.images = [];
  doc.textures = [];
  const byName = new Map(BLOCKS.map(block => [block.name, block.uv]));
  const response = await fetch('/vanilla.png');
  if (!response.ok) throw new Error('Unable to load the Minecraft texture atlas');
  const atlas = await createImageBitmap(await response.blob());
  try {
    const canvas = new OffscreenCanvas(16, 16);
    const ctx = canvas.getContext('2d');
    for (const [key, { material }] of batches) {
      const name = palette[key], rect = byName.get(name);
      if (!rect) throw new Error('Missing texture for ' + name);
      ctx.clearRect(0, 0, 16, 16);
      ctx.drawImage(atlas, rect.offsetX * atlas.width, rect.offsetY * atlas.height,
        rect.repeatX * atlas.width, rect.repeatY * atlas.height, 0, 0, 16, 16);
      const png = await canvas.convertToBlob({ type: 'image/png' });
      doc.images.push({ bufferView: append(png), mimeType: 'image/png' });
      doc.textures.push({ sampler: 0, source: material });
      doc.materials[material].name = name;
      doc.materials[material].pbrMetallicRoughness = { baseColorTexture: { index: material }, metallicFactor: 0 };
      onProgress?.('Packing block textures…', .8 + .18 * (material + 1) / batches.size);
    }
  } finally { atlas.close(); }
}
