// 生成 64x64 的 icon.ico（无依赖）：圆角渐变方块 + 白色播放三角
const fs = require('fs');
const path = require('path');

const S = 64;
const px = Buffer.alloc(S * S * 4);

function mix(c1, c2, t) {
  return [c1[0] + (c2[0] - c1[0]) * t, c1[1] + (c2[1] - c1[1]) * t, c1[2] + (c2[2] - c1[2]) * t];
}
const c1 = [60, 150, 240];   // 蓝
const c2 = [140, 92, 240];   // 紫

function inRoundRect(x, y, r) {
  const min = 2, max = S - 2;
  if (x < min || y < min || x > max || y > max) return false;
  const dx = Math.min(Math.max(0, x - (min + r)), Math.max(0, max - r - x + 0));
  // 简化：四角圆
  const cx = x < min + r ? min + r : (x > max - r ? max - r : x);
  const cy = y < min + r ? min + r : (y > max - r ? max - r : y);
  if (cx === x && cy === y) return true;
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

// 播放三角：顶点
const A = [26, 18], B = [26, 46], C = [47, 32];
function inTri(x, y) {
  const sign = (p1, p2, p3) => (p1[0] - p3[0]) * (p2[1] - p3[1]) - (p2[0] - p3[0]) * (p1[1] - p3[1]);
  const d1 = sign([x, y], A, B), d2 = sign([x, y], B, C), d3 = sign([x, y], C, A);
  const neg = d1 < 0 || d2 < 0 || d3 < 0, pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    const i = (y * S + x) * 4;
    if (!inRoundRect(x, y, 13)) { px[i] = px[i + 1] = px[i + 2] = px[i + 3] = 0; continue; }
    const t = (x / S) * 0.55 + (y / S) * 0.45;
    let [r, g, b] = mix(c1, c2, t);
    if (inTri(x, y)) { r = 255; g = 255; b = 255; }
    // BGRA，行序自下而上（写入时统一翻转）
    px[i] = b; px[i + 1] = g; px[i + 2] = r; px[i + 3] = 255;
  }
}

// 翻转行（BMP 自下而上）
const flipped = Buffer.alloc(S * S * 4);
for (let y = 0; y < S; y++) {
  px.copy(flipped, (S - 1 - y) * S * 4, y * S * 4, (y + 1) * S * 4);
}

const andMask = Buffer.alloc((S / 8) * S, 0);

const header = Buffer.alloc(40);
header.writeUInt32LE(40, 0);
header.writeInt32LE(S, 4);
header.writeInt32LE(S * 2, 8);
header.writeUInt16LE(1, 12);
header.writeUInt16LE(32, 14);
header.writeUInt32LE(0, 16);
header.writeUInt32LE(flipped.length + andMask.length, 20);

const image = Buffer.concat([header, flipped, andMask]);

const dir = Buffer.alloc(6);
dir.writeUInt16LE(0, 0);
dir.writeUInt16LE(1, 2);
dir.writeUInt16LE(1, 4);

const entry = Buffer.alloc(16);
entry[0] = S; entry[1] = S; entry[2] = 0; entry[3] = 0;
entry.writeUInt16LE(1, 4);
entry.writeUInt16LE(32, 6);
entry.writeUInt32LE(image.length, 8);
entry.writeUInt32LE(22, 12);

const out = Buffer.concat([dir, entry, image]);
fs.writeFileSync(path.join(__dirname, 'icon.ico'), out);
console.log('icon.ico', out.length, 'bytes');
