/**
 * Gerador puro em Node.js (zero dependências externas) para os ícones PNG do PWA (192x192 e 512x512)
 * seguindo fielmente o Manual de Identidade Visual do AprendeJunto (EducaTech):
 * - Fundo escuro (#10142A)
 * - Balão esquerdo Azul Saber (#3D4FD6)
 * - Balão direito Azul Céu (#5CC8FF)
 * - Moeda central Coral Dúvida (#FF6B5B)
 * - ZERO verde em toda a paleta!
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const COLORS = {
  bg: [0x10, 0x14, 0x2a, 255],      // #10142A
  primary: [0x3d, 0x4f, 0xd6, 255], // #3D4FD6 Azul Saber
  sky: [0x5c, 0xc8, 0xff, 255],     // #5CC8FF Azul Céu
  coral: [0xff, 0x6b, 0x5b, 255],   // #FF6B5B Coral Dúvida
  white: [0xff, 0xff, 0xff, 255],   // Detalhe "1" na moeda
};

function makeCrcTable() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}
const CRC_TABLE = makeCrcTable();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function inRoundedRect(nx, ny, x0, y0, w, h, r) {
  if (nx < x0 || nx > x0 + w || ny < y0 || ny > y0 + h) return false;
  const cx = Math.max(x0 + r, Math.min(nx, x0 + w - r));
  const cy = Math.max(y0 + r, Math.min(ny, y0 + h - r));
  const dx = nx - cx;
  const dy = ny - cy;
  return dx * dx + dy * dy <= r * r;
}

function sign(p1x, p1y, p2x, p2y, p3x, p3y) {
  return (p1x - p3x) * (p2y - p3y) - (p2x - p3x) * (p1y - p3y);
}

function inTriangle(px, py, x1, y1, x2, y2, x3, y3) {
  const d1 = sign(px, py, x1, y1, x2, y2);
  const d2 = sign(px, py, x2, y2, x3, y3);
  const d3 = sign(px, py, x3, y3, x1, y1);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

function samplePixel(nx, ny) {
  // Moeda central Coral Dúvida (#FF6B5B) em (0.48, 0.48), raio 0.125
  const coinCx = 0.485;
  const coinCy = 0.475;
  const coinR = 0.125;
  const dxCoin = nx - coinCx;
  const dyCoin = ny - coinCy;
  const distCoinSq = dxCoin * dxCoin + dyCoin * dyCoin;

  if (distCoinSq <= coinR * coinR) {
    // Número "1" estilizado no centro da moeda
    const inStem = nx >= coinCx - 0.012 && nx <= coinCx + 0.014 && ny >= coinCy - 0.048 && ny <= coinCy + 0.048;
    const inTopFlag = nx >= coinCx - 0.030 && nx <= coinCx + 0.014 && ny >= coinCy - 0.048 && ny <= coinCy - 0.026;
    const inBase = nx >= coinCx - 0.028 && nx <= coinCx + 0.030 && ny >= coinCy + 0.030 && ny <= coinCy + 0.048;
    if (inStem || inTopFlag || inBase) {
      return COLORS.white;
    }
    return COLORS.coral;
  }

  // Balão direito Azul Céu (#5CC8FF)
  const rightBody = inRoundedRect(nx, ny, 0.46, 0.36, 0.36, 0.32, 0.10);
  const rightTail = inTriangle(nx, ny, 0.66, 0.66, 0.76, 0.66, 0.80, 0.79);
  if (rightBody || rightTail) {
    return COLORS.sky;
  }

  // Balão esquerdo Azul Saber (#3D4FD6)
  const leftBody = inRoundedRect(nx, ny, 0.17, 0.24, 0.36, 0.34, 0.10);
  const leftTail = inTriangle(nx, ny, 0.23, 0.56, 0.35, 0.56, 0.20, 0.72);
  if (leftBody || leftTail) {
    return COLORS.primary;
  }

  return COLORS.bg;
}

function renderIconPng(size) {
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);

  // Supersampling 2x2 para bordas suaves (anti-aliasing)
  const offsets = [0.25, 0.75];

  for (let y = 0; y < size; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // PNG filter None
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (const oy of offsets) {
        for (const ox of offsets) {
          const c = samplePixel((x + ox) / size, (y + oy) / size);
          r += c[0];
          g += c[1];
          b += c[2];
          a += c[3];
        }
      }
      const idx = rowStart + 1 + x * 4;
      raw[idx] = Math.round(r / 4);
      raw[idx + 1] = Math.round(g / 4);
      raw[idx + 2] = Math.round(b / 4);
      raw[idx + 3] = Math.round(a / 4);
    }
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const iconsDir = path.join(__dirname, '..', 'public', 'icons');
fs.mkdirSync(iconsDir, { recursive: true });

for (const size of [192, 512]) {
  const out = path.join(iconsDir, `icon-${size}.png`);
  fs.writeFileSync(out, renderIconPng(size));
  console.log(`Ícone gerado: ${out}`);
}
