// Index the original samples by 64³ box. Each box has 8³ pointers into
// bit masks. Empty bricks use a null pointer, not a dense 3D allocation.
// A colored brick stores one offset per mask word followed by occupied
// colors in bit order. Uniform terrain needs only the masks.
export function buildVoxelBricks({ indices, colors, uniformColor }, nx, ny, chunks) {
  const sx = Math.ceil(nx / 64), sy = Math.ceil(ny / 64);
  const heads = new Map();
  // Uniform terrain already has 32³ occupancy masks. Group eight of those
  // directly without building a second 4-byte index per occupied sample.
  const next = chunks ? null : new Int32Array(indices.length);
  if (chunks) {
    let at = 0;
    for (const chunk of chunks.chunks.values()) {
      const { cx, cy, cz, mask } = chunk;
      if (chunks.sliceBounds && (cz*32 < chunks.sliceBounds.first || cz*32 >= chunks.sliceBounds.end)) continue;
      const key = (cx >> 1) + sx * ((cy >> 1) + sy * (cz >> 1));
      chunk.next = heads.get(key);
      heads.set(key, chunk);
      const base = 32*(cx + nx*(cy + ny*cz));
      for (let row = 0; row < 1024; row++) {
        let bits = mask[row];
        if (!bits) continue;
        const offset = base + nx*((row & 31) + ny*(row >> 5));
        while (bits) {
          indices[at++] = offset + 31 - Math.clz32(bits & -bits);
          bits &= bits-1;
        }
      }
    }
    chunks.count = at;
  } else {
    let previous = -1, head = -1;
    for (let j = 0; j < indices.length; j++) {
      const i = indices[j], row = Math.floor(i / nx), z = Math.floor(row / ny);
      const x = i - nx * row, y = row - ny * z;
      const key = (x >> 6) + sx * ((y >> 6) + sy * (z >> 6));
      if (previous !== key) {
        if (previous >= 0) heads.set(previous, head);
        previous = key;
        head = heads.get(key) ?? -1;
      }
      next[j] = head;
      head = j;
    }
    if (previous >= 0) heads.set(previous, head);
  }
  const pages = [], scratch = colors && new Uint32Array(64 ** 3);
  const limit = 4096 * 4096;
  const worst = 512 + 512 * (colors ? 32 : 16) + (colors ? 64 ** 3 : 0);
  let boxes = [], words = new Uint32Array(1 << 20), at = 0;
  // Group neighboring boxes for rasterization. The extra level lets a ray
  // bypass entire 64³ regions without drawing their boundaries separately.
  function flush() {
    if (!at) return;
    const groups = new Map();
    for (let i = 0; i < boxes.length; i += 10) {
      const x = boxes[i], y = boxes[i+1], z = boxes[i+2];
      const key = (x >> 8) + sx*((y >> 8) + sy*(z >> 8));
      let group = groups.get(key);
      if (!group) {
        group = [x & ~255, y & ~255, z & ~255, at, 256, 256, 256, 0, 0, 0];
        groups.set(key, group);
        at += 64;
      }
      words[group[3] + ((x >> 6)&3) + ((y >> 4)&12) + ((z >> 2)&48)] = boxes[i+3] + 1;
      for (let d = 0; d < 3; d++) {
        const shift = boxes[i+d] - group[d];
        group[4+d] = Math.min(group[4+d], boxes[i+4+d] + shift);
        group[7+d] = Math.max(group[7+d], boxes[i+7+d] + shift);
      }
    }
    const length = Math.ceil(at / 4096) * 4096;
    pages.push({ boxes: new Uint32Array(Array.from(groups.values()).flat()), words: words.slice(0, length), uniformColor });
    boxes = [];
    at = 0;
    words = new Uint32Array(1 << 20);
  }
  for (const [key, first] of heads) {
    if (at + worst + (boxes.length/10 + 1)*64 > limit) flush();
    if (at + worst + (boxes.length/10 + 1)*64 > words.length) {
      const bigger = new Uint32Array(words.length * 2);
      bigger.set(words);
      words = bigger;
    }
    const bx = key % sx, by = Math.floor(key / sx) % sy, bz = Math.floor(key / (sx*sy));
    const base = at;
    at += 512;
    let loX = 64, loY = 64, loZ = 64, hiX = 0, hiY = 0, hiZ = 0;
    if (chunks) {
      for (let c = first; c; c = c.next) {
        const x0 = (c.cx & 1)*32, y0 = (c.cy & 1)*32, z0 = (c.cz & 1)*32;
        let usedX = 0;
        for (let row = 0; row < 1024; row++) {
          const bits = c.mask[row];
          if (!bits) continue;
          usedX |= bits;
          const y = y0 + (row & 31), z = z0 + (row >> 5);
          loY = Math.min(loY,y); loZ = Math.min(loZ,z);
          hiY = Math.max(hiY,y); hiZ = Math.max(hiZ,z);
          const slot = base + (x0 >> 3) + (y & 56) + ((z & 56) << 3);
          const w = ((y & 7) >> 2) + ((z & 7) << 1);
          for (let k = 0; k < 4; k++) {
            const byte = (bits >>> (8*k)) & 255;
            if (!byte) continue;
            let ptr = words[slot+k];
            if (!ptr) { ptr = words[slot+k] = at; at += 16; }
            words[ptr+w] |= byte << ((y & 3)*8);
          }
        }
        loX = Math.min(loX,x0 + 31 - Math.clz32(usedX & -usedX));
        hiX = Math.max(hiX,x0 + 31 - Math.clz32(usedX));
      }
    } else {
      for (let j = first; j >= 0; j = next[j]) {
        const i = indices[j], row = Math.floor(i / nx), gz = Math.floor(row / ny);
        const x = (i - row*nx) & 63, y = (row - gz*ny) & 63, z = gz & 63;
        loX = Math.min(loX,x); loY = Math.min(loY,y); loZ = Math.min(loZ,z);
        hiX = Math.max(hiX,x); hiY = Math.max(hiY,y); hiZ = Math.max(hiZ,z);
        const brick = (x >> 3) + (y & 56) + ((z & 56) << 3);
        let ptr = words[base + brick];
        if (!ptr) {
          ptr = words[base + brick] = at;
          at += colors ? 32 : 16;
        }
        const bit = (x & 7) | ((y & 7) << 3) | ((z & 7) << 6);
        words[ptr + (bit >> 5)] |= 1 << (bit & 31);
        if (colors) scratch[brick * 512 + bit] = colors[j];
      }
    }
    if (colors) for (let b = 0; b < 512; b++) {
      const ptr = words[base+b];
      if (!ptr) continue;
      for (let w = 0; w < 16; w++) {
        words[ptr+16+w] = at;
        let mask = words[ptr+w];
        while (mask) {
          const bit = 31 - Math.clz32(mask & -mask);
          words[at++] = scratch[b*512 + w*32 + bit];
          mask &= mask - 1;
        }
      }
    }
    boxes.push(bx*64, by*64, bz*64, base, loX, loY, loZ, hiX+1, hiY+1, hiZ+1);
  }
  flush();
  return pages;
}
