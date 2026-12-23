import { describe, expect, test } from "bun:test";
import { encodeQr, qrVersionStructure, rsEncode } from "./qr.ts";

/**
 * Independent decoder used to validate the encoder: rebuilds the function
 * mask from the QR specification, extracts the format information, unmasks,
 * reads the interleaved codewords, checks the Reed–Solomon blocks and parses
 * the byte-mode payload back.
 */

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

function functionMask(size: number, version: number): boolean[][] {
  const mask = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const mark = (row: number, col: number): void => {
    if (row >= 0 && col >= 0 && row < size && col < size) mask[row]![col] = true;
  };
  for (let row = -1; row <= 7; row++) {
    for (let col = -1; col <= 7; col++) {
      mark(row, col);
      mark(row, size - 7 + col);
      mark(size - 7 + row, col);
    }
  }
  for (let i = 0; i < size; i++) {
    mark(6, i);
    mark(i, 6);
  }
  for (const row of ALIGNMENT_CENTERS[version - 1]!) {
    for (const col of ALIGNMENT_CENTERS[version - 1]!) {
      if (
        (row === 6 && col === 6) ||
        (row === 6 && col === size - 7) ||
        (row === size - 7 && col === 6)
      ) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) mark(row + dr, col + dc);
      }
    }
  }
  for (let i = 0; i <= 8; i++) {
    mark(8, i);
    mark(i, 8);
  }
  for (let i = 0; i < 8; i++) {
    mark(8, size - 1 - i);
    mark(size - 1 - i, 8);
  }
  mark(size - 8, 8);
  if (version >= 7) {
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 3; j++) {
        mark(size - 11 + j, i);
        mark(i, size - 11 + j);
      }
    }
  }
  return mask;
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

function decode(text: string): { version: number; mask: number; payload: string } {
  const qr = encodeQr(text);
  const size = qr.size;
  const version = (size - 17) / 4;
  const grid = qr.rows.map((row) => [...row].map((value) => value === "1"));

  const bitAt = (row: number, col: number): number => (grid[row]![col] ? 1 : 0);

  // Format information, both copies, bit i = LSB first.
  let first = 0;
  let second = 0;
  for (let i = 0; i < 15; i++) {
    let row: number;
    let col: number;
    if (i < 6) [row, col] = [8, i];
    else if (i < 8) [row, col] = [8, i + 1];
    else if (i === 8) [row, col] = [7, 8];
    else [row, col] = [14 - i, 8];
    first |= bitAt(row, col) << i;
    if (i < 8) [row, col] = [size - 1 - i, 8];
    else [row, col] = [8, size - 15 + i];
    second |= bitAt(row, col) << i;
  }
  expect(second).toBe(first);
  const format = first ^ 0x5412;
  let check = format;
  for (let i = 14; i >= 10; i--) {
    if (((check >>> i) & 1) === 1) check ^= 0x537 << (i - 10);
  }
  expect(check).toBe(0);
  const eccBits = (format >>> 13) & 0b11;
  expect(eccBits).toBe(0b00); // level M
  const mask = (format >>> 10) & 0b111;

  // Unmask and read the zigzag.
  const isFunction = functionMask(size, version);
  const bits: number[] = [];
  let upward = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    for (let i = 0; i < size; i++) {
      const row = upward ? size - 1 - i : i;
      for (let c = 0; c < 2; c++) {
        const target = col - c;
        if (isFunction[row]![target]) continue;
        let value = grid[row]![target]!;
        if (maskCondition(mask, row, target)) value = !value;
        bits.push(value ? 1 : 0);
      }
    }
    upward = !upward;
  }
  const structure = qrVersionStructure(version);
  const totalBits = structure.totalCodewords * 8;
  expect(bits.length).toBeGreaterThanOrEqual(totalBits);
  const codewords: number[] = [];
  for (let i = 0; i < totalBits; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j]!;
    codewords.push(byte);
  }

  // Deinterleave data and error-correction blocks.
  const dataBlocks: number[][] = structure.blocks.map(() => []);
  const ecBlocks: number[][] = structure.blocks.map(() => []);
  const maxData = Math.max(...structure.blocks);
  let index = 0;
  for (let i = 0; i < maxData; i++) {
    for (let block = 0; block < structure.blocks.length; block++) {
      if (i < structure.blocks[block]!) dataBlocks[block]!.push(codewords[index++]!);
    }
  }
  for (let i = 0; i < structure.ecPerBlock; i++) {
    for (let block = 0; block < structure.blocks.length; block++) {
      ecBlocks[block]!.push(codewords[index++]!);
    }
  }
  expect(index).toBe(codewords.length);
  for (let block = 0; block < dataBlocks.length; block++) {
    expect(rsEncode(dataBlocks[block]!, structure.ecPerBlock)).toEqual(ecBlocks[block]!);
  }

  // Parse the byte-mode payload.
  const dataBits: number[] = [];
  for (const block of dataBlocks) {
    for (const byte of block) for (let bit = 7; bit >= 0; bit--) dataBits.push((byte >>> bit) & 1);
  }
  const read = (offset: number, length: number): number => {
    let value = 0;
    for (let i = 0; i < length; i++) value = (value << 1) | dataBits[offset + i]!;
    return value;
  };
  expect(read(0, 4)).toBe(0b0100);
  const countBits = version <= 9 ? 8 : 16;
  const length = read(4, countBits);
  const bytes: number[] = [];
  for (let i = 0; i < length; i++) bytes.push(read(4 + countBits + i * 8, 8));
  return { version, mask, payload: new TextDecoder().decode(Uint8Array.from(bytes)) };
}

describe("QR encoder", () => {
  test("round-trips payloads across versions 1–10", () => {
    for (const length of [5, 10, 20, 35, 60, 90, 120, 150, 170]) {
      const text = `https://hyprlink.local:4443/pair#${"A".repeat(length)}`;
      const result = decode(text);
      expect(result.payload).toBe(text);
      expect(result.version).toBeGreaterThanOrEqual(1);
      expect(result.version).toBeLessThanOrEqual(10);
    }
  });

  test("round-trips UTF-8 text", () => {
    const text = "HyprLink · laptop → phone · 世界";
    expect(decode(text).payload).toBe(text);
  });

  test("draws the finder pattern and timing pattern", () => {
    const qr = encodeQr("https://hyprlink.local:4443/pair#abcdefghijklmnopqrstuvwxyz012345");
    const topLeft = qr.rows.slice(0, 7).map((row) => row.slice(0, 7));
    expect(topLeft).toEqual([
      "1111111",
      "1000001",
      "1011101",
      "1011101",
      "1011101",
      "1000001",
      "1111111",
    ]);
    for (let i = 8; i < qr.size - 8; i++) {
      expect(qr.rows[6]![i]).toBe(i % 2 === 0 ? "1" : "0");
      expect(qr.rows[i]![6]).toBe(i % 2 === 0 ? "1" : "0");
    }
  });

  test("rejects empty and oversized payloads", () => {
    expect(() => encodeQr("")).toThrow();
    expect(() => encodeQr("A".repeat(400))).toThrow(/too large/);
  });

  test("every mask choice is a valid format code", () => {
    // Different payloads exercise different masks; the decoder validates each
    // format code's BCH remainder, so a spread of inputs covers the variants.
    const masks = new Set<number>();
    for (let i = 0; i < 40; i++) masks.add(decode(`pair-${i}-${"x".repeat(i * 4)}`).mask);
    expect(masks.size).toBeGreaterThan(1);
  });
});
