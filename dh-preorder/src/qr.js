'use strict';
/**
 * qr.js — minimal, dependency-free QR Code encoder (byte mode, ECC level M,
 * versions 1–6).  Used to put a scannable collection token on the student's
 * phone so the DH counter can scan instead of typing.
 *
 * Implements: bit stream + mode/length header, Reed–Solomon ECC over GF(256),
 * block interleaving, function-pattern layout, zig-zag data placement,
 * all 8 masks with the standard penalty scoring, BCH format information.
 */

// version -> { total codewords, ec codewords per block, number of blocks (all equal for M, v1..6) }
const VERSIONS = {
  1: { total: 26, ecPerBlock: 10, blocks: 1 },
  2: { total: 44, ecPerBlock: 16, blocks: 1 },
  3: { total: 70, ecPerBlock: 26, blocks: 1 },
  4: { total: 100, ecPerBlock: 18, blocks: 2 },
  5: { total: 134, ecPerBlock: 24, blocks: 2 },
  6: { total: 172, ecPerBlock: 16, blocks: 4 }
};
const ALIGN = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34] };

/* ------------------------------------------------------------- GF(256) math */
const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x; LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();
const gmul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];                    // multiply by x  (shift up one degree)
      next[j + 1] ^= gmul(poly[j], EXP[i]);   // multiply by alpha^i
    }
    poly = next;
  }
  return poly; // highest degree first ... constant last
}

function rsEncode(data, ecLen) {
  const gen = rsGenerator(ecLen);
  const res = new Array(data.length + ecLen).fill(0);
  data.forEach((b, i) => (res[i] = b));
  for (let i = 0; i < data.length; i++) {
    const factor = res[i];
    if (factor === 0) continue;
    for (let j = 0; j < gen.length; j++) res[i + j] ^= gmul(gen[j], factor);
  }
  return res.slice(data.length);
}

/* --------------------------------------------------------------- bit buffer */
class Bits {
  constructor() { this.arr = []; }
  put(val, len) { for (let i = len - 1; i >= 0; i--) this.arr.push((val >>> i) & 1); }
  get length() { return this.arr.length; }
  toBytes() {
    const out = [];
    for (let i = 0; i < this.arr.length; i += 8) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | (this.arr[i + j] || 0);
      out.push(b);
    }
    return out;
  }
}

function utf8(str) {
  const out = [];
  for (const ch of Buffer.from(str, 'utf8')) out.push(ch);
  return out;
}

