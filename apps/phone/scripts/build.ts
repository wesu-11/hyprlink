import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

/**
 * Builds the phone PWA into apps/phone/dist with Bun's bundler.
 *
 * The daemon serves that directory over HTTPS. Icons are generated as real
 * PNGs (a tiny encoder) so the manifest has installable 192/512 sizes without
 * adding an image dependency.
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

/** Minimal monochrome app icon: dark field with an H mark. */
function iconPng(size: number): Buffer {
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  const background = [0x0b, 0x0b, 0x0c, 0xff] as const;
  const foreground = [0xec, 0xec, 0xee, 0xff] as const;
  const left = Math.round(size * 0.3);
  const right = Math.round(size * 0.7);
  const bar = Math.max(2, Math.round(size * 0.09));
  const vertical = Math.round(size * 0.24);
  const verticalEnd = Math.round(size * 0.76);
  const horizontalStart = Math.round(size * 0.44);
  const horizontalEnd = Math.round(size * 0.56);
  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      const inLeftBar = x >= left && x < left + bar && y >= vertical && y < verticalEnd;
      const inRightBar = x >= right - bar && x < right && y >= vertical && y < verticalEnd;
      const inCross =
        y >= horizontalStart && y < horizontalEnd && x >= left && x < right;
      const color = inLeftBar || inRightBar || inCross ? foreground : background;
      const offset = y * stride + 1 + x * 4;
      raw[offset] = color[0];
      raw[offset + 1] = color[1];
      raw[offset + 2] = color[2];
      raw[offset + 3] = color[3];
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
