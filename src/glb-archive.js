export async function createGlbArchive(compress) {
  const { BlobReader, BlobWriter, ZipWriter } = await import('@zip.js/zip.js');
  const zip = new ZipWriter(new BlobWriter('application/zip'), { zip64: true, level: compress ? 1 : 0, useWebWorkers: false });
  let number = 0;
  return {
    async add(file, progress) {
      const name = 'scene-' + String(++number).padStart(3, '0') + '.glb';
      await zip.add(name, new BlobReader(file), {
        onprogress: (at, total) => progress?.(at / total),
      });
    },
    close: () => zip.close(),
  };
}

export async function zipGlbParts(count, encode, progress, compress = false) {
  const zip = await createGlbArchive(compress);
  for (let i = 0; i < count; i++) {
    await zip.add(await encode(i), fraction => progress?.(i, fraction));
  }
  return zip.close();
}
