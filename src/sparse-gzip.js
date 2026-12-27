// RFC 1951 dynamic Huffman block for sparse NBT byte arrays. A run of air only
// needs one zero literal and distance-one matches, each up to 258 bytes.
// The output is one ordinary gzip member, with a standard CRC32 trailer.
function reverse(value, width) {
  let out = 0;
  while (width--) { out = (out << 1) | (value & 1); value >>>= 1; }
  return out;
}

// Give the dominant 258-byte match the shortest code (0), followed by
// three 6-bit codes, 26 7-bit codes and 256 10-bit literal codes. With
// distance 1 also encoded as 0, 258 consecutive zeros cost just two bits.
const literal = Uint16Array.from({ length: 256 }, (_, v) => reverse(768 + v, 10));
const lengths = [1, 6, 7, 10];
const codeLengthOrder = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1];
const runBits = new Uint16Array(259), runWidth = new Uint8Array(259);
for (let symbol = 257, n = 3; symbol <= 285; symbol++) {
  const extra = symbol === 285 ? 0 : Math.max(0, ((symbol - 257) >> 2) - 1);
  const width = symbol === 285 ? 1 : symbol < 259 ? 6 : 7;
  const code = reverse(symbol === 285 ? 0 : symbol < 259 ? 32 + symbol - 256 : 70 + symbol - 259, width);
  for (let k = 0; k < (1 << extra) && (symbol === 285 || n < 258); k++, n++) {
    runBits[n] = code | (k << width);
    runWidth[n] = width + extra + 1; // one distance symbol
  }
}

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  let c = byte;
  for (let i = 0; i < 8; i++) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0);
  return c;
});

function advance(table, crc) {
  return table[crc & 255] ^ table[256 + ((crc >>> 8) & 255)] ^
    table[512 + ((crc >>> 16) & 255)] ^ table[768 + (crc >>> 24)];
}

// Precompute the CRC update for 1, 2, 4, ... consecutive zero bytes.
// This keeps the checksum cost logarithmic in empty span length.
const zeros = [];
for (let p = 0; p < 32; p++) {
  const previous = zeros[p - 1];
  const table = new Uint32Array(1024);
  for (let i = 0; i < 1024; i++) {
    const c = (i & 255) << (8 * (i >> 8));
    table[i] = p === 0 ? crcTable[c & 255] ^ (c >>> 8) : advance(previous, advance(previous, c));
  }
  zeros.push(table);
}

export class SparseGzip {
  constructor() {
    this.parts = [];
    this.buffer = new Uint8Array(65536);
    this.buffer.set([31, 139, 8, 0, 0, 0, 0, 0, 0, 255]);
    this.cursor = 10;
    this.bits = 5; // BFINAL=1, BTYPE=10
    this.width = 3;
    this.crc = -1;
    this.size = 0;
    this.put(29, 5); // HLIT: 286 symbols
    this.put(0, 5); // HDIST: distance 1 only
    this.put(codeLengthOrder.length - 4, 4);
    // Four distinct code lengths, each with a two-bit canonical code.
    for (const k of codeLengthOrder) this.put(lengths.includes(k) ? 2 : 0, 3);
    for (let i = 0; i < 256; i++) this.put(3, 2); // 10-bit literals
    for (let i = 0; i < 3; i++) this.put(2, 2); // 6-bit EOB and short matches
    for (let i = 0; i < 26; i++) this.put(1, 2); // 7-bit matches
    this.put(0, 4); // one-bit length-258 and distance codes
  }

  put(code, width) {
    this.bits |= code << this.width;
    this.width += width;
    while (this.width >= 8) {
      this.buffer[this.cursor++] = this.bits;
      this.bits >>>= 8;
      this.width -= 8;
      if (this.cursor === this.buffer.length) {
        this.parts.push(this.buffer);
        this.buffer = new Uint8Array(65536);
        this.cursor = 0;
      }
    }
  }

  byte(b) {
    this.put(literal[b], 10);
    this.crc = crcTable[(this.crc ^ b) & 255] ^ (this.crc >>> 8);
    this.size++;
  }

  air(length) {
    if (!length) return;
    this.size += length;
    let crc = this.crc;
    for (let remaining = length; remaining; remaining &= remaining - 1) {
      crc = advance(zeros[31 - Math.clz32(remaining & -remaining)], crc);
    }
    this.crc = crc;
    this.put(literal[0], 10);
    length--;
    while (length >= 258 * 12) {
      this.put(0, 24);
      length -= 258 * 12;
    }
    if (length >= 258) {
      this.put(0, 2 * Math.floor(length / 258));
      length %= 258;
    }
    if (length >= 3) this.put(runBits[length], runWidth[length]);
    else while (length--) this.put(literal[0], 10);
  }

  finish() {
    this.put(1, 6); // end-of-block symbol 256
    if (this.width) this.put(0, 8 - this.width);
    const trailer = new DataView(new ArrayBuffer(8));
    trailer.setUint32(0, ~this.crc, true);
    trailer.setUint32(4, this.size, true);
    return new Blob([...this.parts, this.buffer.subarray(0, this.cursor), trailer]);
  }
}
