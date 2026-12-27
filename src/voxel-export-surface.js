import { meshVoxelChunks } from './greedy-mesher.js';
import { iterateVoxelSamples } from './assignToBlocksForGLB.js';
import { SparsePaletteStore } from './sparse-palette-store.js';

const linear = c => Math.round(255 * (c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4));
const lut = Uint8Array.from({ length: 256 }, (_, i) => linear(i / 255));

// Chunk-ordered sparse grids already contain the colors in meshing order.
// Keep just a local 15-bit cell number for each sample and borrow its color
// from the immutable input. Only the current chunk needs expanded material IDs.
// Fall back to the general store if a chunk is revisited or air is explicit.
function groupedGrid(grid, blockGrid, onIndex) {
  const indices = blockGrid ? blockGrid.indices : grid.sparse?.indices;
  if (!indices || !indices.length) return;
  const { x: nx, y: ny, z: nz } = grid.gridSize;
  const { x: width, y: height } = blockGrid?.size ?? grid.gridSize;
  const { x: ox, y: oy, z: oz } = blockGrid?.offset ?? { x: 0, y: 0, z: 0 };
  const store = new SparsePaletteStore(nx, ny, nz);
  const source = blockGrid ? blockGrid.data : grid.sparse.colors;
  const cells = new Uint16Array(indices.length);
  let chunk, last = -1;
  for (let j = 0; j < indices.length; j++) {
    if ((j & 262143) === 0) onIndex?.(j / indices.length);
    if (blockGrid && source[j] < 0) return;
    const i = indices[j], row = Math.floor(i / width), z0 = Math.floor(row / height);
    const x = i - row * width + ox, y = row - z0 * height + oy, z = z0 + oz;
    const cx = x >>> 5, cy = y >>> 5, cz = z >>> 5;
    const key = store.indexer.key(cx, cy, cz);
    if (key !== last) {
      if (store.chunks.has(key)) return;
      chunk = { cx, cy, cz, first: j, used: 0, boundary: null };
      store.chunks.set(key, chunk);
      last = key;
    }
    if (++chunk.used > 32768) return;
    const a = x & 31, b = y & 31, c = z & 31;
    cells[j] = a | (b << 5) | (c << 10);
    // Same six face masks as SparsePaletteStore.set. Neighbor culling reads
    // only these masks, never the temporary material IDs of another chunk.
    if (a && a !== 31 && b && b !== 31 && c && c !== 31) continue;
    const edge = chunk.boundary ??= new Uint32Array(192);
    if (!a || a === 31) edge[(a ? 32 : 0) + c] |= 1 << b;
    if (!b || b === 31) edge[(b ? 96 : 64) + a] |= 1 << c;
    if (!c || c === 31) edge[(c ? 160 : 128) + b] |= 1 << a;
  }
  const ids = new Uint32Array(32768);
  const load = store.loadRows.bind(store);
  const linearInput = grid.colorSpace === 'linear';
  store.loadRows = (chunk, rows, scratch) => {
    const { first, used } = chunk;
    if (blockGrid) {
      for (let i = 0; i < used; i++) ids[i] = 0xff000000 | (source[first + i] + 1);
    } else if (linearInput) {
      for (let i = 0; i < used; i++) ids[i] = 0xff000000 | source[first + i];
    } else {
      for (let i = 0; i < used; i++) {
        const c = source[first + i];
        ids[i] = 0xff000000 | lut[c & 255] | (lut[(c >>> 8) & 255] << 8) | (lut[(c >>> 16) & 255] << 16);
      }
    }
    chunk.cells = cells.subarray(first, first + used);
    chunk.ids = ids;
    const result = load(chunk, rows, scratch);
    chunk.cells = chunk.ids = null;
    return result;
  };
  return store;
}

