import { setExportBlockPalette, buildBlockGrid, writeMcfunction, writeSpongeSchem, writeMCEditSchematic } from './assignToBlocksForGLB.js';
import { MAX_COMMANDS, writeStructureGrid, writeMcfunctionZip } from './structure-export.js';
import { writeVoxelGlb } from './voxel-glb.js';

const writers = new Map([
  ['nbt', writeStructureGrid], ['schem', writeSpongeSchem],
  ['schematic', writeMCEditSchematic], ['mcfunction', writeMcfunction],
  ['mcfunction-zip', writeMcfunctionZip],
]);
let grid, blocks, blocksOnly;
self.onmessage = async ({ data }) => {
  let lastTime = -Infinity, stage;
  const report = (message, fraction) => {
    const now = performance.now();
    if (stage === message && now - lastTime < 60 && fraction !== 1) return;
    stage = message;
    lastTime = now;
    self.postMessage({ status: 'progress', message, fraction });
  };
  try {
    if (data.grid) { grid = data.grid; blocks = null; blocksOnly = false; }
    if (data.palette) { setExportBlockPalette(data.palette, data.bias); blocks = null; }
    if (!grid) throw new Error('No voxel grid to export');
    const { format, matrix } = data;
    const color = format === 'glb-color';
    const glb = color || format === 'glb-blocks';
    if (!glb && !writers.has(format)) throw new Error(`Unsupported export format: ${format}`);
    const start = performance.now();
    const split = color || blocks ? 0 : .35;
    if (split) {
      const match = f => report('Matching Minecraft blocks', split * f);
      match(0);
      // The preview owns a separate copy. Keep only the cropped block
      // frame on large exports, including for subsequent textured GLBs.
      const reuseIndices = grid.sparse?.indices.length > 40_000_000 || (grid.sparse && !grid.sparse.colors);
      blocks = buildBlockGrid(grid, { onProgress: match, reuseIndices });
      if (reuseIndices) {
        grid.sparse.colors?.buffer.transfer?.(0);
        grid.sparse = null;
        blocksOnly = true;
      }
    }
    const encode = (message, f) => report(message, split + f * (1 - split));
    const zippedCommands = format === 'mcfunction-zip' || (format === 'mcfunction' && blocks.data.length > MAX_COMMANDS);
    const label = zippedCommands ? 'Compressing commands' : glb ? 'Building GLB' : `Writing .${format}`;
    encode(label, 0);
    const result = glb
      ? await writeVoxelGlb(grid, color ? null : blocks, matrix, encode, undefined, data.compress)
      : await writers.get(format)(blocks, { asBlob: true, onProgress: f => encode(label, f) });
    if (!result?.size) throw new Error('The encoder returned an empty file');
    report('Preparing download', 1);
    self.postMessage({ status: 'done', result, blocksOnly, elapsedMs: performance.now() - start });
  } catch (error) {
    self.postMessage({ status: 'error', message: error?.message || String(error) });
  }
};
