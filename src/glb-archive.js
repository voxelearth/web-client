export async function createGlbArchive(compress, pipeline = false) {
  const { BlobReader, BlobWriter, ZipWriter } = await import('@zip.js/zip.js');
  const zip = new ZipWriter(new BlobWriter('application/zip'), { zip64: true, level: compress ? 1 : 0, useWebWorkers: false });
  let number = 0;
  let pending, failure;
  return {
    async add(file, progress) {
      if (failure) throw failure;
      const name = 'scene-' + String(++number).padStart(3, '0') + '.glb';
      const writing = zip.add(name, new BlobReader(file), {
        keepOrder: true,
        onprogress: (at, total) => progress?.(at / total),
      });
      if (!pipeline) return writing;
      // Start the second page before waiting for the first, but never let
      // a fast mesher enqueue a whole city while compression catches up.
      const previous = pending;
      pending = writing.catch(error => { failure ??= error; });
      await previous;
      if (failure) throw failure;
    },
    async close() {
      await pending;
      if (failure) throw failure;
      return zip.close();
    },
  };
}

export async function zipGlbParts(count, encode, progress, compress = false) {
  const zip = await createGlbArchive(compress);
  for (let i = 0; i < count; i++) {
    await zip.add(await encode(i), fraction => progress?.(i, fraction));
  }
  return zip.close();
}
