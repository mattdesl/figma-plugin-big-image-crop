// png-rows.js — a streaming PNG decoder that hands out one RGBA8 scanline at a time.
//
// Why not just createImageBitmap + canvas? Browsers cap a canvas (Chromium: 32767px a side and
// 2^28 pixels in total) and a full decode of a 20k-pixel print scan is close to a gigabyte —
// held two or three times over between the bitmap, the canvas and the ImageData copy. Here the
// IDAT stream goes through the platform's DecompressionStream, rows are unfiltered as they
// arrive, and only two scanlines (current + previous) are ever held, so the image size is
// bounded only by the file itself.
//
// Pixels come out exactly as stored (no gamma or colour conversion), matching the
// `colorSpaceConversion: "none"` canvas path. 16-bit samples are rounded to 8 bits.
// Adam7-interlaced files can't be read top-to-bottom in one pass, and EXIF orientation isn't
// applied here; `parsePNG` flags both so the caller can fall back to the browser's decoder.

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// PNG spec colour types (note: png-tools' ColorType.GRAYSCALE is 1, not the spec's 0).
const GRAY = 0;
const RGB = 2;
const INDEXED = 3;
const GRAY_ALPHA = 4;
const RGBA = 6;
const CHANNELS = {
  [GRAY]: 1,
  [RGB]: 3,
  [INDEXED]: 1,
  [GRAY_ALPHA]: 2,
  [RGBA]: 4,
};

const fourcc = (b, i) =>
  String.fromCharCode(b[i], b[i + 1], b[i + 2], b[i + 3]);

export function isPNG(bytes) {
  return PNG_SIG.every((b, i) => bytes[i] === b);
}

/**
 * Read the header and collect the IDAT payloads (as views into `bytes`, not copies).
 * @param {Uint8Array} bytes  the whole file
 */
export function parsePNG(bytes) {
  if (!isPNG(bytes)) throw new Error("Not a PNG file");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const png = {
    width: 0,
    height: 0,
    depth: 8,
    colorType: RGBA,
    interlace: 0,
    palette: null,
    trns: null,
    exif: false,
    idat: [],
  };
  let i = 8;
  while (i + 8 <= bytes.length) {
    const len = dv.getUint32(i);
    const type = fourcc(bytes, i + 4);
    const data = bytes.subarray(i + 8, Math.min(bytes.length, i + 8 + len));
    if (type === "IHDR") {
      png.width = dv.getUint32(i + 8);
      png.height = dv.getUint32(i + 12);
      png.depth = bytes[i + 16];
      png.colorType = bytes[i + 17];
      png.interlace = bytes[i + 20];
    } else if (type === "PLTE") png.palette = data;
    else if (type === "tRNS") png.trns = data;
    else if (type === "IDAT") png.idat.push(data);
    else if (type === "eXIf") png.exif = true;
    else if (type === "IEND") break;
    i += 12 + len;
  }
  if (!png.width || !png.height) throw new Error("PNG has no IHDR");
  if (!(png.colorType in CHANNELS))
    throw new Error(`Unsupported PNG colour type ${png.colorType}`);
  if (png.colorType === INDEXED && !png.palette)
    throw new Error("Indexed PNG has no palette");
  return png;
}

