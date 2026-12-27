// The rasterizer resolves overlapping hits before insertion. A 32³ tile needs
// only 15 bits per local index. Record sparse coordinates and color words in
// one buffer, switching to a dense array when the next growth would cost more.
const SIDE = 32, VOLUME = SIDE ** 3;
function reserve(chunk, capacity) {
  const buffer = new ArrayBuffer(capacity * 6);
  const ids = new Uint32Array(buffer, 0, capacity);
  const cells = new Uint16Array(buffer, capacity * 4, capacity);
  if (chunk.used) { ids.set(chunk.ids); cells.set(chunk.cells); }
  chunk.ids = ids;
  chunk.cells = cells;
}

export class SparsePaletteStore {
  chunks = new Map();

  constructor(nx, ny, nz) {
    const sx = Math.ceil(nx / SIDE), sy = Math.ceil(ny / SIDE);
    this.indexer = { nx, ny, nz, chunkSize: SIDE, key: (x,y,z) => x + sx * (y + sy * z) };
  }

  set(x, y, z, id) {
    const cx = x >>> 5, cy = y >>> 5, cz = z >>> 5;
    const key = this.indexer.key(cx, cy, cz);
    let chunk = this.chunks.get(key);
    if (!chunk) {
      chunk = { cx, cy, cz, used: 0, cells: null, ids: null, boundary: null };
      reserve(chunk, 32);
      this.chunks.set(key, chunk);
    }
    const a = x & 31, b = y & 31, c = z & 31;
    const local = a | (b << 5) | (c << 10);
    if (chunk.cells && chunk.used === chunk.cells.length) {
      if (chunk.used === VOLUME / 2) {
        const ids = new Uint32Array(VOLUME);
        for (let i = 0; i < chunk.used; i++) ids[chunk.cells[i]] = chunk.ids[i];
        chunk.cells = null;
        chunk.ids = ids;
      } else reserve(chunk, chunk.used * 2);
    }
    if (chunk.cells) {
      chunk.cells[chunk.used] = local;
      chunk.ids[chunk.used++] = id;
    } else chunk.ids[local] = id;

    // Six compact bit planes avoid expanding every neighbor just to read a slab.
    if (a && a !== 31 && b && b !== 31 && c && c !== 31) return;
    const edge = chunk.boundary ??= new Uint32Array(6 * SIDE);
    if (!a || a === 31) edge[(a ? 32 : 0) + c] |= 1 << b;
    if (!b || b === 31) edge[(b ? 96 : 64) + a] |= 1 << c;
    if (!c || c === 31) edge[(c ? 160 : 128) + b] |= 1 << a;
  }

  // Interior masks are reset on every chunk. Only masked cells are ever
  // sampled by the face sweep, so the shared color scratch needs no clearing.
  loadRows(chunk, rows, scratch) {
    const [rx, ry, rz] = rows;
    rx.fill(0); ry.fill(0); rz.fill(0);
    const { cells, ids, cx, cy, cz } = chunk;
    const data = cells ? scratch : ids;
    const count = cells ? chunk.used : VOLUME;
    for (let i = 0; i < count; i++) {
      const at = cells ? cells[i] : i;
      if (cells) data[at] = ids[i];
      else if (!ids[at]) continue;
      const x = at & 31, y = (at >>> 5) & 31, z = at >>> 10;
      rx[(x + 1) * SIDE + z] |= 1 << y;
      ry[(y + 1) * SIDE + x] |= 1 << z;
      rz[(z + 1) * SIDE + y] |= 1 << x;
    }
    const { nx, ny, nz, key } = this.indexer;
    const coords = [cx, cy, cz], extent = [nx, ny, nz];
    for (let d = 0; d < 3; d++) {
      for (let sign = -1; sign <= 1; sign += 2) {
        coords[d] += sign;
        const edge = coords[d] >= 0 && coords[d] * SIDE < extent[d]
          ? this.chunks.get(key(...coords))?.boundary : null;
        coords[d] -= sign;
        if (!edge) continue;
        const start = (2 * d + (sign < 0 ? 1 : 0)) * SIDE;
        rows[d].set(edge.subarray(start, start + SIDE), sign < 0 ? 0 : SIDE * (SIDE + 1));
      }
    }
    return data;
  }
}
