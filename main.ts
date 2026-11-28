// png-squeeze-01: a lossless PNG minimiser for 1280x720 RGBA screenshots.
//
// Strategy (measured on the practice set; see README for numbers):
//   1. Decode the stored input PNG to raw RGBA.
//   2. Analyse the image: opaque? grey? at most 256 distinct colours?
//      Pick the smallest colour type that holds it exactly: palette (type 3,
//      entries ordered by frequency or by luminance, transparent entries
//      first so tRNS stays short), grey (0), grey+alpha (4), RGB (2) with a
//      tRNS key when there is a single fully-transparent colour, else RGBA (6).
//   3. For each candidate form, try several per-row filter schemes -- fixed
//      filters, minimum-sum, fewest-distinct-pairs, and brute force (each
//      row's five filters weighed by a real level-4 deflate against the
//      preceding 32 KiB, smallest kept) -- screen them with zlib level 6,
//      then re-compress the best with zlib level 9 (memLevel 9, default and
//      filtered strategies) and keep the smallest file.
//   4. Emit only IHDR / PLTE / tRNS / IDAT / IEND, bit depth 8, no interlace.
// Deterministic: fixed iteration order, no clock, no randomness, no I/O
// outside /input, /output and /bot. Node 22 stdlib only (node:fs, node:path,
// node:zlib).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// ---- CRC-32 (PNG) -------------------------------------------------------
const CRC_TAB = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TAB[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function pngOf(chunks) {
  let size = SIG.length;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const v = new DataView(out.buffer);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const [type, d] of chunks) {
    v.setUint32(at, d.length);
    out[at + 4] = type.charCodeAt(0); out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2); out[at + 7] = type.charCodeAt(3);
    out.set(d, at + 8);
    v.setUint32(at + 8 + d.length, crc32(out, at + 4, at + 8 + d.length));
    at += 12 + d.length;
  }
  return out;
}
function ihdrOf(w, h, ct) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, w);
  new DataView(d.buffer).setUint32(4, h);
  d[8] = 8; d[9] = ct;
  return d;
}

// ---- PNG decode to RGBA -------------------------------------------------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIG.length;
  let hdr = null, pal = null, trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      hdr = { w: dv.getUint32(0), h: dv.getUint32(4), ct: data[9] };
    } else if (type === 'PLTE') pal = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  if (!hdr) throw new Error('no IHDR');
  const { w, h, ct } = hdr;
  const bpp = CHANS[ct];
  const stride = w * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(h * stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = w * h;
  const rgba = new Uint8Array(n * 4);
  if (ct === 6) rgba.set(samples);
  else if (ct === 2) {
    const key = trns ? (trns[1] << 16) | (trns[3] << 8) | trns[5] : -1;
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (ct === 0) {
    const key = trns ? trns[1] : -1;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = pal.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = pal[e * 3]; rgba[d + 1] = pal[e * 3 + 1]; rgba[d + 2] = pal[e * 3 + 2];
      rgba[d + 3] = trns && e < trns.length ? trns[e] : 255;
    }
  }
  return { w, h, rgba };
}

