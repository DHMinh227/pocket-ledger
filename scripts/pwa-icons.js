import { deflateSync } from 'node:zlib';

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, crcInput, crc]);
}

function encodeRgbaPng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // Filter type 0 (None)
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit depth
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

function clamp(value, min, max) {
  return value < min ? min : (value > max ? max : value);
}

function sdRoundedBox(px, py, cx, cy, hx, hy, r) {
  const qx = Math.abs(px - cx) - hx + r;
  const qy = Math.abs(py - cy) - hy + r;
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const h = clamp((pax * bax + pay * bay) / (bax * bax + bay * bay), 0, 1);
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function blendOver(rgba, offset, r, g, b, alpha) {
  if (alpha <= 0) return;
  const srcA = clamp(alpha, 0, 1);
  const dstA = rgba[offset + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  rgba[offset] = Math.round((r * srcA + rgba[offset] * dstA * (1 - srcA)) / outA);
  rgba[offset + 1] = Math.round((g * srcA + rgba[offset + 1] * dstA * (1 - srcA)) / outA);
  rgba[offset + 2] = Math.round((b * srcA + rgba[offset + 2] * dstA * (1 - srcA)) / outA);
  rgba[offset + 3] = Math.round(outA * 255);
}

function coverage(distance, aa) {
  return clamp(0.5 - distance / aa, 0, 1);
}

/**
 * Renders a crisp, anti-aliased Pocket Ledger PNG icon at any square resolution.
 * Uses the brand deep indigo (#1e1d33), lime badge (#dff68a), and dark wallet mark (#242238).
 */
export function renderPocketLedgerIcon(size, { maskable = false, fullBleed = false } = {}) {
  const rgba = Buffer.alloc(size * size * 4);
  const aa = 1.25 / size;
  const badgeScale = maskable ? 0.56 : 0.66;
  const badgeHalf = badgeScale / 2;
  const badgeRadius = badgeScale * 0.28;

  // Wallet geometry normalized inside the centered lime badge
  const wScale = badgeScale * 0.6;
  const stroke = Math.max(0.022, wScale * 0.088);

  const bgR = 0x1e;
  const bgG = 0x1d;
  const bgB = 0x33;

  const badgeR = 0xdf;
  const badgeG = 0xf6;
  const badgeB = 0x8a;

  const inkR = 0x24;
  const inkG = 0x22;
  const inkB = 0x38;

  const outerRadius = (maskable || fullBleed) ? 0 : 0.22;

  for (let y = 0; y < size; y += 1) {
    const ny = (y + 0.5) / size;
    for (let x = 0; x < size; x += 1) {
      const nx = (x + 0.5) / size;
      const offset = (y * size + x) * 4;

      // 1. Deep indigo background (full-bleed for maskable/Apple touch, rounded square for standard any)
      if (outerRadius === 0) {
        rgba[offset] = bgR;
        rgba[offset + 1] = bgG;
        rgba[offset + 2] = bgB;
        rgba[offset + 3] = 255;
      } else {
        const bgDist = sdRoundedBox(nx, ny, 0.5, 0.5, 0.48, 0.48, outerRadius);
        const bgAlpha = coverage(bgDist, aa);
        if (bgAlpha <= 0) continue;
        blendOver(rgba, offset, bgR, bgG, bgB, bgAlpha);
      }

      // 2. Centered lime badge (#dff68a) matching the sidebar brand-mark
      const badgeDist = sdRoundedBox(nx, ny, 0.5, 0.5, badgeHalf, badgeHalf, badgeRadius);
      const badgeAlpha = coverage(badgeDist, aa);
      if (badgeAlpha > 0) {
        blendOver(rgba, offset, badgeR, badgeG, badgeB, badgeAlpha);
      }

      // 3. Crisp geometric wallet icon inside badge (#242238)
      // Transform coordinates to wallet space [-0.5, 0.5]
      const wx = (nx - 0.5) / wScale;
      const wy = (ny - 0.5) / wScale;
      if (Math.abs(wx) <= 0.65 && Math.abs(wy) <= 0.65) {
        const halfStroke = (stroke / wScale) * 0.5;
        const aaW = aa / wScale;

        // Main wallet body outline (rounded box)
        const bodyDist = Math.abs(sdRoundedBox(wx, wy, 0.0, 0.06, 0.44, 0.33, 0.12)) - halfStroke;

        // Top pocket flap bar
        const flapLine = sdSegment(wx, wy, -0.34, -0.35, 0.32, -0.35) - halfStroke;
        const flapLeftArc = Math.abs(sdRoundedBox(wx, wy, -0.02, -0.25, 0.42, 0.1, 0.1)) - halfStroke;
        const flapDist = wy < -0.14 ? Math.min(flapLine, flapLeftArc) : 1;

        // Right clasp pocket notch (pill-shaped clasp on right edge)
        const claspDist = Math.abs(sdRoundedBox(wx, wy, 0.27, 0.08, 0.19, 0.11, 0.1)) - halfStroke;

        // Clasp button dot inside clasp
        const dotDist = Math.hypot(wx - 0.21, wy - 0.08) - halfStroke * 1.15;

        const walletDist = Math.min(bodyDist, flapDist, claspDist, dotDist);
        const walletAlpha = coverage(walletDist, aaW);
        if (walletAlpha > 0) {
          blendOver(rgba, offset, inkR, inkG, inkB, walletAlpha);
        }
      }
    }
  }

  return encodeRgbaPng(size, size, rgba);
}

/** Generates the full PWA & iOS Safari PNG icon suite. */
export function generatePwaIcons() {
  return {
    'pwa-192x192.png': renderPocketLedgerIcon(192, { maskable: false }),
    'pwa-512x512.png': renderPocketLedgerIcon(512, { maskable: false }),
    'pwa-maskable-512x512.png': renderPocketLedgerIcon(512, { maskable: true }),
    'apple-touch-icon.png': renderPocketLedgerIcon(180, { fullBleed: true }),
  };
}
