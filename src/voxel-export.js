import { BLOCKS, initBlockData, getMinecraftBrightnessBias } from './assignToBlocksForGLB.js';

// Copy a large sparse grid in short slices. Sending both buffers as
// transferables avoids a second synchronous structured clone on the UI thread.
// Retain the original arrays for cancellation, retries and preview consumers.
async function sendGrid(worker, payload, isCurrent) {
  const sparse = payload.grid?.sparse;
  if (!sparse || sparse.indices.byteLength + sparse.colors.byteLength < 16 * 1024 * 1024) {
    worker.postMessage(payload);
    return;
  }
  // Uniform terrain needs just one color for block matching.
  const single = sparse.uniformColor != null && payload.format !== 'glb-color';
  const copy = { colors: null };
  let deadline = performance.now() + 5;
  for (const name of single ? ['indices'] : ['indices', 'colors']) {
    const source = sparse[name];
    const dest = copy[name] = new source.constructor(source.length);
    for (let i = 0; i < source.length; i += 524288) {
      dest.set(source.subarray(i, i + 524288), i);
      if (performance.now() >= deadline) {
        if (globalThis.scheduler?.yield) await scheduler.yield();
        else await new Promise(resolve => setTimeout(resolve, 0));
        if (!isCurrent()) return;
        deadline = performance.now() + 5;
      }
    }
  }
  payload.grid = { ...payload.grid, sparse: { ...sparse, ...copy } };
  worker.postMessage(payload, Object.values(copy).filter(Boolean).map(a => a.buffer));
}

export class VoxelExportSession {
  generation = 0;
  outputBytes = 0;

  async run(grid, format, onProgress, matrix, asBlob = format.startsWith('glb-'), compress = false) {
    if (this.pending) throw new Error('An export is already running');
    const generation = this.generation;
    const payload = { format, matrix, compress };
    let paletteKey = this.paletteKey;
    if (format !== 'glb-color') {
      await initBlockData();
      if (generation !== this.generation) throw new Error('Export canceled');
      if (this.pending) throw new Error('An export is already running');
      paletteKey = JSON.stringify([getMinecraftBrightnessBias(), BLOCKS.map(b => b.name)]);
      if (this.paletteKey !== paletteKey) {
        payload.palette = BLOCKS.map(({ name, oklab, uv }) => ({ name, oklab, uv }));
        payload.bias = getMinecraftBrightnessBias();
      }
    }
    // A worker may have cropped its private indices in place. Refresh the
    // source for raw color or a palette change, reuse blocks otherwise.
    if (this.grid !== grid || (this.blocksOnly && (format === 'glb-color' || payload.palette))) payload.grid = grid;
    this.worker ??= new Worker(new URL('./voxel-export.worker.js', import.meta.url), { type: 'module' });
    const blob = await new Promise((resolve, reject) => {
      this.pending = reject;
      this.worker.onmessage = ({ data }) => {
        if (data.status === 'progress') { onProgress?.(data.message, data.fraction); return; }
        this.pending = null;
        if (data.status === 'error') { this.dispose(); reject(new Error(data.message)); return; }
        this.grid = grid;
        this.blocksOnly = data.blocksOnly;
        this.paletteKey = paletteKey;
        // Recycle the worker after a GiB of output. Chromium can otherwise
        // exhaust its Blob storage on the next large export even after the
        // previous download finished. The preview still owns the source grid.
        this.outputBytes += data.result.size;
        if (this.outputBytes >= 1024 ** 3) this.dispose();
        resolve(data.result);
      };
      const fail = error => this.dispose(error.message || 'Export worker stopped. Check available memory and retry.');
      this.worker.onerror = fail;
      this.worker.onmessageerror = fail;
      sendGrid(this.worker, payload, () => generation === this.generation).catch(error => {
        if (generation === this.generation) fail(error);
      });
    });
    // Only callers that explicitly need a byte array pay for a contiguous copy.
    return asBlob ? blob : new Uint8Array(await blob.arrayBuffer());
  }

  dispose(message = 'Export canceled') {
    this.generation++;
    this.outputBytes = 0;
    this.worker?.terminate();
    this.worker = null;
    this.pending?.(new Error(message));
    this.pending = null;
    this.grid = null;
    this.blocksOnly = false;
    this.paletteKey = null;
  }
}

export function downloadExport(data, filename) {
  const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type: 'application/octet-stream' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // The browser owns the download once it starts. Avoid pinning consecutive
  // gigabyte-sized exports for a minute in the browser's Blob storage.
  setTimeout(() => URL.revokeObjectURL(url), data.size >= 128 * 1024 * 1024 ? 5000 : 60000);
}
