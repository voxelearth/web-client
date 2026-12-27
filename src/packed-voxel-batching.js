// Batch only within one source tile, retaining source-tile frustum culling.
// One extra uint per quad locates its 32-voxel chunk. Color rectangles are
// concatenated without resampling; their descriptors get a new linear offset.
// A noisy, single-color scene can generate millions of small quads with
// zero atlas bytes. Bound the descriptor upload too (3 MiB per draw).
export function batchPackedVoxelChunks(chunks, maxAtlasTexels = 2048 * 2048, maxQuads = 262144) {
  // Keep neighboring chunks in the same draw so a close camera can
  // cull entire regions. Don't pay the sort cost for single-draw tiles.
  if (chunks.length > 512) {
    const step = chunks[0].voxelSize * 32;
    const spread = n => {
      n = (n | (n << 16)) & 0x030000ff;
      n = (n | (n << 8)) & 0x0300f00f;
      n = (n | (n << 4)) & 0x030c30c3;
      return (n | (n << 2)) & 0x09249249;
    };
    const min = [Infinity, Infinity, Infinity];
    for (const chunk of chunks) for (let d = 0; d < 3; d++) min[d] = Math.min(min[d], chunk.bounds.min[d]);
    const ordered = chunks.map(chunk => {
      let key = 0;
      for (let d = 0; d < 3; d++) key |= spread(Math.round((chunk.bounds.min[d] - min[d]) / step) & 1023) << d;
      return { chunk, key };
    });
    chunks = ordered.sort((a,b) => a.key - b.key).map(item => item.chunk);
    maxQuads = Math.min(maxQuads, 65536);
  }
  const output = [];
  const pending = [];
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  let texels = 0, count = 0, texturedQuads = 0;
  const clear = () => {
    pending.length = 0;
    texels = count = texturedQuads = 0;
    min.fill(Infinity);
    max.fill(-Infinity);
  };
  const flush = () => {
    if (!pending.length) return;
    if (pending.length === 1) { output.push(pending[0]); clear(); return; }
    const voxelSize = pending[0].voxelSize;
    const dimensions = min.map((v, d) => Math.round((max[d] - v) / voxelSize));
    const quads = new Uint32Array(count * 2), chunkOffsets = new Uint32Array(count);
    const atlasWidth = texels ? Math.min(2048, 2 ** Math.ceil(Math.log2(Math.sqrt(texels)))) : 0;
    const atlasHeight = texels ? Math.ceil(texels / atlasWidth) : 0;
    const atlas = texels ? new Uint8Array(atlasWidth * atlasHeight * 4) : null;
    let at = 0, colorAt = 0;
    for (const chunk of pending) {
      const offset = min.map((v, d) => Math.round((chunk.bounds.min[d] - v) / (voxelSize * 32)));
      const code = offset[0] | (offset[1] << 10) | (offset[2] << 20);
      quads.set(chunk.quads, at * 2); chunkOffsets.fill(code, at, at + chunk.quadCount);
      for (let q = at; q < at + chunk.quadCount; q++) if (quads[q * 2] >>> 31) quads[q * 2 + 1] += colorAt;
      if (chunk.atlas) { atlas.set(chunk.atlas, colorAt * 4); colorAt += chunk.atlas.length / 4; }
      at += chunk.quadCount;
    }
    output.push({ quads, chunkOffsets, quadCount: count, atlas, atlasWidth, atlasHeight, texturedQuads,
      voxelSize, dimensions, bounds: { min: min.slice(), max: max.slice() } });
    clear();
  };
  for (const chunk of chunks) {
    const size = (chunk.atlas?.length ?? 0) / 4;
    const bounds = chunk.bounds;
    if (pending.length) {
      if (texels + size > maxAtlasTexels || count + chunk.quadCount > maxQuads) flush();
      // The shader has 10 bits per chunk coordinate. Start another batch
      // before overflow instead of falling back to one draw per chunk.
      for (let d = 0; d < 3 && pending.length; d++) {
        const span = Math.max(max[d], bounds.max[d]) - Math.min(min[d], bounds.min[d]);
        if (Math.round(span / chunk.voxelSize) > 32768) flush();
      }
    }
    for (let d = 0; d < 3; d++) {
      min[d] = Math.min(min[d], bounds.min[d]);
      max[d] = Math.max(max[d], bounds.max[d]);
    }
    pending.push(chunk);
    texels += size;
    count += chunk.quadCount;
    texturedQuads += chunk.texturedQuads;
  }
  flush(); return output;
}
