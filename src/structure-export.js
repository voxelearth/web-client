import { writeUncompressed } from './nbt.js';

export function volume({ size: { x, y, z }, data, indices }) {
  const total = x * y * z;
  if (![x,y,z].every(v => Number.isInteger(v) && v > 0 && v <= 0x7fffffff) || !Number.isSafeInteger(total))
    throw new Error(`Invalid or unsupported grid dimensions (${x}×${y}×${z})`);
  if (data.length !== (indices ? indices.length : total)) throw new Error('Block grid data mismatch');
  return total;
}

// Feed one bounded batch at a time into gzip. A Blob can travel back from
// the worker without another contiguous ArrayBuffer for the whole file.
function chunkStream(chunks) {
  return new ReadableStream({
    pull(controller) {
      const next = chunks.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel() { chunks.return(); }
  });
}

export async function collect(chunks, { asBlob, onProgress }, gzip = true) {
  let stream = chunkStream(chunks);
  if (gzip) {
    if (typeof CompressionStream === 'function') stream = stream.pipeThrough(new CompressionStream('gzip'));
    else {
      const { Gzip } = await import('three/addons/libs/fflate.module.js');
      let encoder;
      stream = stream.pipeThrough(new TransformStream({
        start(out) { encoder = new Gzip({ level: 1 }, bytes => out.enqueue(bytes)); },
        transform(bytes) { encoder.push(bytes); },
        flush() { encoder.push(new Uint8Array(), true); }
      }));
    }
  }
  // Read compressed output directly. Response.blob() can mask stream errors
  // as "Failed to fetch" even when there was no network request.
  let result;
  if (gzip && asBlob) {
    const reader = stream.getReader();
    const parts = [];
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        parts.push(value);
      }
      result = new Blob(parts, { type: 'application/gzip' });
    } finally {
      reader.releaseLock();
    }
  } else {
    const response = new Response(stream);
    result = asBlob ? await response.blob() : new Uint8Array(await response.arrayBuffer());
  }
  onProgress?.(1);
  return result;
}

function* structureChunks({ size, palette, data, indices }, { dataVersion = 3955, onProgress }) {
  let count = indices ? indices.length : 0;
  if (!indices) for (let i = 0; i < data.length; i++) if (data[i] >= 0) count++;
  if (count > 0x7fffffff) throw new Error('Structure NBT allows up to 2,147,483,647 blocks. Use .schem for tiled output.');
  const head = writeUncompressed({ type: 'compound', name: '', value: {
    DataVersion: { type: 'int', value: dataVersion },
    size: { type: 'list', value: { type: 'int', value: [size.x, size.y, size.z] } },
    palette: { type: 'list', value: { type: 'compound', value: palette.map(name => ({ Name: { type: 'string', value: `minecraft:${name}` } })) } },
    blocks: { type: 'list', value: { type: 'compound', value: [] } }
  } });
  // Replace empty list length and defer TAG_End until after the entities list.
  new DataView(head.buffer).setInt32(head.length - 5, count);
  yield head.subarray(0, head.length - 1);
  const pos = Uint8Array.of(9, 0, 3, 112, 111, 115, 3, 0, 0, 0, 3);
  const state = Uint8Array.of(3, 0, 5, 115, 116, 97, 116, 101);
  const batch = 16384;
  // Duplicate the invariant tag headers once, then patch only coordinates
  // and state. Each emitted buffer is independent of the next batch.
  const template = new Uint8Array(Math.min(batch, count) * 36);
  if (count) {
    template.set(pos);
    template.set(state, 23);
    for (let n = 36; n < template.length; n *= 2) template.copyWithin(n, 0, n);
  }
  let j = 0;
  for (let n = 0; n < count; n += batch) {
    const bytes = template.slice(0, Math.min(batch, count - n) * 36);
    const view = new DataView(bytes.buffer);
    for (let at = 0; at < bytes.length; at += 36, j++) {
      while (data[j] < 0) j++;
      const i = indices ? indices[j] : j;
      const row = Math.floor(i / size.x), z = Math.floor(row / size.y);
      view.setInt32(at + 11, i - row * size.x);
      view.setInt32(at + 15, row - z * size.y);
      view.setInt32(at + 19, z);
      view.setInt32(at + 31, data[j]);
      // The final zero-initialized byte closes the block compound.
    }
    yield bytes;
    onProgress?.(Math.min(1, (n + batch) / count) * .98);
  }
  yield Uint8Array.of(9, 0, 8, 101, 110, 116, 105, 116, 105, 101, 115, 10, 0, 0, 0, 0, 0);
}

export async function writeStructureGrid(grid, options = {}) {
  volume(grid);
  if (typeof options === 'number') options = { dataVersion: options };
  return collect(structureChunks(grid, options), options);
}

