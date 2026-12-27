import { SparseGzip } from './sparse-gzip.js';
import { writeUncompressed } from './nbt.js';
import { collect, volume } from './structure-export.js';

// A schematic must include every air cell, ordered X fastest, then Z, then Y.
// Bucket occupied entries once by output slab so even a huge sparse bounding
// box needs only one extra 32-bit pointer per occupied entry plus a slab.
const SLAB = 1 << 20;
function makeSlabs({ size: { x: w, y: h, z: l }, data, indices }, sparse) {
  const total = w * h * l;
  const outputIndex = i => i % w + w * (Math.floor(i / (w * h)) + l * (Math.floor(i / w) % h));
  let next, heads;
  if (indices) {
    next = new Int32Array(indices.length);
    heads = new Int32Array(Math.ceil(total / SLAB)).fill(-1);
    for (let j = 0; j < indices.length; j++) {
      const bucket = Math.floor(outputIndex(indices[j]) / SLAB);
      next[j] = heads[bucket];
      heads[bucket] = j;
    }
  }

  const air = sparse ? null : new Uint8Array(Math.min(total, SLAB));
  return function* slabs(ids, varints, progress) {
    const allAir = !ids.some(id => id !== 0);
    const wide = varints && ids.some(id => id >= 128);
    // Reuse the sparse scratch buffers. Only the bitset needs clearing
    // between slabs, since unset values never reach the encoder.
    const occupied = sparse ? new Uint32Array(Math.ceil(Math.min(total, SLAB) / 32)) : null;
    const scratch = sparse ? new ids.constructor(Math.min(total, SLAB)) : null;
    for (let start = 0; start < total; start += SLAB) {
      const length = Math.min(SLAB, total - start);
      // Empty slabs and all-zero legacy metadata need no per-block work.
      if (allAir || (indices && heads[start / SLAB] < 0)) {
        yield sparse ? length : air.subarray(0, length);
        progress((start + length) / total);
        continue;
      }
      const values = scratch ?? (wide ? new Uint32Array(length) : new Uint8Array(length));
      // For sparse palettes, mark only cells that will need a VarInt.
      const mask = occupied ?? (wide && indices ? new Uint32Array(Math.ceil(length / 32)) : null);
      occupied?.fill(0);
      let extra = 0;
      if (indices) {
        for (let j = heads[start / SLAB]; j >= 0; j = next[j]) {
          const at = outputIndex(indices[j]) - start;
          const id = ids[data[j]];
          values[at] = id;
          if (mask && id) {
            mask[at >>> 5] |= 1 << (at & 31);
            if (!sparse) extra += Math.floor((31 - Math.clz32(id)) / 7);
          }
        }
      } else {
        let pos = start;
        while (pos < start + length) {
          const x = pos % w, z = Math.floor(pos / w) % l, y = Math.floor(pos / (w * l));
          const from = x + w * (y + h * z);
          const n = Math.min(w - x, start + length - pos);
          for (let k = 0; k < n; k++) {
            const p = data[from + k];
            if (p >= 0) values[pos - start + k] = ids[p];
          }
          pos += n;
        }
      }
      if (sparse) {
        yield { values, mask, wide, length };
      } else if (wide) {
        const bytes = new Uint8Array(mask ? length + extra : length * 5);
        let offset = 0;
        let previous = 0;
        for (let word = 0; word < Math.ceil(length / 32); word++) {
          let bits = mask ? mask[word] : 0xffffffff;
          while (bits) {
            const i = word * 32 + 31 - Math.clz32(bits & -bits);
            if (i >= length) break;
            bits &= bits - 1;
            offset += i - previous;
            previous = i + 1;
            let v = values[i];
            while (v >= 128) { bytes[offset++] = (v & 127) | 128; v >>>= 7; }
            bytes[offset++] = v;
          }
        }
        offset += length - previous;
        yield bytes.subarray(0, offset);
      } else yield values;
      progress((start + length) / total);
    }
  };
}

function header(value, name = 'Schematic') {
  const bytes = writeUncompressed({ type: 'compound', name, value });
  return bytes.subarray(0, bytes.length - 1);
}

function arrayHeader(name, length) {
  const bytes = header({ [name]: { type: 'byteArray', value: [] } }, '').subarray(3);
  new DataView(bytes.buffer, bytes.byteOffset, bytes.length).setInt32(bytes.length - 4, length);
  return bytes;
}