/* ------------------------------------------------------- format information */
function formatBits(mask) {
  const data = (0b00 << 3) | mask; // ECC level M = 00
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

const MASKS = [
  (i, j) => (i + j) % 2 === 0,
  (i) => i % 2 === 0,
  (i, j) => j % 3 === 0,
  (i, j) => (i + j) % 3 === 0,
  (i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0,
  (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
  (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0,
  (i, j) => (((i + j) % 2) + ((i * j) % 3)) % 2 === 0
];

/* --------------------------------------------------------------- main encode */
function encode(text) {
  const bytes = utf8(text);
  let version = 0;
  for (let v = 1; v <= 6; v++) {
    const cap = VERSIONS[v].total - VERSIONS[v].ecPerBlock * VERSIONS[v].blocks;
    if (bytes.length + 2 <= cap) { version = v; break; } // mode(4b) + count(8b) = 12b ~ 2 bytes
  }
  if (!version) throw new Error('QR payload too long for versions 1-6');

  const spec = VERSIONS[version];
  const dataCap = spec.total - spec.ecPerBlock * spec.blocks;

  const bits = new Bits();
  bits.put(0b0100, 4);            // byte mode
  bits.put(bytes.length, 8);      // char count (8 bits for v1..9)
  bytes.forEach((b) => bits.put(b, 8));
  const capBits = dataCap * 8;
  bits.put(0, Math.min(4, capBits - bits.length));      // terminator
  while (bits.length % 8 !== 0) bits.put(0, 1);          // byte align
  const dataBytes = bits.toBytes();
  const pads = [0xec, 0x11];
  for (let i = 0; dataBytes.length < dataCap; i++) dataBytes.push(pads[i % 2]);

  // split into equal blocks, compute ECC, interleave
  const perBlock = dataCap / spec.blocks;
  const dBlocks = [], eBlocks = [];
  for (let b = 0; b < spec.blocks; b++) {
    const d = dataBytes.slice(b * perBlock, (b + 1) * perBlock);
    dBlocks.push(d);
    eBlocks.push(rsEncode(d, spec.ecPerBlock));
  }
  const final = [];
  for (let i = 0; i < perBlock; i++) for (const d of dBlocks) final.push(d[i]);
  for (let i = 0; i < spec.ecPerBlock; i++) for (const e of eBlocks) final.push(e[i]);

  /* ---- matrix + function patterns ---- */
  const size = version * 4 + 17;
  const m = Array.from({ length: size }, () => new Array(size).fill(0));
  const fn = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (r, c, v) => { m[r][c] = v ? 1 : 0; fn[r][c] = true; };

  const finder = (r0, c0) => {
    for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
      const rr = r0 + r, cc = c0 + c;
      if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
      const inRing = (r >= 0 && r <= 6 && (c === 0 || c === 6)) || (c >= 0 && c <= 6 && (r === 0 || r === 6));
      const inCore = r >= 2 && r <= 4 && c >= 2 && c <= 4;
      set(rr, cc, inRing || inCore);
    }
  };
  finder(0, 0); finder(0, size - 7); finder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }

  const ap = ALIGN[version];
  for (const r of ap) for (const c of ap) {
    if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++)
      set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
  }

  // reserve format areas (values written after masking)
  for (let i = 0; i <= 8; i++) { if (i !== 6) { fn[8][i] = true; fn[i][8] = true; } }
  for (let i = 0; i < 8; i++) { fn[8][size - 1 - i] = true; fn[size - 1 - i][8] = true; }
  set(size - 8, 8, 1); // dark module

  /* ---- zig-zag data placement ---- */
  let bitIdx = 0;
  const totalBits = final.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        const upward = ((right + 1) & 2) === 0;
        const r = upward ? size - 1 - vert : vert;
        if (fn[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (final[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        m[r][c] = bit;
      }
    }
  }

  /* ---- choose best mask ---- */
  const applyMask = (mat, mask) => {
    const out = mat.map((row) => row.slice());
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++)
      if (!fn[r][c] && MASKS[mask](r, c)) out[r][c] ^= 1;
    return out;
  };
  const drawFormat = (mat, mask) => {
    const f = formatBits(mask);
    const bit = (i) => (f >>> i) & 1;
    // first copy: around the top-left finder
    for (let i = 0; i <= 5; i++) mat[i][8] = bit(i);
    mat[7][8] = bit(6); mat[8][8] = bit(7); mat[8][7] = bit(8);
    for (let i = 9; i < 15; i++) mat[8][14 - i] = bit(i);
    // second copy: split between the other two finders
    for (let i = 0; i < 8; i++) mat[8][size - 1 - i] = bit(i);
    for (let i = 8; i < 15; i++) mat[size - 15 + i][8] = bit(i);
    mat[size - 8][8] = 1; // always-dark module
    return mat;
  };

  let bestMat = null, bestScore = Infinity, bestMask = 0;
  for (let mask = 0; mask < 8; mask++) {
    const cand = drawFormat(applyMask(m, mask), mask);
    const score = penalty(cand, size);
    if (score < bestScore) { bestScore = score; bestMat = cand; bestMask = mask; }
  }
  return { size, modules: bestMat, version, mask: bestMask };
}

/* -------------------------------------------------------- mask penalty rules */
function penalty(m, size) {
  let score = 0;
  // rule 1: runs of 5+ same colour
  for (let k = 0; k < 2; k++) {
    for (let a = 0; a < size; a++) {
      let run = 1;
      for (let b = 1; b < size; b++) {
        const cur = k ? m[b][a] : m[a][b];
        const prev = k ? m[b - 1][a] : m[a][b - 1];
        if (cur === prev) { run++; if (run === 5) score += 3; else if (run > 5) score++; }
        else run = 1;
      }
    }
  }
  // rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r++) for (let c = 0; c < size - 1; c++) {
    const v = m[r][c];
    if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) score += 3;
  }
  // rule 3: finder-like patterns
  const pat1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const pat2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  const match = (get, start, pat) => pat.every((v, i) => get(start + i) === v);
  for (let k = 0; k < 2; k++) {
    for (let a = 0; a < size; a++) {
      const get = (i) => (i < 0 || i >= size ? -1 : k ? m[i][a] : m[a][i]);
      for (let b = 0; b <= size - 11; b++) {
        if (match(get, b, pat1)) score += 40;
        if (match(get, b, pat2)) score += 40;
      }
    }
  }
  // rule 4: dark module balance
  let dark = 0;
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) dark += m[r][c];
  const ratio = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(ratio - 50) / 5) * 10;
  return score;
}

/* ------------------------------------------------------------------ SVG out */
function toSVG(text, opts = {}) {
  const { scale = 6, quiet = 4, dark = '#0f172a', light = '#ffffff' } = opts;
  const { size, modules } = encode(text);
  const dim = (size + quiet * 2) * scale;
  let path = '';
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++)
    if (modules[r][c]) path += `M${(c + quiet) * scale} ${(r + quiet) * scale}h${scale}v${scale}h-${scale}z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${dim}" height="${dim}" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges" role="img" aria-label="Collection token QR code"><rect width="${dim}" height="${dim}" fill="${light}"/><path d="${path}" fill="${dark}"/></svg>`;
}

module.exports = { encode, toSVG, rsEncode, formatBits };
