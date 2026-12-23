/**
 * Minimal QR code encoder (byte mode, error correction level M, versions 1–10).
 *
 * The pairing URL is the only payload HyprLink encodes, and it needs no
 * numeric/alphanumeric/kanji modes. The implementation follows ISO/IEC 18004:
 * data bitstream, Reed–Solomon block structure, function patterns, data
 * placement, mask selection and format/version information.
 *
 * A real phone scan is still user validation; the automated tests check the
 * structure and decode the produced matrix back to the input.
 */

/** Level-M block structure for versions 1–10 (ISO/IEC 18004 table 9). */
const VERSIONS: readonly {
  /** Error-correction codewords per block. */
  ecPerBlock: number;
  /** Blocks with their data codeword count. */
  blocks: readonly number[];
}[] = [
  // v1
  { ecPerBlock: 10, blocks: [16] },
  // v2
  { ecPerBlock: 16, blocks: [28] },
  // v3
  { ecPerBlock: 26, blocks: [44] },
  // v4
  { ecPerBlock: 18, blocks: [32, 32] },
  // v5
  { ecPerBlock: 24, blocks: [43, 43] },
  // v6
  { ecPerBlock: 16, blocks: [27, 27, 27, 27] },
  // v7
  { ecPerBlock: 18, blocks: [31, 31, 31, 31] },
  // v8
  { ecPerBlock: 22, blocks: [38, 38, 39, 39] },
  // v9
  { ecPerBlock: 22, blocks: [36, 36, 36, 37, 37] },
  // v10
  { ecPerBlock: 26, blocks: [43, 43, 43, 43, 44] },
];

const MAX_VERSION = VERSIONS.length;
/** Level M format bits. */
const ECC_FORMAT_BITS = 0b00;

/** Alignment pattern centre coordinates per version (index = version - 1). */
const ALIGNMENT_CENTERS: readonly (readonly number[])[] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

// ----- GF(256), primitive polynomial 0x11D -----

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if ((x & 0x100) !== 0) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!;
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

/** Generator polynomial for `degree` error-correction codewords. */
function rsGenerator(degree: number): number[] {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] = (next[j] ?? 0) ^ poly[j]!;
      next[j + 1] = (next[j + 1] ?? 0) ^ gfMul(poly[j]!, GF_EXP[i]!);
    }
    poly = next;
  }
  return poly;
}

/** Reed–Solomon remainder (the error-correction codewords) for one block. */
export function rsEncode(data: readonly number[], degree: number): number[] {
  const generator = rsGenerator(degree);
  const remainder = new Array<number>(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ remainder[0]!;
    remainder.shift();
    remainder.push(0);
    for (let i = 0; i < degree; i++) {
      remainder[i] = (remainder[i] ?? 0) ^ gfMul(generator[i + 1]!, factor);
    }
  }
  return remainder;
}

// ----- Bitstream -----

class BitBuffer {
  readonly bits: number[] = [];

  push(value: number, length: number): void {
    for (let i = length - 1; i >= 0; i--) this.bits.push((value >>> i) & 1);
  }

  get length(): number {
    return this.bits.length;
  }

  toBytes(): number[] {
    const bytes: number[] = [];
    for (let i = 0; i + 8 <= this.bits.length; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j++) byte = (byte << 1) | this.bits[i + j]!;
      bytes.push(byte);
    }
    return bytes;
  }
}

function dataCodewordCount(version: number): number {
  const spec = VERSIONS[version - 1]!;
  return spec.blocks.reduce((sum, count) => sum + count, 0);
}

/** Block structure of a supported version (used by the decoder test). */
export function qrVersionStructure(version: number): {
  ecPerBlock: number;
  blocks: number[];
  dataCodewords: number;
  totalCodewords: number;
} {
  const spec = VERSIONS[version - 1];
  if (spec === undefined) throw new Error(`unsupported QR version ${version}`);
  const blocks = [...spec.blocks];
  const dataCodewords = blocks.reduce((sum, count) => sum + count, 0);
  return {
    ecPerBlock: spec.ecPerBlock,
    blocks,
    dataCodewords,
    totalCodewords: dataCodewords + spec.ecPerBlock * blocks.length,
  };
}

function chooseVersion(byteLength: number): number {
  for (let version = 1; version <= MAX_VERSION; version++) {
    const countBits = version <= 9 ? 8 : 16;
    const needed = 4 + countBits + byteLength * 8;
    if (needed <= dataCodewordCount(version) * 8) return version;
  }
  throw new Error(`payload of ${byteLength} bytes is too large for the supported QR versions`);
}

