// Generates a crisp custom 256x256 PNG emblem for Solstice Odds Desk using only Node stdlib (node:zlib).

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function clampByte(v) {
  return Math.max(0, Math.min(255, Math.round(v)));
}

export function renderSolsticeEmblemPng(size = 256) {
  const raw = Buffer.alloc(size * (1 + size * 4));
  const cx = size / 2;
  const cy = size / 2;
  const rOuter = size * 0.42;
  const rInner = size * 0.31;
  const rSun = size * 0.14;

  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x += 1) {
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);
      const angle = Math.atan2(dy, dx);

      // Deep midnight-indigo vertical gradient backdrop
      const t = y / (size - 1);
      let r = 10 + t * 14;
      let g = 22 + t * 24;
      let b = 48 + t * 34;

      // Subtle radial telemetry grid ring
      if (Math.abs(dist - rOuter) < 2.2) {
        r = 66;
        g = 196;
        b = 186;
      } else if (Math.abs(dist - rInner) < 1.5 && Math.cos(angle * 12) > 0) {
        r = 44;
        g = 128;
        b = 152;
      }

      // Probability convergence arc (upper 270 deg in warm amber-gold)
      const normAngle = (angle + Math.PI * 2.5) % (Math.PI * 2);
      if (Math.abs(dist - (rOuter - 10)) < 4.5 && normAngle < Math.PI * 1.65) {
        const glow = normAngle / (Math.PI * 1.65);
        r = 242;
        g = 178 + glow * 42;
        b = 58;
      }

      // Central solstice compass diamond & core
      const manhattan = Math.abs(dx) + Math.abs(dy);
      if (manhattan < rSun * 1.55 && Math.abs(Math.abs(dx) - Math.abs(dy)) > 1.5) {
        const coreMix = Math.max(0, 1 - manhattan / (rSun * 1.55));
        r = 248;
        g = 204 + coreMix * 44;
        b = 96 + coreMix * 72;
      }
      if (dist < rSun * 0.48) {
        r = 16;
        g = 36;
        b = 64;
      }

      // Diagonal crosshair rays
      if (dist > rSun * 1.65 && dist < rInner - 4) {
        const onAxis = Math.abs(dx) < 1.6 || Math.abs(dy) < 1.6;
        if (onAxis) {
          r = 112;
          g = 216;
          b = 204;
        }
      }

      const px = rowStart + 1 + x * 4;
      raw[px] = clampByte(r);
      raw[px + 1] = clampByte(g);
      raw[px + 2] = clampByte(b);
      raw[px + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function main() {
  const here = dirname(fileURLToPath(import.meta.url));
  const outPath = resolve(here, '../assets/avatar.png');
  mkdirSync(dirname(outPath), { recursive: true });
  const png = renderSolsticeEmblemPng(256);
  writeFileSync(outPath, png);
  console.log(`Generated ${outPath} (${png.length} bytes)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