function* commands({ size, data, indices, palette }, { origin = { x: 0, y: 0, z: 0 }, onProgress }) {
  const names = palette.map(name => ' minecraft:' + name);
  // Reuse text for repeated coordinates. Cap the lookup even when only two
  // blocks span an enormous range, with direct formatting beyond that range.
  const axis = (n, from, prefix) => Array.from({ length: Math.min(n, 65536, data.length) }, (_, i) => prefix + (from + i));
  const xs = axis(size.x, origin.x, 'setblock ~');
  const ys = axis(size.y, origin.y, ' ~');
  const zs = axis(size.z, origin.z, ' ~');
  let lines = [], first = true;
  for (let j = 0; j < data.length; j++) {
    if (data[j] < 0) continue;
    const i = indices ? indices[j] : j;
    const x = i % size.x, y = Math.floor(i / size.x) % size.y, z = Math.floor(i / (size.x * size.y));
    lines.push(xs[x] ?? 'setblock ~' + (origin.x + x), ys[y] ?? ' ~' + (origin.y + y),
      zs[z] ?? ' ~' + (origin.z + z), names[data[j]], '\n');
    if (lines.length === 8192 * 5) {
      lines.pop();
      yield (first ? '' : '\n') + lines.join('');
      lines = [];
      first = false;
      onProgress?.(j / data.length);
    }
  }
  if (lines.length) {
    lines.pop();
    yield (first ? '' : '\n') + lines.join('');
  }
}

export function generateMcfunction(grid, origin) {
  return Array.from(commands(grid, { origin })).join('');
}

// Browser downloads write cached UTF-8 fragments straight into bounded
// buffers. Avoid millions of temporary JS strings and a second UTF-8 pass.
function commandTable({ size, data, palette }, origin = { x: 0, y: 0, z: 0 }) {
  const enc = new TextEncoder();
  const names = palette.map(name => enc.encode(' minecraft:' + name));
  const axis = (n, base, prefix) => Array.from({ length: Math.min(n, 65536, data.length) },
    (_, i) => enc.encode(prefix + (base + i)));
  const xs = axis(size.x, origin.x, 'setblock ~');
  const ys = axis(size.y, origin.y, ' ~');
  const zs = axis(size.z, origin.z, ' ~');
  return { enc, names, xs, ys, zs, origin };
}

function* commandBytes(grid, { origin: base, onProgress, denseOffset = 0 }, table = commandTable(grid, base)) {
  const { size, data, indices } = grid;
  const { enc, names, xs, ys, zs, origin } = table;
  const capacity = Math.min(1 << 20, Math.max(4096, data.length * 64));
  let out = new Uint8Array(capacity), pos = 0, first = true;
  for (let j = 0; j < data.length; j++) {
    if (data[j] < 0) continue;
    const i = indices ? indices[j] : denseOffset + j;
    const row = Math.floor(i / size.x), z = Math.floor(row / size.y);
    const x = i - row * size.x, y = row - z * size.y;
    const a = xs[x] ?? enc.encode('setblock ~' + (origin.x + x));
    const b = ys[y] ?? enc.encode(' ~' + (origin.y + y));
    const c = zs[z] ?? enc.encode(' ~' + (origin.z + z));
    const d = names[data[j]];
    const bytes = a.length + b.length + c.length + d.length + 1;
    if (pos + bytes > out.length) {
      if (pos) yield out.subarray(0, pos);
      out = new Uint8Array(Math.max(capacity, bytes));
      pos = 0;
      onProgress?.(j / data.length);
    }
    if (!first) out[pos++] = 10;
    first = false;
    out.set(a, pos); pos += a.length;
    out.set(b, pos); pos += b.length;
    out.set(c, pos); pos += c.length;
    out.set(d, pos); pos += d.length;
  }
  if (pos) yield out.subarray(0, pos);
}

// Avoid a single multi-GiB text Blob. Numbered members share one origin.
export const MAX_COMMANDS = 30_000_000;
export function writeMcfunction(grid, options = {}) {
  volume(grid);
  if (options.asBlob && grid.data.length > MAX_COMMANDS) return writeMcfunctionZip(grid, options);
  return collect(commandBytes(grid, options), options, false);
}

export async function writeMcfunctionZip(grid, options = {}) {
  volume(grid);
  const { BlobWriter, ZipWriter } = await import('@zip.js/zip.js');
  const zip = new ZipWriter(new BlobWriter('application/zip'), {
    zip64: true, level: 1, useWebWorkers: false
  });
  const length = grid.data.length;
  const limit = options.commandsPerPart ?? (length > MAX_COMMANDS ? 4000000 : Math.max(length, 1));
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid command batch size');
  const count = Math.max(1, Math.ceil(length / limit));
  // Reuse the coordinate and material bytes across every part.
  const table = commandTable(grid, options.origin);
  // Bound parallel compression to two members. Preserve insertion order.
  for (let i = 0; i < count; i += 2) {
    const progress = [0, 0], jobs = [];
    for (let k = 0; k < 2 && i + k < count; k++) {
      const start = (i + k) * limit, end = Math.min(length, start + limit);
      const part = { ...grid, data: grid.data.subarray(start, end),
        indices: grid.indices?.subarray(start, end) };
      const name = count === 1 ? 'structure.mcfunction' :
        'structure-' + String(i + k + 1).padStart(4, '0') + '.mcfunction';
      const chunks = commandBytes(part, { origin: options.origin, denseOffset: start, onProgress(f) {
        progress[k] = f;
        options.onProgress?.((i + progress[0] + progress[1]) / count);
      } }, table);
      jobs.push(zip.add(name, chunkStream(chunks), { bufferedWrite: count > 1 }));
    }
    await Promise.all(jobs);
    options.onProgress?.(Math.min(i + 2, count) / count);
  }
  const file = await zip.close();
  return options.asBlob ? file : new Uint8Array(await file.arrayBuffer());
}