/** Mode indicator, length, payload, terminator and pad bytes. */
function buildDataCodewords(version: number, payload: Uint8Array): number[] {
  const capacity = dataCodewordCount(version);
  const buffer = new BitBuffer();
  buffer.push(0b0100, 4); // byte mode
  buffer.push(payload.length, version <= 9 ? 8 : 16);
  for (const byte of payload) buffer.push(byte, 8);
  const capacityBits = capacity * 8;
  const terminator = Math.min(4, capacityBits - buffer.length);
  buffer.push(0, terminator);
  while (buffer.length % 8 !== 0) buffer.push(0, 1);
  const bytes = buffer.toBytes();
  for (let i = bytes.length, pad = true; i < capacity; i++, pad = !pad) {
    bytes.push(pad ? 0xec : 0x11);
  }
  return bytes;
}

/** Splits data into blocks, appends ECC and interleaves both. */
function buildCodewords(version: number, payload: Uint8Array): number[] {
  const spec = VERSIONS[version - 1]!;
  const data = buildDataCodewords(version, payload);
  const dataBlocks: number[][] = [];
  const ecBlocks: number[][] = [];
  let offset = 0;
  for (const count of spec.blocks) {
    const block = data.slice(offset, offset + count);
    offset += count;
    dataBlocks.push(block);
    ecBlocks.push(rsEncode(block, spec.ecPerBlock));
  }
  const result: number[] = [];
  const maxData = Math.max(...dataBlocks.map((block) => block.length));
  for (let i = 0; i < maxData; i++) {
    for (const block of dataBlocks) if (i < block.length) result.push(block[i]!);
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const block of ecBlocks) result.push(block[i]!);
  }
  return result;
}

// ----- Matrix -----

interface Matrix {
  size: number;
  modules: boolean[][];
  functionModules: boolean[][];
}

function createMatrix(version: number): Matrix {
  const size = version * 4 + 17;
  return {
    size,
    modules: Array.from({ length: size }, () => new Array<boolean>(size).fill(false)),
    functionModules: Array.from({ length: size }, () => new Array<boolean>(size).fill(false)),
  };
}

function setFunction(matrix: Matrix, row: number, col: number, dark: boolean): void {
  if (row < 0 || col < 0 || row >= matrix.size || col >= matrix.size) return;
  matrix.modules[row]![col] = dark;
  matrix.functionModules[row]![col] = true;
}

function drawFinder(matrix: Matrix, top: number, left: number): void {
  for (let row = -1; row <= 7; row++) {
    for (let col = -1; col <= 7; col++) {
      const r = top + row;
      const c = left + col;
      if (r < 0 || c < 0 || r >= matrix.size || c >= matrix.size) continue;
      const inside = row >= 0 && row <= 6 && col >= 0 && col <= 6;
      const dark =
        inside &&
        (row === 0 || row === 6 || col === 0 || col === 6 || (row >= 2 && row <= 4 && col >= 2 && col <= 4));
      setFunction(matrix, r, c, dark);
    }
  }
}

function drawFunctionPatterns(matrix: Matrix, version: number): void {
  drawFinder(matrix, 0, 0);
  drawFinder(matrix, 0, matrix.size - 7);
  drawFinder(matrix, matrix.size - 7, 0);

  for (let i = 8; i < matrix.size - 8; i++) {
    setFunction(matrix, 6, i, i % 2 === 0);
    setFunction(matrix, i, 6, i % 2 === 0);
  }

  const centers = ALIGNMENT_CENTERS[version - 1]!;
  for (const row of centers) {
    for (const col of centers) {
      if (
        (row === 6 && col === 6) ||
        (row === 6 && col === matrix.size - 7) ||
        (row === matrix.size - 7 && col === 6)
      ) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunction(matrix, row + dr, col + dc, dark);
        }
      }
    }
  }

  // Reserve the format information areas (filled in after masking).
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      setFunction(matrix, 8, i, false);
      setFunction(matrix, i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunction(matrix, 8, matrix.size - 1 - i, false);
    setFunction(matrix, matrix.size - 1 - i, 8, false);
  }
  setFunction(matrix, matrix.size - 8, 8, true); // dark module

  if (version >= 7) {
    // Version information is 18 bits, placed twice.
    const bits = versionInformation(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = matrix.size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunction(matrix, a, b, dark);
      setFunction(matrix, b, a, dark);
    }
  }
}

function versionInformation(version: number): number {
  let remainder = version;
  for (let i = 0; i < 12; i++) {
    remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
  }
  return (version << 12) | remainder;
}

function formatInformation(mask: number): number {
  const data = (ECC_FORMAT_BITS << 3) | mask;
  let remainder = data;
  for (let i = 0; i < 10; i++) {
    remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
  }
  return ((data << 10) | remainder) ^ 0x5412;
}

