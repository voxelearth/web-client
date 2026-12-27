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