// ---- Filters ------------------------------------------------------------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
function pairsCost(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

const BRUTE_CTX = 32768;
// Filter `samples` (w*bpp per row) into raw filtered data. choice: a fixed
// filter 0..4, 'minsum', 'pairs', or 'brute' (per-row real deflate cost).
function filterImage(samples, w, h, bpp, choice) {
  const stride = w * bpp;
  const raw = new Uint8Array(h * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) { const r = new Uint8Array(stride + 1); r[0] = t; trial.push(r); }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < h; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CTX), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsCost(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = before.length === 0
          ? deflateSync(trial[t], { level: 4, memLevel: 9 }).length
          : deflateSync(trial[t], { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---- Image analysis -----------------------------------------------------
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// The single fully-transparent value the image may key by tRNS, or null.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0, tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// Candidate forms for an image, each with the filter schemes to try.
// Small raw data gets the full fixed-filter sweep; large data gets the
// four schemes that ever win on photographic rows.
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        ct: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns,
        filters: order === 'count' ? [0, 'minsum', 'brute'] : [0, 'minsum', 'pairs', 'brute'],
      });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  const rawSize = 720 * (1280 * bpp + 1);
  // Fixed filter 0 can win outright on transparent captures (i007) and on
  // rich captures (i002), so it is always screened. Brute force costs a
  // deflate per row per filter and gains ~0.2% on large rows, so it runs
  // only on small raw data.
  forms.push({
    ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns,
    filters: rawSize > 1500000 ? [0, 1, 2, 3, 4, 'minsum', 'pairs'] : [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

const chunkBytes = (f) => (f.plte ? 12 + f.plte.length : 0) + (f.trns ? 12 + f.trns.length : 0);
const SCREEN = { level: 6, memLevel: 8 };

function pngOfForm(w, h, form, idat) {
  const chunks = [['IHDR', ihdrOf(w, h, form.ct)]];
  if (form.plte) chunks.push(['PLTE', form.plte]);
  if (form.trns) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// Encode one image: screen every form/filter at level 6, re-compress the
// best two candidates at level 9 (default + filtered strategy), keep the
// smallest PNG.
function encodeImage(rgba, w, h) {
  const forms = formsOf(rgba);
  const cands = [];
  for (const form of forms) {
    const extra = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filterImage(form.samples, w, h, form.bpp, choice);
      const z = deflateSync(data, SCREEN);
      cands.push({ form, data, bytes: z.length + extra });
    }
  }
  cands.sort((a, b) => a.bytes - b.bytes);
  const top = cands.slice(0, 2);
  let best = null;
  for (const c of top) {
    const z = deflateSync(c.data, { level: 9, memLevel: 9, strategy: 0 });
    const total = z.length + chunkBytes(c.form);
    if (best === null || total < best.total) best = { total, form: c.form, data: c.data, idat: new Uint8Array(z) };
  }
  // The filtered strategy sometimes wins big (photographic rows); try it
  // only on the winner.
  {
    const z = deflateSync(best.data, { level: 9, memLevel: 9, strategy: 1 });
    const total = z.length + chunkBytes(best.form);
    if (total < best.total) best = { total, form: best.form, data: best.data, idat: new Uint8Array(z) };
  }
  // The custom DEFLATE usually beats zlib level 9 on the winner's filtered
  // data; take it only when it is smaller AND inflates back exactly.
  try {
    const cz = customDeflate(best.data);
    if (cz !== null && cz.length < best.idat.length) {
      const back = inflateSync(cz);
      if (back.length === best.data.length && Buffer.from(back).equals(Buffer.from(best.data))) {
        best = { total: cz.length + chunkBytes(best.form), form: best.form, data: best.data, idat: cz };
      }
    }
  } catch { /* keep zlib's stream */ }
  return pngOfForm(w, h, best.form, best.idat);
}

// ---- Custom DEFLATE (optimal-parse-lite): lazy-match LZ77 with long
// hash chains (4096) + dynamic/fixed Huffman, block-split. Written here
// because Node's zlib level 9 leaves 1-4% on filtered screenshot data:
// its match search stops early on long matches, while this one does not.
// Used only when its stream is smaller than zlib's AND inflates back to
// exactly the filtered data; otherwise zlib's stream is kept.
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_CODE = new Int16Array(259);
for (let c = 0; c < 29; c++) for (let l = LEN_BASE[c]; l < (c === 28 ? 259 : LEN_BASE[c + 1]); l++) LEN_CODE[l] = c;
const DIST_CODE = new Int16Array(32769);
for (let c = 0; c < 30; c++) for (let d = DIST_BASE[c]; d < (c === 29 ? 32769 : DIST_BASE[c + 1]); d++) DIST_CODE[d] = c;

function adler32b(b) {
  let a = 1, c = 0;
  for (let i = 0; i < b.length;) {
    const end = Math.min(b.length, i + 5552);
    for (; i < end; i++) { a += b[i]; c += a; }
    a %= 65521; c %= 65521;
  }
  return ((c << 16) | a) >>> 0;
}

// Huffman code lengths from frequencies, capped at maxLen, with the
// Kraft sum fixed to exactly 1 (complete prefix code).
function buildLengths(freq, maxLen) {
  const n = freq.length;
  const f = [], sym = [], left = [], right = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) { f.push(freq[s]); sym.push(s); left.push(-1); right.push(-1); }
  if (f.length === 0) return new Uint8Array(n);
  if (f.length === 1) { const l = new Uint8Array(n); l[sym[0]] = 1; return l; }
  const heap = f.map((_, i) => i);
  const less = (a, b) => f[a] < f[b] || (f[a] === f[b] && a < b);
  const up = (i) => { while (i > 0) { const p = (i - 1) >> 1; if (!less(heap[i], heap[p])) break; const t = heap[i]; heap[i] = heap[p]; heap[p] = t; i = p; } };
  const down = (i) => { for (;;) { let m = i; const l = 2 * i + 1, r = l + 1; if (l < heap.length && less(heap[l], heap[m])) m = l; if (r < heap.length && less(heap[r], heap[m])) m = r; if (m === i) break; const t = heap[i]; heap[i] = heap[m]; heap[m] = t; i = m; } };
  for (let i = (heap.length >> 1) - 1; i >= 0; i--) down(i);
  const pop = () => { const t = heap[0]; const last = heap.pop(); if (heap.length) { heap[0] = last; down(0); } return t; };
  const push = (v) => { heap.push(v); up(heap.length - 1); };
  let next = f.length;
  while (heap.length > 1) {
    const a = pop(), b = pop();
    f.push(f[a] + f[b]); sym.push(-1); left.push(a); right.push(b);
    push(next++);
  }
  const root = heap[0];
  const depth = new Int16Array(f.length);
  const stack = [root];
  let maxDepth = 0;
  while (stack.length) {
    const v = stack.pop();
    if (sym[v] >= 0) { if (depth[v] > maxDepth) maxDepth = depth[v]; continue; }
    depth[left[v]] = depth[v] + 1; depth[right[v]] = depth[v] + 1;
    stack.push(left[v]); stack.push(right[v]);
  }
  const symNode = new Int32Array(n).fill(-1);
  for (let i = 0; i < sym.length && sym[i] >= 0; i++) symNode[sym[i]] = i;
  const counts = new Int32Array(maxDepth + 2);
  let overflow = 0;
  for (let s = 0; s < n; s++) if (freq[s] > 0) {
    const d = depth[symNode[s]];
    if (d > maxLen) { counts[maxLen]++; overflow++; }
    else counts[d]++;
  }
  while (overflow > 0) {
    let bits = maxLen - 1;
    while (counts[bits] === 0) bits--;
    counts[bits]--; counts[bits + 1] += 2; counts[maxLen]--; overflow -= 2;
  }
  let S = 0;
  for (let l = 1; l <= maxLen; l++) S += counts[l] * (1 << (maxLen - l));
  const target = 1 << maxLen;
  while (S > target) {
    let b = maxLen - 1;
    while (b >= 1 && counts[b] === 0) b--;
    if (b < 1) break;
    counts[b]--; counts[b + 1]++; S -= 1 << (maxLen - b - 1);
  }
  const order = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) order.push(s);
  order.sort((a, b) => freq[b] - freq[a] || a - b);
  const lens = new Uint8Array(n);
  let k = 0;
  for (let len = 1; len <= maxLen; len++) {
    for (let j = 0; j < counts[len]; j++) lens[order[k++]] = len;
  }
  return lens;
}

function canonicalCodes(lens) {
  const max = Math.max(0, ...lens);
  const blCount = new Int32Array(max + 1);
  for (const l of lens) if (l) blCount[l]++;
  const codes = new Int32Array(lens.length);
  let code = 0;
  const next = new Int32Array(max + 1);
  for (let b = 1; b <= max; b++) { code = (code + blCount[b - 1]) << 1; next[b] = code; }
  for (let s = 0; s < lens.length; s++) if (lens[s]) codes[s] = next[lens[s]]++;
  for (let s = 0; s < lens.length; s++) {
    const len = lens[s];
    if (!len) continue;
    let c = codes[s], r = 0;
    for (let k = 0; k < len; k++) { r = (r << 1) | ((c >> k) & 1); }
    codes[s] = r;
  }
  return codes;
}

class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.n = 0; }
  write(val, nbits) {
    this.acc |= (val & ((1 << nbits) - 1)) << this.n;
    this.n += nbits;
    while (this.n >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.n -= 8; }
  }
  align() { if (this.n > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.n = 0; } }
  toBytes() { return Uint8Array.from(this.bytes); }
}

function parseLZ(d) {
  const n = d.length;
  const HSIZE = 1 << 16;
  const head = new Int32Array(HSIZE).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const hashAt = (i) => (Math.imul(((d[i] << 16) ^ (d[i + 1] << 8) ^ d[i + 2]), 2654435761) >>> 16) & (HSIZE - 1);
  let nextInsert = 0;
  const insertUpTo = (upto) => {
    while (nextInsert <= upto && nextInsert + 2 < n) {
      const h = hashAt(nextInsert);
      prev[nextInsert] = head[h]; head[h] = nextInsert; nextInsert++;
    }
  };
  const matchLen = (cur, i, maxLen, best) => {
    let len = 0;
    if (best > 0 && (cur + best >= n || d[cur + best] !== d[i + best])) return 0;
    while (len + 4 <= maxLen && dv.getUint32(cur + len, true) === dv.getUint32(i + len, true)) len += 4;
    while (len < maxLen && d[cur + len] === d[i + len]) len++;
    return len;
  };
  const longest = (i, maxLen) => {
    let best = 0, bestDist = 0;
    if (i + 2 >= n) return [0, 0];
    let cur = prev[i];
    let chain = 0;
    while (cur >= 0 && chain < 4096) {
      const dist = i - cur;
      if (dist > 32768) break;
      const len = matchLen(cur, i, maxLen, best);
      if (len > best) {
        best = len; bestDist = dist;
        if (len >= maxLen) break;
      }
      cur = prev[cur]; chain++;
    }
    return [best, bestDist];
  };
  const opLit = [], opLen = [], opDist = [], opPos = [];
  let i = 0;
  while (i < n) {
    const maxLen = Math.min(258, n - i);
    let len = 0, dist = 0;
    if (maxLen >= 3) { insertUpTo(i); const m = longest(i, maxLen); len = m[0]; dist = m[1]; }
    if (len >= 3) {
      let len2 = 0;
      if (i + 1 < n && Math.min(258, n - i - 1) >= 3) {
        insertUpTo(i + 1);
        len2 = longest(i + 1, Math.min(258, n - i - 1))[0];
      }
      if (len2 > len) { opLit.push(d[i]); opLen.push(0); opDist.push(0); opPos.push(i); i++; continue; }
      opLit.push(-1); opLen.push(len); opDist.push(dist); opPos.push(i);
      insertUpTo(i + len - 1);
      i += len;
    } else {
      opLit.push(d[i]); opLen.push(0); opDist.push(0); opPos.push(i);
      i++;
    }
  }
  return { opLit, opLen, opDist, opPos };
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function rleLengths(lens) {
  const toks = [];
  let i = 0;
  while (i < lens.length) {
    const v = lens[i];
    if (v === 0) {
      let run = 0;
      while (i + run < lens.length && lens[i + run] === 0 && run < 138) run++;
      if (run < 3) { for (let k = 0; k < run; k++) toks.push([0, 0, 0]); }
      else if (run <= 10) toks.push([17, run - 3, 3]);
      else toks.push([18, run - 11, 7]);
      i += run;
    } else {
      toks.push([v, 0, 0]);
      let run = 0;
      while (i + 1 + run < lens.length && lens[i + 1 + run] === v && run < 6) run++;
      if (run >= 3) toks.push([16, run - 3, 2]);
      else for (let k = 0; k < run; k++) toks.push([v, 0, 0]);
      i += 1 + run;
    }
  }
  return toks;
}

const FIXED_LIT_LEN = new Uint8Array(288);
for (let s = 0; s < 288; s++) FIXED_LIT_LEN[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
const FIXED_LIT_CODE = canonicalCodes(FIXED_LIT_LEN);
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);
const FIXED_DIST_CODE = canonicalCodes(FIXED_DIST_LEN);

function emitSymbols(bw, ops, s0, s1, litLen, litCode, distLen, distCode) {
  for (let k = s0; k < s1; k++) {
    if (ops.opLit[k] >= 0) {
      const v = ops.opLit[k];
      bw.write(litCode[v], litLen[v]);
    } else {
      const len = ops.opLen[k], dist = ops.opDist[k];
      const lc = LEN_CODE[len];
      bw.write(litCode[257 + lc], litLen[257 + lc]);
      if (LEN_EXT[lc]) bw.write(len - LEN_BASE[lc], LEN_EXT[lc]);
      const dc = DIST_CODE[dist];
      bw.write(distCode[dc], distLen[dc]);
      if (DIST_EXT[dc]) bw.write(dist - DIST_BASE[dc], DIST_EXT[dc]);
    }
  }
  bw.write(litCode[256], litLen[256]);
}

function blockCost(ops, s0, s1, litLen, distLen) {
  let bits = 0;
  for (let k = s0; k < s1; k++) {
    if (ops.opLit[k] >= 0) bits += litLen[ops.opLit[k]];
    else {
      const lc = LEN_CODE[ops.opLen[k]], dc = DIST_CODE[ops.opDist[k]];
      bits += litLen[257 + lc] + LEN_EXT[lc] + distLen[dc] + DIST_EXT[dc];
    }
  }
  bits += litLen[256];
  return bits;
}

// A zlib stream of filtered data d, or null when it cannot be built.
function customDeflate(d) {
  const ops = parseLZ(d);
  const nOps = ops.opLit.length;
  const bw = new BitWriter();
  const bounds = [0];
  let nextBound = 131072;
  for (let k = 0; k < nOps; k++) {
    if (ops.opPos[k] >= nextBound) { bounds.push(k); nextBound += 131072; }
  }
  bounds.push(nOps);
  for (let b = 0; b < bounds.length - 1; b++) {
    const s0 = bounds[b], s1 = bounds[b + 1];
    const last = b === bounds.length - 2;
    const lf = new Int32Array(288), df = new Int32Array(30);
    for (let k = s0; k < s1; k++) {
      if (ops.opLit[k] >= 0) lf[ops.opLit[k]]++;
      else { lf[257 + LEN_CODE[ops.opLen[k]]]++; df[DIST_CODE[ops.opDist[k]]]++; }
    }
    lf[256] = 1;
    if (!df.some((x) => x > 0)) df[0] = 1;
    const dynLitLen = buildLengths(lf, 15);
    const dynDistLen = buildLengths(df, 15);
    const dynDataBits = blockCost(ops, s0, s1, dynLitLen, dynDistLen);
    const fixDataBits = blockCost(ops, s0, s1, FIXED_LIT_LEN, FIXED_DIST_LEN);
    let hlit = 29;
    while (hlit > 0 && dynLitLen[257 + hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && dynDistLen[hdist - 1] === 0) hdist--;
    const seqLen = 257 + hlit + hdist;
    const seq = new Uint8Array(seqLen);
    seq.set(dynLitLen.subarray(0, 257 + hlit));
    seq.set(dynDistLen.subarray(0, hdist), 257 + hlit);
    const toks = rleLengths(seq);
    const clf = new Int32Array(19);
    for (const t of toks) clf[t[0]]++;
    let nz = 0, only = -1;
    for (let s = 0; s < 19; s++) if (clf[s] > 0) { nz++; only = s; }
    if (nz < 2) clf[(only + 1) % 19] = 1;
    const clLen = buildLengths(clf, 7);
    let hclen = 19;
    while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
    const clCode = canonicalCodes(clLen);
    let headerBits = 3 + 5 + 5 + 4 + 3 * hclen;
    for (const t of toks) headerBits += clLen[t[0]] + t[2];
    const dynTotal = headerBits + dynDataBits;
    const fixTotal = 3 + fixDataBits;
    if (dynTotal < fixTotal) {
      bw.write(last ? 1 : 0, 1); bw.write(2, 2);
      bw.write(hlit, 5); bw.write(hdist - 1, 5); bw.write(hclen - 4, 4);
      for (let j = 0; j < hclen; j++) bw.write(clLen[CL_ORDER[j]], 3);
      for (const t of toks) { bw.write(clCode[t[0]], clLen[t[0]]); if (t[2]) bw.write(t[1], t[2]); }
      emitSymbols(bw, ops, s0, s1, dynLitLen, canonicalCodes(dynLitLen), dynDistLen, canonicalCodes(dynDistLen));
    } else {
      bw.write(last ? 1 : 0, 1); bw.write(1, 2);
      emitSymbols(bw, ops, s0, s1, FIXED_LIT_LEN, FIXED_LIT_CODE, FIXED_DIST_LEN, FIXED_DIST_CODE);
    }
  }
  bw.align();
  const body = bw.toBytes();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32b(d));
  return out;
}

// ---- Main ---------------------------------------------------------------
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { w, h, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(rgba, w, h));
}