function* schematicChunks(grid, { dataVersion = 3955, onProgress }, legacy, ids, byteCount, palette, sparse) {
  const { x, y, z } = grid.size;
  const dimensions = {
    Width: { type: 'short', value: x },
    Height: { type: 'short', value: y },
    Length: { type: 'short', value: z },
  };
  const slabs = makeSlabs(grid, sparse);
  if (legacy) {
    yield header({ ...dimensions, Materials: { type: 'string', value: 'Alpha' } });
    yield arrayHeader('Blocks', x*y*z);
    yield* slabs(ids, false, p => onProgress?.(.49*p));
    yield arrayHeader('Data', x*y*z);
    yield* slabs(legacy, false, p => onProgress?.(.49 + .49*p));
    const empty = { type: 'list', value: { type: 'compound', value: [] } };
    yield header({ Entities: empty, TileEntities: empty }, '').subarray(3);
  } else {
    yield header({
      Version: { type: 'int', value: 2 },
      DataVersion: { type: 'int', value: dataVersion },
      ...dimensions,
      PaletteMax: { type: 'int', value: Object.keys(palette).length },
      Palette: { type: 'compound', value: palette },
      Offset: { type: 'int[]', value: [0, 0, 0] }
    });
    yield arrayHeader('BlockData', byteCount);
    yield* slabs(ids, true, p => onProgress?.(.98*p));
  }
  yield Uint8Array.of(0);
}

// Dense captures still benefit from native LZ matching. For large thin
// terrain, avoid sending gigabytes of mostly air through CompressionStream.
async function encode(grid, options, legacy, ids, byteCount, palette) {
  const cells = grid.size.x * grid.size.y * grid.size.z;
  const sparse = grid.indices && cells >= SLAB && grid.indices.length * 16 < cells;
  const chunks = schematicChunks(grid, options, legacy, ids, byteCount, palette, sparse);
  if (!sparse) return collect(chunks, options);
  const gzip = new SparseGzip();
  for (const chunk of chunks) {
    if (typeof chunk === 'number') gzip.air(chunk);
    else if (chunk instanceof Uint8Array) {
      for (const b of chunk) gzip.byte(b);
    } else {
      const { values, mask, wide, length } = chunk;
      let cursor = 0;
      for (let word = 0; word < Math.ceil(length / 32); word++) {
        let bits = mask[word];
        while (bits) {
          const i = word * 32 + 31 - Math.clz32(bits & -bits);
          bits &= bits - 1;
          gzip.air(i - cursor);
          cursor = i + 1;
          let id = values[i];
          if (wide) while (id >= 128) { gzip.byte((id & 127) | 128); id >>>= 7; }
          gzip.byte(id);
        }
      }
      gzip.air(length - cursor);
    }
  }
  const file = gzip.finish();
  options.onProgress?.(1);
  return options.asBlob ? file : new Uint8Array(await file.arrayBuffer());
}

// Only split when a format field would overflow. Keep relative origins in
// filenames; empty regions need no files. Trim tiles to their occupied bounds.
function* splitGrid({ size, indices, data, palette }) {
  const tiles = new Map();
  const next = new Int32Array(data.length);
  let previousKey = -1, previousTile;
  const across = Math.ceil(size.x / 512), up = Math.ceil(size.y / 512);
  for (let j = 0; j < data.length; j++) {
    if (data[j] < 0) continue;
    const i = indices ? indices[j] : j;
    const row = Math.floor(i / size.x), z = Math.floor(row / size.y);
    const x = i - row * size.x, y = row - z * size.y;
    const key = (x >> 9) + across * ((y >> 9) + up * (z >> 9));
    let t = key === previousKey ? previousTile : tiles.get(key);
    if (!t) {
      t = { x, y, z, maxX: x, maxY: y, maxZ: z, first: -1, count: 0 };
      tiles.set(key, t);
    }
    previousKey = key; previousTile = t;
    t.x = Math.min(x, t.x); t.y = Math.min(y, t.y); t.z = Math.min(z, t.z);
    t.maxX = Math.max(x, t.maxX); t.maxY = Math.max(y, t.maxY); t.maxZ = Math.max(z, t.maxZ);
    next[j] = t.first;
    t.first = j;
    t.count++;
  }
  for (const t of tiles.values()) {
    const dims = { x: t.maxX - t.x + 1, y: t.maxY - t.y + 1, z: t.maxZ - t.z + 1 };
    const local = new Uint32Array(t.count), states = new data.constructor(t.count);
    let k = 0;
    for (let j = t.first; j >= 0; j = next[j]) {
      const i = indices ? indices[j] : j;
      const row = Math.floor(i / size.x), z = Math.floor(row / size.y);
      const x = i - row * size.x, y = row - z * size.y;
      local[k] = x - t.x + dims.x * (y - t.y + dims.y * (z - t.z));
      states[k++] = data[j];
    }
    yield { grid: { size: dims, indices: local, data: states, palette }, name: `x${t.x}_y${t.y}_z${t.z}`, count: tiles.size };
  }
}

