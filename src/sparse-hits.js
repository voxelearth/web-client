// Split the linear address into a safe-integer page and a small local key.
// A page grows independently, so a large terrain never rehashes all its
// samples at once or reaches the Map entry limit at 2^24 occupied voxels.
const PAGE = 1 << 20;
class HitPage {
  constructor() {
    this.used = 0;
    this.allocate(64);
  }

  allocate(capacity) {
    this.mask = capacity - 1;
    this.keys = new Uint32Array(capacity);
    this.triangles = new Uint32Array(capacity);
    this.distances = new Float64Array(capacity);
  }

  slot(key) {
    let hash = Math.imul(key ^ (key >>> 12), 0x9e3779b1);
    let i = (hash ^ (hash >>> 16)) & this.mask;
    while (this.keys[i] && this.keys[i] !== key) i = (i + 1) & this.mask;
    return i;
  }

  grow() {
    const { keys, triangles, distances } = this;
    this.allocate(keys.length * 2);
    for (let j = 0; j < keys.length; j++) {
      if (!keys[j]) continue;
      const i = this.slot(keys[j]);
      this.keys[i] = keys[j];
      this.triangles[i] = triangles[j];
      this.distances[i] = distances[j];
    }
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
    const key = (index & (PAGE - 1)) + 1;
    const i = page.slot(key);
    const fresh = !page.keys[i];
    if (!fresh && !(distance < page.distances[i])) return false;
    page.keys[i] = key;
    page.triangles[i] = triangle;
    page.distances[i] = distance;
    if (fresh) {
      this.size++;
      if (++page.used * 3 >= page.keys.length * 2) page.grow();
    }
    return true;
  }

  forEach(visit) {
    for (const [id, { keys, triangles, distances }] of this.pages) {
      const base = id * PAGE - 1;
      for (let i = 0; i < keys.length; i++) {
        if (keys[i]) visit(base + keys[i], triangles[i], distances[i]);
      }
    }
  }
}
