import { createPackedChunkWriter } from './packed-voxel-format.js';

// Each row holds up to 32 occupied cells along the in-plane U axis.
// The extra slice at either end holds the facing slab of the next chunk.
// Comparing a pair of slices culls internal faces 32 cells at a time.
function sweepRows(rows, size, dims, data, packed, emit, visible) {
  const strides = [1, size, size * size];
  let faces = 0;
  for (let d = 0; d < 3; d++) {
    const u = (d + 1) % 3, v = (d + 2) % 3;
    const du = strides[u], dv = strides[v], dd = strides[d];
    const axis = rows[d], height = dims[v];
    for (let sign = -1; sign <= 1; sign += 2) {
      const step = sign * size;
      for (let slice = 0; slice < dims[d]; slice++) {
        const start = (slice + 1) * size;
        let any = 0;
        for (let j = 0; j < height; j++) {
          const bits = axis[start + j] & ~axis[start + j + step];
          visible[j] = bits;
          any |= bits;
        }
        if (!any) continue;
        for (let j = 0; j < height; j++) {
          let bits = visible[j];
          while (bits) {
            // Isolate the lowest set bit, then the first zero of the run.
            // All 32 bits set is special because JavaScript shifts modulo 32.
            const i = 31 - Math.clz32(bits & -bits);
            const after = ~(bits >>> i);
            let w = after ? 31 - Math.clz32(after & -after) : 32;
            const at = slice * dd + j * dv + i * du;
            const id = data[at];
            // Packed previews store per-cell colors in an atlas. GLB and
            // conventional meshes only merge cells sharing one material.
            if (!packed) {
              for (let k = 1; k < w; k++) if (data[at + k * du] !== id) { w = k; break; }
            }
            const run = (0xffffffff >>> (32 - w)) << i;
            let h = 1;
            grow: while (j + h < height && (visible[j + h] & run) === run) {
              if (!packed) {
                const row = at + h * dv;
                for (let k = 0; k < w; k++) if (data[row + k * du] !== id) break grow;
              }
              visible[j + h] &= ~run;
              h++;
            }
            emit(d, u, v, slice + (sign > 0 ? 1 : 0), i, j, w, h, sign, id);
            faces += w * h;
            bits &= ~run;
          }
        }
      }
    }
  }
  return faces;
}

function fillRows(rows, size, dims, chunk, store, data, readChunk) {
  const [xRows, yRows, zRows] = rows;
  xRows.fill(0); yRows.fill(0); zRows.fill(0);
  for (let z = 0; z < dims[2]; z++) {
    for (let y = 0; y < dims[1]; y++) {
      const src = size * (y + size * z);
      let bits = 0;
      for (let x = 0; x < dims[0]; x++) {
        if (!data[src + x]) continue;
        xRows[(x + 1) * size + z] |= 1 << y;
        yRows[(y + 1) * size + x] |= 1 << z;
        bits |= 1 << x;
      }
      zRows[(z + 1) * size + y] = bits;
    }
  }
  const { nx, ny, nz } = store.indexer;
  const extent = [nx, ny, nz], strides = [1, size, size * size];
  for (let d = 0; d < 3; d++) {
    const u = (d + 1) % 3, v = (d + 2) % 3;
    const du = strides[u], dv = strides[v];
    for (let sign = -1; sign <= 1; sign += 2) {
      const coords = [chunk.cx, chunk.cy, chunk.cz];
      coords[d] += sign;
      if (coords[d] < 0 || coords[d] * size >= extent[d]) continue;
      const neighbor = store.chunks.get(store.indexer.key(...coords));
      if (!neighbor) continue;
      const slab = readChunk(neighbor);
      const start = sign < 0 ? (size - 1) * strides[d] : 0;
      const dest = sign < 0 ? 0 : (size + 1) * size;
      for (let j = 0; j < dims[v]; j++) {
        let bits = 0, at = start + j * dv;
        for (let i = 0; i < dims[u]; i++, at += du) if (slab[at]) bits |= 1 << i;
        rows[d][dest + j] = bits;
      }
    }
  }
}