function unfilter(type, cur, prev, bpp, n) {
  switch (type) {
    case 0:
      return;
    case 1:
      for (let i = bpp; i < n; i++) cur[i] = (cur[i] + cur[i - bpp]) & 255;
      return;
    case 2:
      for (let i = 0; i < n; i++) cur[i] = (cur[i] + prev[i]) & 255;
      return;
    case 3:
      for (let i = 0; i < bpp; i++) cur[i] = (cur[i] + (prev[i] >> 1)) & 255;
      for (let i = bpp; i < n; i++)
        cur[i] = (cur[i] + ((cur[i - bpp] + prev[i]) >> 1)) & 255;
      return;
    case 4:
      for (let i = 0; i < bpp; i++) cur[i] = (cur[i] + prev[i]) & 255;
      for (let i = bpp; i < n; i++) {
        const a = cur[i - bpp];
        const b = prev[i];
        const c = prev[i - bpp];
        const p = a + b - c;
        const pa = p > a ? p - a : a - p;
        const pb = p > b ? p - b : b - p;
        const pc = p > c ? p - c : c - p;
        cur[i] = (cur[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
      }
      return;
    default:
      throw new Error(`Bad PNG filter type ${type}`);
  }
}

// Builds the scanline → RGBA8 converter for this header. RGBA8 needs none: the unfiltered
// scanline already *is* the output row.
function makeConverter(png) {
  const { width: W, depth, colorType: ct, palette, trns } = png;
  const out = new Uint8Array(W * 4);
  const to8 = (v) => (v * 255 + 32895) >>> 16; // round 16-bit → 8-bit
  const u16 = (b, i) => (b[i] << 8) | b[i + 1];

  if (ct === RGBA && depth === 8) return null;
  if (ct === RGBA)
    return (s) => {
      for (let x = 0, i = 0; x < W * 4; x++, i += 2) out[x] = to8(u16(s, i));
      return out;
    };
  if (ct === GRAY_ALPHA)
    return (s) => {
      const st = depth === 16 ? 2 : 1;
      for (let x = 0, i = 0, o = 0; x < W; x++, i += 2 * st, o += 4) {
        const g = st === 2 ? to8(u16(s, i)) : s[i];
        out[o] = out[o + 1] = out[o + 2] = g;
        out[o + 3] = st === 2 ? to8(u16(s, i + 2)) : s[i + 1];
      }
      return out;
    };
  if (ct === RGB) {
    const key =
      trns && trns.length >= 6
        ? [u16(trns, 0), u16(trns, 2), u16(trns, 4)]
        : null;
    return (s) => {
      for (let x = 0, o = 0; x < W; x++, o += 4) {
        let r, g, b;
        if (depth === 16) {
          const i = x * 6;
          r = u16(s, i);
          g = u16(s, i + 2);
          b = u16(s, i + 4);
          out[o] = to8(r);
          out[o + 1] = to8(g);
          out[o + 2] = to8(b);
        } else {
          const i = x * 3;
          out[o] = r = s[i];
          out[o + 1] = g = s[i + 1];
          out[o + 2] = b = s[i + 2];
        }
        out[o + 3] =
          key && r === key[0] && g === key[1] && b === key[2] ? 0 : 255;
      }
      return out;
    };
  }
  // GRAY / INDEXED at 1, 2, 4, 8 (and GRAY at 16) bits.
  const mask = (1 << Math.min(depth, 8)) - 1;
  const perByte = 8 / Math.min(depth, 8);
  const sample = (s, x) => {
    if (depth === 16) return u16(s, x * 2);
    if (depth === 8) return s[x];
    const shift = 8 - depth * ((x % perByte) + 1);
    return (s[(x / perByte) | 0] >> shift) & mask;
  };
  if (ct === GRAY) {
    const key = trns && trns.length >= 2 ? u16(trns, 0) : -1;
    const scale = depth === 16 ? 0 : 255 / mask;
    return (s) => {
      for (let x = 0, o = 0; x < W; x++, o += 4) {
        const v = sample(s, x);
        const g = depth === 16 ? to8(v) : Math.round(v * scale);
        out[o] = out[o + 1] = out[o + 2] = g;
        out[o + 3] = v === key ? 0 : 255;
      }
      return out;
    };
  }
  // INDEXED: a 32-bit lookup table, alpha from tRNS (opaque past its end).
  const lut = new Uint8Array(256 * 4);
  for (let p = 0; p < 256; p++) {
    lut[p * 4] = palette[p * 3] ?? 0;
    lut[p * 4 + 1] = palette[p * 3 + 1] ?? 0;
    lut[p * 4 + 2] = palette[p * 3 + 2] ?? 0;
    lut[p * 4 + 3] = trns && p < trns.length ? trns[p] : 255;
  }
  return (s) => {
    for (let x = 0, o = 0; x < W; x++, o += 4) {
      const p = sample(s, x) * 4;
      out[o] = lut[p];
      out[o + 1] = lut[p + 1];
      out[o + 2] = lut[p + 2];
      out[o + 3] = lut[p + 3];
    }
    return out;
  };
}

/**
 * Decode rows 0..lastRow in order, calling `onRow(y, rgba)` for each. `rgba` is a W*4 Uint8Array
 * that is reused for the next row: copy anything you need to keep. Stops reading (and inflating)
 * as soon as `lastRow` has been delivered.
 *
 * @param {ReturnType<typeof parsePNG>} png
 * @param {number} lastRow
 * @param {(y:number, rgba:Uint8Array) => void} onRow
 */
export async function forEachPNGRow(png, lastRow, onRow) {
  if (png.interlace) throw new Error("Interlaced PNGs can't be streamed");
  const channels = CHANNELS[png.colorType];
  const bitsPP = channels * png.depth;
  const bpp = Math.max(1, bitsPP >> 3);
  const stride = Math.ceil((png.width * bitsPP) / 8);
  const convert = makeConverter(png);
  lastRow = Math.min(lastRow, png.height - 1);
  if (lastRow < 0) return;

  let cur = new Uint8Array(stride);
  let prev = new Uint8Array(stride);
  let filterType = -1; // -1: next byte is the row's filter-type byte
  let fill = 0;
  let y = 0;

  const chunks = png.idat;
  let k = 0;
  const input = new ReadableStream({
    pull(ctrl) {
      if (k < chunks.length) ctrl.enqueue(chunks[k++]);
      else ctrl.close();
    },
  });
  const reader = input
    .pipeThrough(new DecompressionStream("deflate"))
    .getReader();

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      let i = 0;
      const n = value.length;
      while (i < n) {
        if (filterType < 0) {
          filterType = value[i++];
          continue;
        }
        const take = Math.min(stride - fill, n - i);
        cur.set(value.subarray(i, i + take), fill);
        fill += take;
        i += take;
        if (fill < stride) continue;

        unfilter(filterType, cur, prev, bpp, stride);
        onRow(y, convert ? convert(cur) : cur);
        if (y === lastRow) return;
        y++;
        const t = prev;
        prev = cur;
        cur = t;
        fill = 0;
        filterType = -1;
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  throw new Error(`PNG data ended at row ${y} of ${png.height}`);
}