function drawFormatInformation(matrix: Matrix, mask: number): void {
  const bits = formatInformation(mask);
  for (let i = 0; i < 15; i++) {
    const dark = ((bits >>> i) & 1) === 1;
    // First copy around the top-left finder.
    if (i < 6) setFunction(matrix, 8, i, dark);
    else if (i < 8) setFunction(matrix, 8, i + 1, dark);
    else if (i === 8) setFunction(matrix, 7, 8, dark);
    else setFunction(matrix, 14 - i, 8, dark);
    // Second copy split between bottom-left and top-right.
    if (i < 8) setFunction(matrix, matrix.size - 1 - i, 8, dark);
    else setFunction(matrix, 8, matrix.size - 15 + i, dark);
  }
}

function placeData(matrix: Matrix, codewords: readonly number[]): void {
  let bitIndex = 0;
  let upward = true;
  for (let col = matrix.size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    for (let i = 0; i < matrix.size; i++) {
      const row = upward ? matrix.size - 1 - i : i;
      for (let c = 0; c < 2; c++) {
        const target = col - c;
        if (matrix.functionModules[row]![target]!) continue;
        if (bitIndex < codewords.length * 8) {
          const byte = codewords[bitIndex >>> 3]!;
          matrix.modules[row]![target] = ((byte >>> (7 - (bitIndex & 7))) & 1) === 1;
          bitIndex++;
        }
        // Remainder bits stay light.
      }
    }
    upward = !upward;
  }
}

function maskCondition(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
  }
}

function applyMask(matrix: Matrix, mask: number): void {
  for (let row = 0; row < matrix.size; row++) {
    for (let col = 0; col < matrix.size; col++) {
      if (matrix.functionModules[row]![col]) continue;
      if (maskCondition(mask, row, col)) matrix.modules[row]![col] = !matrix.modules[row]![col];
    }
  }
}

function cloneMatrix(matrix: Matrix): Matrix {
  return {
    size: matrix.size,
    modules: matrix.modules.map((row) => [...row]),
    functionModules: matrix.functionModules.map((row) => [...row]),
  };
}

/** ISO/IEC 18004 penalty score; lower is better. */
export function penaltyScore(modules: readonly boolean[][]): number {
  const size = modules.length;
  let score = 0;

  const runsOver = (line: readonly boolean[]): number => {
    let result = 0;
    let run = 1;
    for (let i = 1; i < line.length; i++) {
      if (line[i] === line[i - 1]) {
        run++;
      } else {
        if (run >= 5) result += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) result += 3 + (run - 5);
    return result;
  };

  for (let row = 0; row < size; row++) score += runsOver(modules[row]!);
  for (let col = 0; col < size; col++) {
    const column: boolean[] = [];
    for (let row = 0; row < size; row++) column.push(modules[row]![col]!);
    score += runsOver(column);
  }

  for (let row = 0; row < size - 1; row++) {
    for (let col = 0; col < size - 1; col++) {
      const value = modules[row]![col]!;
      if (
        value === modules[row]![col + 1] &&
        value === modules[row + 1]![col] &&
        value === modules[row + 1]![col + 1]
      ) {
        score += 3;
      }
    }
  }

  const finderLike = [true, false, true, true, true, false, true];
  const hasPattern = (line: readonly boolean[], start: number): boolean => {
    for (let i = 0; i < 7; i++) if (line[start + i] !== finderLike[i]) return false;
    return true;
  };
  const checkLine = (line: readonly boolean[]): number => {
    let result = 0;
    for (let i = 0; i + 7 <= line.length; i++) {
      if (!hasPattern(line, i)) continue;
      const before = i >= 4 && line.slice(i - 4, i).every((value) => !value);
      const after = i + 11 <= line.length && line.slice(i + 7, i + 11).every((value) => !value);
      if (before || after) result += 40;
    }
    return result;
  };
  for (let row = 0; row < size; row++) score += checkLine(modules[row]!);
  for (let col = 0; col < size; col++) {
    const column: boolean[] = [];
    for (let row = 0; row < size; row++) column.push(modules[row]![col]!);
    score += checkLine(column);
  }

  let dark = 0;
  for (const row of modules) for (const value of row) if (value) dark++;
  const percent = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;
  return score;
}

/** Encodes UTF-8 text as a QR matrix (rows of "0"/"1", 1 = dark). */
export function encodeQr(text: string): { size: number; rows: string[]; mask: number } {
  const payload = new TextEncoder().encode(text);
  if (payload.length === 0) throw new Error("refusing to encode an empty QR payload");
  const version = chooseVersion(payload.length);
  const matrix = createMatrix(version);
  drawFunctionPatterns(matrix, version);
  placeData(matrix, buildCodewords(version, payload));

  let best: { matrix: Matrix; mask: number; score: number } | null = null;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = cloneMatrix(matrix);
    applyMask(candidate, mask);
    drawFormatInformation(candidate, mask);
    const score = penaltyScore(candidate.modules);
    if (best === null || score < best.score) best = { matrix: candidate, mask, score };
  }

  return {
    size: best!.matrix.size,
    rows: best!.matrix.modules.map((row) => row.map((dark) => (dark ? "1" : "0")).join("")),
    mask: best!.mask,
  };
}
