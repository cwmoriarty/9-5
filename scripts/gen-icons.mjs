// Generates 16x16, 48x48, and 128x128 PNG icons for the 9–5 extension using only built-in Node modules.
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const iconsDir = path.join(root, "extension", "icons");
mkdirSync(iconsDir, { recursive: true });

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
}

function renderIcon(size) {
    // Milkweed green (#2d6a4f) rounded square with a white clock face showing 9:00–5:00 wedge / hands.
    const raw = Buffer.alloc(size * (1 + size * 4));
    const pad = size * 0.06;
    const rad = size * 0.22;
    const cx = (size - 1) / 2;
    const cy = (size - 1) / 2;
    const ringOuter = size * 0.34;
    const ringInner = size * 0.265;
    const stroke = Math.max(1.1, size * 0.075);

    function roundedRectDist(x, y) {
        const half = size / 2 - pad - rad;
        const dx = Math.max(Math.abs(x - cx) - half, 0);
        const dy = Math.max(Math.abs(y - cy) - half, 0);
        return Math.hypot(dx, dy) - rad;
    }

    function segDist(px, py, ax, ay, bx, by) {
        const vx = bx - ax;
        const vy = by - ay;
        const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / (vx * vx + vy * vy)));
        return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
    }

    for (let y = 0; y < size; y++) {
        const rowOff = y * (1 + size * 4);
        raw[rowOff] = 0; // filter None
        for (let x = 0; x < size; x++) {
            const p = rowOff + 1 + x * 4;
            const bgD = roundedRectDist(x, y);
            const bgAlpha = Math.max(0, Math.min(1, 0.5 - bgD));
            if (bgAlpha <= 0) continue;

            const d = Math.hypot(x - cx, y - cy);
            const ringD = Math.max(d - ringOuter, ringInner - d);
            // Hour hand to 9 o'clock, minute/end hand to 5 o'clock (150 deg from 12 o'clock -> +60 deg from +x)
            const h9 = segDist(x, y, cx, cy, cx - ringInner * 0.72, cy) - stroke * 0.5;
            const a5 = (60 * Math.PI) / 180;
            const h5 = segDist(x, y, cx, cy, cx + Math.cos(a5) * ringInner * 0.78, cy + Math.sin(a5) * ringInner * 0.78) - stroke * 0.5;
            const fgD = Math.min(ringD, h9, h5);
            const fg = Math.max(0, Math.min(1, 0.5 - fgD));

            raw[p] = Math.round(0x2d * (1 - fg) + 0xff * fg);
            raw[p + 1] = Math.round(0x6a * (1 - fg) + 0xff * fg);
            raw[p + 2] = Math.round(0x4f * (1 - fg) + 0xff * fg);
            raw[p + 3] = Math.round(bgAlpha * 255);
        }
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size, 0);
    ihdr.writeUInt32BE(size, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

for (const size of [16, 48, 128]) {
    const file = path.join(iconsDir, `icon-${size}.png`);
    writeFileSync(file, renderIcon(size));
    console.log(`wrote ${path.relative(root, file)} (${size}x${size})`);
}
for (const size of [192, 512]) {
    const file = path.join(root, "public", `icon-${size}.png`);
    writeFileSync(file, renderIcon(size));
    console.log(`wrote ${path.relative(root, file)} (${size}x${size})`);
}
