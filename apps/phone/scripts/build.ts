import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

/**
 * Builds the phone PWA into apps/phone/dist with Bun's bundler.
 *
 * The daemon serves that directory over HTTPS. Icons are generated as real
 * PNGs (a tiny encoder) so the manifest has installable 192/512 sizes without
 * adding an image dependency. The rasterized mark mirrors
 * `src/components/SparkLogo.tsx` and `public/icon.svg`.
 */

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

const result = await Bun.build({
  entrypoints: [join(root, "src", "main.tsx")],
  outdir: dist,
  target: "browser",
  minify: false,
  sourcemap: "none",
  define: { "process.env.NODE_ENV": '"production"' },
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

cpSync(join(root, "index.html"), join(dist, "index.html"));
cpSync(join(root, "src", "styles.css"), join(dist, "styles.css"));
cpSync(join(root, "public"), dist, { recursive: true });

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let value = n;
    for (let k = 0; k < 8; k++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[n] = value >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, Buffer.from(data)])), 0);
  return Buffer.concat([length, typeBytes, Buffer.from(data), crc]);
}

/**
 * Cubic strokes of the Spark mark in the 88x112 viewBox used by SparkLogo
 * and public/icon.svg (centered on 40,52). [x0,y0,c1x,c1y,c2x,c2y,x3,y3]
 */
const LOGO_CURVES: ReadonlyArray<readonly number[]> = [
  [20, 2, 22.24, 16, 35, 22.82, 49, 17.5],
  [49, 17.5, 35, 22.82, 16.52, 39.76, 7, 56],
  [7, 56, 16.52, 39.76, 13.88, 23.7, 1, 19.5],
  [1, 19.5, 13.88, 23.7, 22.24, 16, 20, 2],
  [73, 45, 65.16, 59, 67.8, 73.08, 79, 77],
  [79, 77, 67.8, 73.08, 60.32, 84.08, 62, 102],
  [62, 102, 60.32, 84.08, 47.56, 76.6, 33, 85],
  [33, 85, 47.56, 76.6, 65.16, 59, 73, 45],
  [19.5, 40.5, 32, 42, 40, 62, 55, 64.5],
];

function cubic(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
}

const LOGO_SEGMENTS: ReadonlyArray<readonly [number, number, number, number]> = (() => {
  const segments: Array<readonly [number, number, number, number]> = [];
  const steps = 24;
  for (const curve of LOGO_CURVES) {
    let previousX = curve[0]!;
    let previousY = curve[1]!;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const x = cubic(curve[0]!, curve[2]!, curve[4]!, curve[6]!, t);
      const y = cubic(curve[1]!, curve[3]!, curve[5]!, curve[7]!, t);
      segments.push([previousX, previousY, x, y]);
      previousX = x;
      previousY = y;
    }
  }
  return segments;
})();

const STROKE_RADIUS_SQUARED = 1.5 * 1.5;

function insideMark(lx: number, ly: number): boolean {
  if (lx < -1.5 || lx > 81.5 || ly < 0 || ly > 104.5) return false;
  for (const [ax, ay, bx, by] of LOGO_SEGMENTS) {
    const vx = bx - ax;
    const vy = by - ay;
    const wx = lx - ax;
    const wy = ly - ay;
    const lengthSq = vx * vx + vy * vy;
    const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, (wx * vx + wy * vy) / lengthSq));
    const dx = wx - t * vx;
    const dy = wy - t * vy;
    if (dx * dx + dy * dy <= STROKE_RADIUS_SQUARED) return true;
  }
  return false;
}

/** Minimal monochrome app icon: dark field with the HyprLink Spark mark. */
function iconPng(size: number): Buffer {
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  const background = [0x11, 0x11, 0x11, 0xff] as const;
  const foreground = [0xf0, 0xf0, 0xf0, 0xff] as const;
  const pixelsPerUnit = (size * 0.63) / 112;
  const half = size / 2;
  const samples = 4;
  const markHalfWidth = 42 * pixelsPerUnit + 2;
  const markHalfHeight = 54 * pixelsPerUnit + 2;

  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      let coverage = 0;
      if (
        Math.abs(x + 0.5 - half) <= markHalfWidth &&
        Math.abs(y + 0.5 - half) <= markHalfHeight
      ) {
        let hits = 0;
        for (let sy = 0; sy < samples; sy++) {
          for (let sx = 0; sx < samples; sx++) {
            const px = x + (sx + 0.5) / samples;
            const py = y + (sy + 0.5) / samples;
            const lx = (px - half) / pixelsPerUnit + 40;
            const ly = (py - half) / pixelsPerUnit + 52;
            if (insideMark(lx, ly)) hits += 1;
          }
        }
        coverage = hits / (samples * samples);
      }
      const offset = y * stride + 1 + x * 4;
      for (let channel = 0; channel < 4; channel++) {
        raw[offset + channel] = Math.round(
          background[channel]! +
            (foreground[channel]! - background[channel]!) * coverage,
        );
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array()),
  ]);
}

for (const size of [192, 512]) {
  writeFileSync(join(dist, `icon-${size}.png`), iconPng(size));
}

console.log(`phone PWA built into ${dist}`);