async function archive(grid, options, extension, write) {
  const { BlobReader, BlobWriter, ZipWriter } = await import('@zip.js/zip.js');
  const zip = new ZipWriter(new BlobWriter('application/zip'), { zip64: true, level: 0, useWebWorkers: false });
  let done = 0;
  for (const tile of splitGrid(grid)) {
    const file = await write(tile.grid, {
      ...options, asBlob: true, onProgress: p => options.onProgress?.((done + p * .95) / tile.count)
    });
    await zip.add(tile.name + '.' + extension, new BlobReader(file));
    done++;
    options.onProgress?.(done / tile.count);
  }
  const blob = await zip.close();
  return options.asBlob ? blob : new Uint8Array(await blob.arrayBuffer());
}

function overflow({ x, y, z }, bytes) {
  return Math.max(x, y, z) > 32767 || bytes > 0x7fffffff;
}

export async function writeSpongeSchem(grid, options = {}) {
  let bytes = volume(grid);
  const palette = { 'minecraft:air': { type: 'int', value: 0 } };
  let id = 1;
  const ids = Uint32Array.from(grid.palette, name => {
    const full = 'minecraft:' + name;
    if (!palette[full]) palette[full] = { type: 'int', value: id++ };
    return palette[full].value;
  });
  if (id > 128) {
    const extra = ids.map(v => Math.floor(Math.log2(Math.max(1, v)) / 7));
    const { data } = grid;
    for (let j = 0; j < data.length; j++) if (data[j] >= 0) bytes += extra[data[j]];
  }
  if (overflow(grid.size, bytes)) return archive(grid, options, 'schem', writeSpongeSchem);
  return encode(grid, options, null, ids, bytes, palette);
}

export async function writeMCEditSchematic(grid, options = {}) {
  if (overflow(grid.size, volume(grid))) return archive(grid, options, 'schematic', writeMCEditSchematic);
  const map = await ensureLegacyIdMap();
  const entries = grid.palette.map(name => legacyIdMetaForName(name, map));
  const ids = Uint8Array.from(entries, pair => pair[0]);
  const meta = Uint8Array.from(entries, pair => pair[1]);
  return encode(grid, options, meta, ids);
}

// Pre-flattening versions have no IDs for many newer blocks. Preserve
// the historical stone substitution only for blocks absent from the table.
const LEGACY_ID_META_FALLBACK = [1, 0];
let legacyIdMapPromise;

function normalizeLegacyName(name) {
  return name.replace(/^minecraft:/, '').split('[')[0];
}

async function readLegacyMap() {
  const response = await fetch('/legacy.json');
  if (!response.ok) throw new Error(`Could not load legacy block IDs (HTTP ${response.status})`);
  const { blocks } = await response.json();
  const map = new Map();
  for (const [key, value] of Object.entries(blocks)) {
    const [id, meta] = key.split(':').map(Number);
    const name = normalizeLegacyName(value);
    if (!map.has(name)) map.set(name, [id & 255, meta & 15]);
  }
  return map;
}

function ensureLegacyIdMap() {
  if (!legacyIdMapPromise) legacyIdMapPromise = readLegacyMap().catch(error => {
    legacyIdMapPromise = null;
    throw error;
  });
  return legacyIdMapPromise;
}

function legacyIdMetaForName(name, map) {
  return map.get(normalizeLegacyName(name)) || LEGACY_ID_META_FALLBACK;
}
