// Procedural 512x512 PNG avatar generator for Tidecrest Perps Desk (Node 22+, stdlib only).
// Writes ../assets/avatar.png: a crisp geometric nautical-crest / dual-wave emblem in deep navy,
// emerald teal, and warm gold representing beta-neutral long/short equilibrium.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';

const WIDTH = 512;
const HEIGHT = 512;

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([len, typeBytes, data, crc]);
}

function clampByte(v) {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function blendPixel(rgba, idx, r, g, b, alpha) {
  const a = Math.max(0, Math.min(1, alpha));
  const inv = 1 - a;
  rgba[idx] = clampByte(rgba[idx] * inv + r * a);
  rgba[idx + 1] = clampByte(rgba[idx + 1] * inv + g * a);
  rgba[idx + 2] = clampByte(rgba[idx + 2] * inv + b * a);
  rgba[idx + 3] = 255;
}

function renderAvatar() {
  const rgba = Buffer.alloc(WIDTH * HEIGHT * 4);
  const cx = WIDTH / 2;
  const cy = HEIGHT / 2;

  for (let y = 0; y < HEIGHT; y += 1) {
    const ny = (y - cy) / (HEIGHT / 2);
    for (let x = 0; x < WIDTH; x += 1) {
      const nx = (x - cx) / (WIDTH / 2);
      const r = Math.hypot(nx, ny);
      const idx = (y * WIDTH + x) * 4;

      // Deep ocean navy radial backdrop
      const grad = Math.max(0, 1 - r * 0.85);
      rgba[idx] = clampByte(9 + grad * 14);
      rgba[idx + 1] = clampByte(20 + grad * 28);
      rgba[idx + 2] = clampByte(38 + grad * 46);
      rgba[idx + 3] = 255;

      // Outer luminous ring
      const ringDist = Math.abs(r - 0.82);
      if (ringDist < 0.035) {
        const a = Math.max(0, 1 - ringDist / 0.035);
        blendPixel(rgba, idx, 64, 212, 198, a * 0.85);
      }
      const innerRing = Math.abs(r - 0.74);
      if (innerRing < 0.012) {
        const a = Math.max(0, 1 - innerRing / 0.012);
        blendPixel(rgba, idx, 236, 196, 98, a * 0.55);
      }

      // Subtle compass grid inside inner circle
      if (r < 0.72) {
        if (Math.abs(ny) < 0.008) {
          blendPixel(rgba, idx, 148, 184, 212, 0.35);
        }
        if (Math.abs(nx) < 0.008) {
          blendPixel(rgba, idx, 148, 184, 212, 0.25);
        }

        // Dual opposing harmonic waves (long emerald wave & short gold counter-wave)
        const waveLong = -0.22 * Math.sin(nx * Math.PI * 1.65) - 0.12 * Math.cos(nx * Math.PI * 0.8);
        const waveShort = 0.22 * Math.sin(nx * Math.PI * 1.65) + 0.12 * Math.cos(nx * Math.PI * 0.8);

        const dLong = Math.abs(ny - waveLong);
        if (dLong < 0.055) {
          const a = Math.max(0, 1 - dLong / 0.055);
          blendPixel(rgba, idx, 36, 218, 172, a * 0.95);
        }
        const dShort = Math.abs(ny - waveShort);
        if (dShort < 0.055) {
          const a = Math.max(0, 1 - dShort / 0.055);
          blendPixel(rgba, idx, 245, 184, 65, a * 0.95);
        }

        // Central equilibrium diamond crest
        const diamond = Math.abs(nx) + Math.abs(ny);
        if (diamond < 0.22) {
          const edge = Math.abs(diamond - 0.18);
          if (diamond < 0.16) {
            blendPixel(rgba, idx, 14, 30, 52, 0.92);
          }
          if (edge < 0.03) {
            const a = Math.max(0, 1 - edge / 0.03);
            blendPixel(rgba, idx, 248, 236, 198, a * 0.95);
          }
        }
        if (diamond < 0.065) {
          blendPixel(rgba, idx, 54, 226, 194, 0.95);
        }
      }
    }
  }

  const stride = WIDTH * 4 + 1;
  const raw = Buffer.alloc(stride * HEIGHT);
  for (let y = 0; y < HEIGHT; y += 1) {
    raw[y * stride] = 0;
    rgba.copy(raw, y * stride + 1, y * WIDTH * 4, (y + 1) * WIDTH * 4);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(WIDTH, 0);
  ihdr.writeUInt32BE(HEIGHT, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const outPath = resolve(new URL('../assets/avatar.png', import.meta.url).pathname);
mkdirSync(dirname(outPath), { recursive: true });
const png = renderAvatar();
writeFileSync(outPath, png);
console.log(`Generated ${WIDTH}x${HEIGHT} PNG avatar (${png.length} bytes) -> ${outPath}`);