function indexGrid(grid, blockGrid, options) {
  let indexed = 0;
  const grouped = groupedGrid(grid, blockGrid, f => { indexed = f; options.onIndex?.(f); });
  if (grouped) return grouped;
  const { x: nx, y: ny, z: nz } = grid.gridSize;
  const store = new SparsePaletteStore(nx, ny, nz);
  if (blockGrid) {
    const { size, offset, data, indices } = blockGrid;
    for (let j = 0; j < data.length; j++) {
      if ((j & 262143) === 0) options.onIndex?.(Math.max(indexed, j / data.length));
      if (data[j] < 0) continue;
      const i = indices?.[j] ?? j;
      const row = Math.floor(i / size.x), z = Math.floor(row / size.y);
      store.set(i - row * size.x + offset.x, row - z * size.y + offset.y,
        z + offset.z, 0xff000000 | (data[j] + 1));
    }
  } else if (grid.sparse) {
    const { indices, colors } = grid.sparse;
    for (let j = 0; j < indices.length; j++) {
      if ((j & 262143) === 0) options.onIndex?.(Math.max(indexed, j / indices.length));
      const i = indices[j], c = colors[j];
      const rgb = grid.colorSpace === 'linear' ? c :
        lut[c & 255] | (lut[(c >>> 8) & 255] << 8) | (lut[(c >>> 16) & 255] << 16);
      const row = Math.floor(i / nx), z = Math.floor(row / ny);
      store.set(i - row * nx, row - z * ny, z, 0xff000000 | rgb);
    }
  } else {
    iterateVoxelSamples(grid, ({ x, y, z, r, g, b }) => store.set(x, y, z,
      0xff000000 | linear(r) | (linear(g) << 8) | (linear(b) << 16)));
  }
  return store;
}

export function meshExportGrid(grid, blockGrid, options = {}) {
  const store = indexGrid(grid, blockGrid, options);
  const origin = Array.isArray(grid.bbox.min) ? grid.bbox.min : [grid.bbox.min.x, grid.bbox.min.y, grid.bbox.min.z];
  return meshVoxelChunks(store, { origin, voxelSize: grid.unit.x, ...options });
}

// Let the GLB writer finish a page between chunks. The mesher is synchronous,
// so expose a resumable iterator that stops as soon as the writer needs room.
// Keep the complete neighbor map for seam culling, but release each chunk's
// colors and cell indices after its sweep. Only its boundary bits are reused.
export async function streamExportQuads(grid, blockGrid, options, needsDrain, drain) {
  const store = indexGrid(grid, blockGrid, options);
  const total = store.chunks.size;
  const iterator = store.chunks.values();
  let processed = 0;
  const view = {
    indexer: store.indexer,
    loadRows: store.loadRows.bind(store),
    chunks: {
      size: total,
      *values() {
        for (const chunk of iterator) {
          yield chunk;
          chunk.ids = chunk.cells = null;
          processed++;
          if (needsDrain()) break;
        }
      }
    }
  };
  const callbacks = {
    onQuad: options.onQuad,
    onChunk: () => options.onChunk(processed, total)
  };
  while (processed < total) {
    meshVoxelChunks(view, callbacks);
    if (needsDrain()) await drain(processed / total);
  }
}

export function buildVoxelExportSurface(grid, blockGrid = null) {
  const result = meshExportGrid(grid, blockGrid);
  if (blockGrid) for (const geometry of result.geometries) {
    const { positions: p, colors8, indices } = geometry;
    const uv = new Float32Array(p.length / 3 * 2), byMaterial = new Map();
    for (let q = 0; q < indices.length / 6; q++) {
      const c = q * 16, base = q * 12;
      const material = (colors8[c] | (colors8[c + 1] << 8) | (colors8[c + 2] << 16)) - 1;
      let list = byMaterial.get(material);
      if (!list) { list = []; byMaterial.set(material, list); }
      for (let i = q * 6; i < q * 6 + 6; i++) list.push(indices[i]);
      const axis = [0, 1, 2].find(d => p[base + d] === p[base + 3 + d] && p[base + d] === p[base + 6 + d]);
      const sign = indices[q * 6 + 1] === q * 4 + 1 ? 1 : -1;
      for (let v = 0; v < 4; v++) {
        const at = base + v * 3, x = Math.round((p[at] - p[base]) / grid.unit.x);
        const y = Math.round((p[at + 1] - p[base + 1]) / grid.unit.x), z = Math.round((p[at + 2] - p[base + 2]) / grid.unit.x);
        const pair = axis === 0 ? [sign * z, y] : axis === 1 ? [x, sign * z] : [sign * x, y];
        uv.set(pair, (q * 4 + v) * 2);
      }
    }
    let at = 0;
    geometry.groups = [];
    for (const [materialIndex, list] of byMaterial) {
      geometry.groups.push({ start: at, count: list.length, materialIndex }); indices.set(list, at); at += list.length;
    }
    geometry.uv = uv; delete geometry.colors8;
  }
  return { geometries: result.geometries, stats: result.meshStats, palette: blockGrid?.palette ?? null };
}
