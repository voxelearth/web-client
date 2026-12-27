export async function zipGlbParts(count, encode, progress, compress = false) {
  const { BlobReader, BlobWriter, ZipWriter } = await import('@zip.js/zip.js');
  const zip = new ZipWriter(new BlobWriter('application/zip'), { zip64: true, level: compress ? 1 : 0, useWebWorkers: false });
  for (let i = 0; i < count; i++) {
    const file = await encode(i);
    await zip.add('scene-' + String(i + 1).padStart(3, '0') + '.glb', new BlobReader(file), {
      onprogress: (at, total) => progress?.(i, at / total),
    });
  }
  return zip.close();
}
