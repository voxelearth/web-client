import { writeSpongeSchem } from './schematic-export.js';
import { saveAs } from 'file-saver';

export async function exportToSchematic(grid) {
  const result = await writeSpongeSchem(grid, { asBlob: true });
  saveAs(result, result.type === 'application/zip' ? 'model.schem.zip' : 'model.schem');
}
