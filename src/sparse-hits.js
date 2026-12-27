// Pages keep 32-bit local keys even when the linear address exceeds 2^32.
// Hash slots point into append-only slabs. Growing a page only rebuilds
// the lookup, never copies distances or changes triangle sampling order.
const PAGE = 1 << 20;
const SHIFT = 8;
const SLAB = 1 << SHIFT;
const MASK = SLAB - 1;

function hash(key) {
  const h = Math.imul(key ^ (key >>> 12), 0x9e3779b1);
  return h ^ (h >>> 16);
}

class HitPage {
  used = 0;
  slots = new Uint16Array(64);
  slabs = [];

  grow() {
    const capacity = this.slots.length * 2;
    // A 64k table grows before record 65535, preserving zero as empty.
    const slots = capacity > 65536 ? new Uint32Array(capacity) : new Uint16Array(capacity);
    const mask = capacity - 1;
    let n = 0;
    for (const { keys } of this.slabs) {
      const count = Math.min(SLAB, this.used - n);
      for (let i = 0; i < count; i++) {
        let slot = hash(keys[i]) & mask;
        while (slots[slot]) slot = (slot + 1) & mask;
        slots[slot] = ++n;
      }
    }
    this.slots = slots;
  }

  insert(key, triangle, distance) {
    const { slots, slabs } = this;
    const mask = slots.length - 1;
    let i = hash(key) & mask;
    while (slots[i]) {
      const n = slots[i] - 1, slab = slabs[n >>> SHIFT], j = n & MASK;
      if (slab.keys[j] === key) {
        if (!(distance < slab.distances[j])) return false;
        slab.triangles[j] = triangle;
        slab.distances[j] = distance;
        return true;
      }
      i = (i + 1) & mask;
    }

    const n = this.used++, j = n & MASK;
    if (!j) {
      const buffer = new ArrayBuffer(SLAB * 16);
      slabs.push({
        keys: new Uint32Array(buffer, 0, SLAB),
        triangles: new Uint32Array(buffer, SLAB * 4, SLAB),
        distances: new Float64Array(buffer, SLAB * 8, SLAB),
      });
    }
    const slab = slabs[n >>> SHIFT];
    slab.keys[j] = key;
    slab.triangles[j] = triangle;
    slab.distances[j] = distance;
    slots[i] = n + 1;
    if (this.used * 3 >= slots.length * 2) this.grow();
    return true;
  }
}

export class SparseHits {
  mode = 'sparse';
  pages = new Map();
  size = 0;

  setIfCloser(index, triangle, distance) {
    const id = Math.floor(index / PAGE);
    let page = this.pages.get(id);
    if (!page) this.pages.set(id, page = new HitPage());
    const previous = page.used;
    const updated = page.insert(index & (PAGE - 1), triangle, distance);
    this.size += page.used - previous;
    return updated;
  }

  forEach(visit, release = false) {
    for (const [id, page] of this.pages) {
      const base = id * PAGE;
      let remaining = page.used;
      for (const { keys, triangles, distances } of page.slabs) {
        const count = Math.min(SLAB, remaining);
        for (let j = 0; j < count; j++) visit(base + keys[j], triangles[j], distances[j]);
        remaining -= count;
      }
      // Drop sampled pages while constructing the preview instead of
      // retaining both the entire raster and the palette until meshing.
      if (release) this.pages.delete(id);
    }
    if (release) this.size = 0;
  }

  drain(visit) { this.forEach(visit, true); }
}

// If every triangle produces the same packed color, the identity and distance
// of the winning triangle are irrelevant. Allocate one bit per cell only in
// occupied 32³ chunks. Iterating set bits in chunk order keeps the subsequent
// palette writes local and avoids decoding a 64-bit address for every hit.
export class UniformHits {
  mode = 'sparse';
  chunks = new Map();
  size = 0;
  lastKey = -1;
  last = null;

  constructor(nx, ny) {
    this.sx = Math.ceil(nx / 32);
    this.sy = Math.ceil(ny / 32);
  }

  setProjected(axis, u, v, w) {
    // Dominant axis W and its cyclic U,V axes match the 2.5D scan.
    const x = axis === 0 ? w : axis === 1 ? v : u;
    const y = axis === 0 ? u : axis === 1 ? w : v;
    const z = axis === 0 ? v : axis === 1 ? u : w;
    const cx = x >>> 5, cy = y >>> 5, cz = z >>> 5;
    const key = cx + this.sx * (cy + this.sy * cz);
    let rows = this.last;
    if (key !== this.lastKey) {
      rows = this.chunks.get(key);
      if (!rows) {
        rows = new Uint32Array(1024);
        this.chunks.set(key, rows);
      }
      this.lastKey = key;
      this.last = rows;
    }
    const row = (y & 31) | ((z & 31) << 5);
    const bit = 1 << (x & 31);
    if (rows[row] & bit) return;
    rows[row] |= bit;
    this.size++;
  }

  drain(visit) {
    for (const [key, rows] of this.chunks) {
      const bx = (key % this.sx) * 32;
      const by = (Math.floor(key / this.sx) % this.sy) * 32;
      const bz = Math.floor(key / (this.sx * this.sy)) * 32;
      for (let row = 0; row < rows.length; row++) {
        let bits = rows[row];
        while (bits) {
          visit(bx + 31 - Math.clz32(bits & -bits), by + (row & 31), bz + (row >>> 5));
          bits &= bits - 1;
        }
      }
      this.chunks.delete(key);
    }
    this.lastKey = -1;
    this.last = null;
    this.size = 0;
  }
}