// Opaque surface meshing. Chunk interiors own their faces; the one-cell halo
// supplies neighbor occupancy only, so seams never emit duplicate geometry.
export function meshVoxelChunks(store, { origin = [0, 0, 0], voxelSize = 1, paletteColors8 = null, packed = false, onQuad = null, onChunk = null } = {}) {
  const { chunkSize: size, nx, ny, nz } = store.indexer;
  if (packed && (size > 32 || size < 1)) throw new RangeError('Packed voxel chunks must have size 1..32');
  const edge = size + 2;
  const strides = [1, edge, edge * edge];
  const rows = size <= 32 ? Array.from({ length: 3 }, () => new Uint32Array((size + 2) * size)) : null;
  const visible = new Uint32Array(size);
  const halo = rows ? null : new Uint32Array(edge ** 3);
  const mask = rows ? null : new Uint32Array(size * size);
  const scratch = rows && (store.loadRows || store.readChunk) ? new Uint32Array(size ** 3) : null;
  const geometries = [];
  const packedChunks = [];
  let visibleFaceCount = 0;
  let quadCount = 0;
  let geometryBytes = 0;
  let atlasBytes = 0;
  let texturedQuadCount = 0;

  const readChunk = store.readChunk ?? (chunk => chunk.data);
  let processed = 0;
  let owned = 0;
  for (const chunk of store.chunks.values()) {
    if (store.sliceBounds && (chunk.cz * size < store.sliceBounds.first || chunk.cz * size >= store.sliceBounds.end)) continue;
    owned++;
    if (onChunk) onChunk(processed++, store.chunks.size);
    // A sparse export decoder can reuse its backing array for every read.
    // Preserve just this chunk while fetching neighbors.
    const data = store.loadRows ? store.loadRows(chunk, rows, scratch) : scratch ?? readChunk(chunk);
    if (scratch && !store.loadRows) scratch.set(readChunk(chunk));
    const base = [chunk.cx * size, chunk.cy * size, chunk.cz * size];
    const dims = [Math.min(size, nx - base[0]), Math.min(size, ny - base[1]), Math.min(size, nz - base[2])];
    const low = [size, size, size], high = [0, 0, 0];
    if (rows) {
      if (!store.loadRows) fillRows(rows, size, dims, chunk, store, data, readChunk);
    } else {
      halo.fill(0);
      for (let z = 0; z < dims[2]; z++) {
        for (let y = 0; y < dims[1]; y++) {
          const src = size * (y + size * z);
          const dst = 1 + edge * (y + 1 + edge * (z + 1));
          halo.set(data.subarray(src, src + dims[0]), dst);
          for (let x = 0; x < dims[0]; x++) {
            if (!data[src + x]) continue;
            low[0] = Math.min(low[0], x); high[0] = Math.max(high[0], x + 1);
            low[1] = Math.min(low[1], y); high[1] = Math.max(high[1], y + 1);
            low[2] = Math.min(low[2], z); high[2] = Math.max(high[2], z + 1);
          }
        }
      }
      if (!high[0]) continue;

      // Only six neighbor slabs are needed. No object allocation or hash lookup
      // occurs in the face sweep, and diagonal chunks cannot hide a face.
      for (let d = 0; d < 3; d++) {
        const u = (d + 1) % 3, v = (d + 2) % 3;
        for (const sign of [-1, 1]) {
          const neighborCoord = [chunk.cx, chunk.cy, chunk.cz];
          neighborCoord[d] += sign;
          const neighborBase = base[d] + sign * size;
          if (neighborBase < 0 || neighborBase >= [nx, ny, nz][d]) continue;
          const neighbor = store.chunks.get(store.indexer.key(...neighborCoord));
          if (!neighbor) continue;
          const neighborData = readChunk(neighbor);
          const p = [0, 0, 0];
          p[d] = sign < 0 ? size - 1 : 0;
          const hD = sign < 0 ? 0 : size + 1;
          for (let j = 0; j < dims[v]; j++) {
            p[v] = j;
            for (let i = 0; i < dims[u]; i++) {
              p[u] = i;
              halo[hD * strides[d] + (i + 1) * strides[u] + (j + 1) * strides[v]] =
                neighborData[p[0] + size * (p[1] + size * p[2])];
            }
          }
        }
      }
    }

    const packedWriter = packed ? createPackedChunkWriter((x, y, z) => {
      const id = data[x + size * (y + size * z)];
      if (!paletteColors8) return id;
      const offset = (id - 1) * 4;
      return paletteColors8[offset] | (paletteColors8[offset + 1] << 8) | (paletteColors8[offset + 2] << 16);
    }) : null;
    let capacity = packed || onQuad ? 0 : 256, count = 0;
    let positions = capacity ? new Float32Array(capacity * 12) : null;
    let colors8 = capacity ? new Uint8Array(capacity * 16) : null;
    let indices = capacity ? new Uint32Array(capacity * 6) : null;
    const point = [0, 0, 0];
    function emit(d, u, v, plane, i, j, w, h, sign, id) {
      if (onQuad) { onQuad(base, d, u, v, plane, i, j, w, h, sign, id); count++; return; }
      if (packedWriter) { packedWriter.emit(d, u, v, plane, i, j, w, h, sign); count++; return; }
      if (count === capacity) {
        capacity *= 2;
        const p = new Float32Array(capacity * 12); p.set(positions); positions = p;
        const c = new Uint8Array(capacity * 16); c.set(colors8); colors8 = c;
        const ix = new Uint32Array(capacity * 6); ix.set(indices); indices = ix;
      }
      const colorOffset = (id - 1) * 4;
      const r = paletteColors8 ? paletteColors8[colorOffset] : id & 255;
      const g = paletteColors8 ? paletteColors8[colorOffset + 1] : (id >>> 8) & 255;
      const b = paletteColors8 ? paletteColors8[colorOffset + 2] : (id >>> 16) & 255;
      point[d] = plane;
      for (let corner = 0; corner < 4; corner++) {
        point[u] = i + (corner === 1 || corner === 2 ? w : 0);
        point[v] = j + (corner >= 2 ? h : 0);
        const vertex = count * 4 + corner;
        for (let axis = 0; axis < 3; axis++) {
          positions[vertex * 3 + axis] = origin[axis] + (base[axis] + point[axis]) * voxelSize;
        }
        colors8[vertex * 4] = r; colors8[vertex * 4 + 1] = g;
        colors8[vertex * 4 + 2] = b; colors8[vertex * 4 + 3] = 255;
      }
      const vertex = count * 4, index = count * 6;
      indices[index] = vertex;
      indices[index + 1] = vertex + (sign > 0 ? 1 : 2);
      indices[index + 2] = vertex + (sign > 0 ? 2 : 1);
      indices[index + 3] = vertex;
      indices[index + 4] = vertex + (sign > 0 ? 2 : 3);
      indices[index + 5] = vertex + (sign > 0 ? 3 : 2);
      count++;
    }

    if (rows) {
      visibleFaceCount += sweepRows(rows, size, dims, data, packed, emit, visible);
    } else {
      for (let d = 0; d < 3; d++) {
        const u = (d + 1) % 3, v = (d + 2) % 3;
        const width = high[u] - low[u], height = high[v] - low[v];
        for (const sign of [-1, 1]) {
          for (let slice = low[d]; slice < high[d]; slice++) {
            let visible = 0;
            const start = (slice + 1) * strides[d] + (low[u] + 1) * strides[u] + (low[v] + 1) * strides[v];
            for (let j = 0, n = 0; j < height; j++) {
              let at = start + j * strides[v];
              for (let i = 0; i < width; i++, n++, at += strides[u]) {
                const id = halo[at];
                const face = id && !halo[at + sign * strides[d]] ? id : 0;
                mask[n] = packed && face ? 1 : face;
                if (face) visible++;
              }
            }
            visibleFaceCount += visible;
            if (!visible) continue;
            for (let j = 0; j < height; j++) {
              for (let i = 0; i < width;) {
                const n = i + j * width, id = mask[n];
                if (!id) { i++; continue; }
                let w = 1, h = 1;
                while (i + w < width && mask[n + w] === id) w++;
                grow: while (j + h < height) {
                  for (let k = 0; k < w; k++) if (mask[n + h * width + k] !== id) break grow;
                  h++;
                }
                emit(d, u, v, slice + (sign > 0 ? 1 : 0), low[u] + i, low[v] + j, w, h, sign, id);
                for (let row = 0; row < h; row++) mask.fill(0, n + row * width, n + row * width + w);
                i += w;
              }
            }
          }
        }
      }
    }
    if (!count) continue;
    if (onQuad) { quadCount += count; continue; }
    const bounds = {
      min: base.map((value, axis) => origin[axis] + value * voxelSize),
      max: base.map((value, axis) => origin[axis] + (value + dims[axis]) * voxelSize),
    };
    if (packedWriter) {
      const chunk = packedWriter.finish();
      quadCount += count;
      geometryBytes += chunk.quads.byteLength;
      atlasBytes += chunk.atlas?.byteLength ?? 0;
      texturedQuadCount += chunk.texturedQuads;
      packedChunks.push({ ...chunk, bounds, voxelSize, dimensions: dims });
      continue;
    }
    // Exact-sized buffers matter: worker transfers include the entire backing buffer.
    positions = positions.slice(0, count * 12);
    colors8 = colors8.slice(0, count * 16);
    indices = count * 4 <= 65536 ? new Uint16Array(indices.subarray(0, count * 6)) : indices.slice(0, count * 6);
    quadCount += count;
    geometryBytes += positions.byteLength + colors8.byteLength + indices.byteLength;
    geometries.push({ positions, colors8, indices, bounds });
  }
  return { geometries, packedChunks, meshStats: { occupiedChunkCount: owned, drawChunkCount: geometries.length + packedChunks.length, visibleFaceCount, quadCount, triangleCount: quadCount * 2, geometryBytes, atlasBytes, renderBytes: geometryBytes + atlasBytes, texturedQuadCount } };
}
