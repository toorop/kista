import { zlibSync } from "fflate";
import qrcode from "qrcode-generator";
import { crc32Update } from "./zip.js";

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function u32be(n: number): Uint8Array {
  const b = new Uint8Array(4);
  const v = new DataView(b.buffer);
  v.setUint32(0, n >>> 0, false);
  return b;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type);
  const body = new Uint8Array(4 + data.length);
  body.set(typeBytes, 0);
  body.set(data, 4);
  const crc = crc32Update(0, body);

  const out = new Uint8Array(4 + body.length + 4);
  out.set(u32be(data.length), 0);
  out.set(body, 4);
  out.set(u32be(crc), 4 + body.length);
  return out;
}

function encodeIndexedPng(
  width: number,
  height: number,
  palette: Array<[number, number, number]>,
  pixels: Uint8Array
): Uint8Array {
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width, false);
  iv.setUint32(4, height, false);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 3; // Indexed-color palette
  ihdr[10] = 0; // Deflate
  ihdr[11] = 0; // Standard filter
  ihdr[12] = 0; // No interlace

  const plte = new Uint8Array(palette.length * 3);
  for (let i = 0; i < palette.length; i++) {
    plte[i * 3] = palette[i]![0];
    plte[i * 3 + 1] = palette[i]![1];
    plte[i * 3 + 2] = palette[i]![2];
  }

  // Filter type 0 (None) per scanline
  const stride = width + 1;
  const raw = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    raw.set(pixels.subarray(y * width, (y + 1) * width), y * stride + 1);
  }

  const compressed = zlibSync(raw, { level: 6 });
  const chunks = [
    PNG_SIG,
    pngChunk("IHDR", ihdr),
    pngChunk("PLTE", plte),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", new Uint8Array(0)),
  ];

  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/**
 * Generates a crisp 960x504 OpenGraph PNG card (Nordic dark frame + amber accent + scannable QR code).
 * Pure TypeScript + fflate zlib — zero native binaries, ~3 ms CPU, ~4 KB output.
 */
export function buildShareOgCardPng(shareUrl: string): Uint8Array {
  const W = 960;
  const H = 504;

  // Palette indices:
  // 0: #0f1115 (Nordic dark background)
  // 1: #161920 (Elevated card panel)
  // 2: #262b36 (Border)
  // 3: #d4975a (Nordic amber accent)
  // 4: #ffffff (QR card white background)
  // 5: #111318 (QR dark modules)
  const palette: Array<[number, number, number]> = [
    [0x0f, 0x11, 0x15],
    [0x16, 0x19, 0x20],
    [0x26, 0x2b, 0x36],
    [0xd4, 0x97, 0x5a],
    [0xff, 0xff, 0xff],
    [0x11, 0x13, 0x18],
  ];

  const px = new Uint8Array(W * H); // filled with 0 (#0f1115)

  const fillRect = (x: number, y: number, w: number, h: number, colorIdx: number) => {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(W, Math.floor(x + w));
    const y1 = Math.min(H, Math.floor(y + h));
    for (let row = y0; row < y1; row++) {
      px.fill(colorIdx, row * W + x0, row * W + x1);
    }
  };

  const strokeRect = (x: number, y: number, w: number, h: number, thickness: number, colorIdx: number) => {
    fillRect(x, y, w, thickness, colorIdx);
    fillRect(x, y + h - thickness, w, thickness, colorIdx);
    fillRect(x, y, thickness, h, colorIdx);
    fillRect(x + w - thickness, y, thickness, h, colorIdx);
  };

  // Outer elevated card & subtle border
  fillRect(36, 32, W - 72, H - 64, 1);
  strokeRect(36, 32, W - 72, H - 64, 2, 2);

  // Top amber accent stripe
  fillRect(36, 32, W - 72, 6, 3);

  // Minimalist Kista chest monogram on the left side
  const iconX = 112;
  const iconY = 176;
  const iconW = 196;
  const iconH = 152;
  strokeRect(iconX, iconY, iconW, iconH, 12, 3);
  fillRect(iconX, iconY + 52, iconW, 10, 3); // chest lid seam
  fillRect(iconX + 74, iconY + 38, 48, 38, 1); // clasp inner fill
  strokeRect(iconX + 74, iconY + 38, 48, 38, 10, 3); // clasp border
  fillRect(iconX + 94, iconY + 53, 8, 8, 3); // keyhole dot

  // Subtle decorative amber bars under the monogram
  fillRect(iconX, iconY + iconH + 28, 120, 6, 2);
  fillRect(iconX, iconY + iconH + 44, 76, 6, 2);

  // Build QR code on the right side
  const qr = qrcode(0, "M");
  qr.addData(shareUrl, "Byte");
  qr.make();
  const count = qr.getModuleCount();

  const cardSize = 376;
  const cardX = W - 84 - cardSize;
  const cardY = Math.floor((H - cardSize) / 2) + 2;

  // White QR card with crisp quiet zone
  fillRect(cardX, cardY, cardSize, cardSize, 4);

  const pad = 24;
  const avail = cardSize - pad * 2;
  const cell = Math.max(2, Math.floor(avail / count));
  const qrPixelSize = cell * count;
  const qrX = cardX + Math.floor((cardSize - qrPixelSize) / 2);
  const qrY = cardY + Math.floor((cardSize - qrPixelSize) / 2);

  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (qr.isDark(r, c)) {
        fillRect(qrX + c * cell, qrY + r * cell, cell, cell, 5);
      }
    }
  }

  return encodeIndexedPng(W, H, palette, px);
}
