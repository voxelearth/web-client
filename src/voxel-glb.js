import { Matrix4 } from 'three';
import { createGlbArchive } from './glb-archive.js';
import { BLOCKS } from './assignToBlocksForGLB.js';
import { streamExportQuads } from './voxel-export-surface.js';

// All batches share one index pattern. Keep the largest vertex below 65535,
// which glTF reserves for primitive restart in UNSIGNED_SHORT accessors.
const MAX_QUADS = 16383;
const padding = n => (4 - n % 4) % 4;
function checkLength(length) {
  if (length > 0xffffffff) throw new Error('GLB files must be smaller than 4 GiB. Export a smaller area or reduce voxel density.');
}

// Batches and images become immutable Blob parts as soon as they're ready.
// No second scene graph, duplicate index streams, or final contiguous buffer.
export async function writeVoxelGlb(grid, blocks, matrix, onProgress, pageBytes, compress = false) {
  const byMaterial = new Map();
  // Each material has its own growable vertex buffer. Use the full 16-bit
  // range for small palettes, but keep the working set bounded on city scenes.
  const materials = blocks?.palette.length ?? 1;
  const limit = materials <= 8 ? MAX_QUADS : materials <= 32 ? 4096 : 2048;
  // Keep ordinary downloads as single GLBs. For very large captures use
  // smaller independently loadable parts before hitting browser Blob limits.
  const samples = blocks?.data.length ?? grid.sparse?.indices.length ?? 0;
  const smallPage = 64 * 1024 ** 2;
  pageBytes ??= samples > 40_000_000 ? smallPage : 1152 * 1024 ** 2;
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

  // Batch by material. The common case of a single material (all colored
  // exports) can reuse the active writer without a map lookup for each face.
  let current;
  function onQuad(base, d, u, v, plane, i, j, w, h, sign, id) {
    const key = blocks ? (id & 0xffffff) - 1 : 0;
    let batch = current?.key === key ? current : byMaterial.get(key);
    if (!batch) {
      batch = allocate({ count: 0, key }, blocks ? 64 : MAX_QUADS);
      byMaterial.set(key, batch);
    }
    current = batch;
    if (batch.count === batch.capacity) {
      if (batch.capacity === limit) flush(batch);
      else allocate(batch, Math.min(limit, batch.capacity * 2));
    }
    if (!batch.count) {
      batch.min = [Infinity, Infinity, Infinity];
      batch.max = [-Infinity, -Infinity, -Infinity];
    }
    const { positions: p, words, min, max } = batch;
    const a = batch.count++ * stride * 4;
    const b = a + stride, c = b + stride, e = c + stride;
    const depth = base[d] + plane;
    const lo = base[u] + i, bottom = base[v] + j;
    // Reverse the U axis on back faces to preserve counterclockwise winding.
    const x0 = sign > 0 ? 0 : w, x1 = w - x0;
    p[a + d] = p[b + d] = p[c + d] = p[e + d] = depth;
    p[a + u] = p[e + u] = lo + x0;
    p[b + u] = p[c + u] = lo + x1;
    p[a + v] = p[b + v] = bottom;
    p[c + v] = p[e + v] = bottom + h;
    min[d] = Math.min(min[d], depth);
    min[u] = Math.min(min[u], lo);
    min[v] = Math.min(min[v], bottom);
    max[d] = Math.max(max[d], depth);
    max[u] = Math.max(max[u], lo + w);
    max[v] = Math.max(max[v], bottom + h);
    if (!blocks) {
      words[a + 3] = words[b + 3] = words[c + 3] = words[e + 3] = id;
    } else {
      // Match the preview shader's orientation and repeat once per cell.
      const horizontal = d === 2 ? 3 : 4, vertical = 7 - horizontal;
      const scale = d === 0 ? 1 : sign;
      p[a + horizontal] = p[e + horizontal] = scale * x0;
      p[b + horizontal] = p[c + horizontal] = scale * x1;
      p[a + vertical] = p[b + vertical] = 0;
      p[c + vertical] = p[e + vertical] = d === 0 ? sign * h : h;
    }
  }

  onProgress?.('Indexing voxel surfaces…', 0);
  let last = -1;
  let archive;
  async function drain(fraction) {
    // A stored ZIP would retain the size problem of the raw GLB. Compress
    // multipart downloads even when the single-file option was left raw.
    archive ??= await createGlbArchive(true, pageBytes <= smallPage);
    while (pages.length > 1) {
      const page = pages.shift();
      onProgress?.('Compressing GLB parts…', .08 + fraction * .9);
      await archive.add(await encodePage(page, blocks, matrix));
    }
  }
  await streamExportQuads(grid, blocks, {
    onQuad,
    onIndex: fraction => onProgress?.('Indexing voxel surfaces…', fraction * .08),
    onChunk(index, total) {
      const fraction = index / total;
      if (fraction - last >= .01) {
        last = fraction;
        onProgress?.('Meshing voxel surfaces…', .08 + fraction * (archive ? .9 : blocks ? .72 : .88));
      }
    },
  }, () => pages.length > 1, drain);
  if (!byMaterial.size) throw new Error('No visible voxels to export');
  for (const batch of byMaterial.values()) {
    flush(batch);
    batch.positions = batch.words = null;
  }
  if (pages.length > 1) await drain(1);
  if (!archive && !compress) return encodePage(pages[0], blocks, matrix, onProgress);
  const start = archive ? .98 : blocks ? .8 : .96;
  archive ??= await createGlbArchive(true);
  await archive.add(await encodePage(pages[0], blocks, matrix),
    fraction => onProgress?.('Compressing GLB', start + (1 - start) * fraction));
  return archive.close();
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

// The palette snapshot owns each UV rectangle. Reuse PNGs across repeated
// exports and ZIP pages without retaining superseded palette snapshots.
const blockImages = new WeakMap();

async function embedTextures(doc, batches, palette, append, onProgress) {
  doc.samplers = [{ magFilter: 9728, minFilter: 9728, wrapS: 10497, wrapT: 10497 }];
  doc.images = [];
  doc.textures = [];
  const byName = new Map(BLOCKS.map(block => [block.name, block.uv]));
  const textures = Array.from(batches, ([key, { material }]) => {
    const name = palette[key], rect = byName.get(name);
    if (!rect) throw new Error('Missing texture for ' + name);
    return { material, name, rect };
  });
  const missing = textures.filter(t => !blockImages.has(t.rect));
  if (missing.length) {
    const response = await fetch('/vanilla.png');
    if (!response.ok) throw new Error('Unable to load the Minecraft texture atlas');
    const atlas = await createImageBitmap(await response.blob());
    try {
      // Encode a bounded set concurrently, then append in material order.
      const canvases = Array.from({ length: Math.min(8, missing.length) }, () => new OffscreenCanvas(16, 16));
      for (let i = 0; i < missing.length; i += canvases.length) {
        await Promise.all(missing.slice(i, i + canvases.length).map(async ({ rect }, index) => {
          const canvas = canvases[index], ctx = canvas.getContext('2d');
          ctx.clearRect(0, 0, 16, 16);
          ctx.drawImage(atlas, rect.offsetX * atlas.width, rect.offsetY * atlas.height,
            rect.repeatX * atlas.width, rect.repeatY * atlas.height, 0, 0, 16, 16);
          blockImages.set(rect, await canvas.convertToBlob({ type: 'image/png' }));
        }));
        onProgress?.('Packing block textures…', .8 + .18 * Math.min(1, (i + canvases.length) / missing.length));
      }
    } finally { atlas.close(); }
  }
  for (const { material, name, rect } of textures) {
    doc.images.push({ bufferView: append(blockImages.get(rect)), mimeType: 'image/png' });
    doc.textures.push({ sampler: 0, source: material });
    doc.materials[material].name = name;
    doc.materials[material].pbrMetallicRoughness = { baseColorTexture: { index: material }, metallicFactor: 0 };
  }
}
