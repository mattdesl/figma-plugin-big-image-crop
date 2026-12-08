// decode.js — image decoding, built so the whole image never has to be in memory at once.
//
//   • decodePreview — a downscaled bitmap (capped to PREVIEW_MAX) kept while you set up the crop.
//   • forEachRow    — the full-resolution pixels, delivered one RGBA8 row at a time at crop time.
//
// PNGs (the usual big print/scan files) go through our own streaming decoder (png-rows.js): rows
// are inflated and unfiltered as they arrive and handed straight on, so there is no size limit
// beyond the file itself — no canvas caps, no gigabyte-sized ImageData. Other formats (and
// interlaced or EXIF-tagged PNGs) use the browser's decoder, read back through a canvas in strips so the canvas
// size limits don't apply either; only the browser's own decode limits do.
//
// Both paths leave pixels unaltered (`colorSpaceConversion: "none"` — the re-embedded ICC still
// describes them) and the bitmap path applies EXIF orientation up front.

import { isPNG, parsePNG, forEachPNGRow } from "./png-rows.js";

const PREVIEW_MAX = 2048; // longest preview edge — far more than the plugin window needs
const STRIP_PIXELS = 1 << 24; // canvas read-back tile area (bitmap path)
const TILE_W = 8192; // canvas read-back tile width (bitmap path)

/** Parsed PNG header + IDAT views when the blob is a streamable PNG, else null. */
async function openPNG(blob) {
  const head = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
  if (!isPNG(head)) return null;
  const png = parsePNG(new Uint8Array(await blob.arrayBuffer()));
  return png.interlace || png.exif ? null : png;
}

const decodeBitmap = (blob) =>
  createImageBitmap(blob, {
    imageOrientation: "from-image",
    colorSpaceConversion: "none",
  });

/** @returns {Promise<{bitmap:ImageBitmap, width:number, height:number}>} oriented full dimensions. */
export async function decodePreview(blob) {
  const png = await openPNG(blob);
  if (png) return previewPNG(png);

  const full = await decodeBitmap(blob);
  const width = full.width;
  const height = full.height;
  const longest = Math.max(width, height);
  if (longest <= PREVIEW_MAX) return { bitmap: full, width, height };
  const s = PREVIEW_MAX / longest;
  const bitmap = await createImageBitmap(full, {
    resizeWidth: Math.max(1, Math.round(width * s)),
    resizeHeight: Math.max(1, Math.round(height * s)),
    resizeQuality: "high",
  });
  full.close?.();
  return { bitmap, width, height };
}

// Box-filter the streamed rows straight down to preview size. Colour is alpha-weighted so fully
// transparent pixels don't bleed their (invisible) colour into the average.
async function previewPNG(png) {
  const { width: W, height: H } = png;
  const s = Math.min(1, PREVIEW_MAX / Math.max(W, H));
  const pw = Math.max(1, Math.round(W * s));
  const ph = Math.max(1, Math.round(H * s));
  const out = new Uint8ClampedArray(pw * ph * 4);
  const txOf = new Int32Array(W);
  for (let x = 0; x < W; x++) txOf[x] = Math.floor((x * pw) / W);
  const acc = new Float64Array(pw * 4); // Σr·a, Σg·a, Σb·a, Σa for the current preview row
  const cnt = new Float64Array(pw);
  let ty = 0;

  const flush = () => {
    const o = ty * pw * 4;
    for (let tx = 0; tx < pw; tx++) {
      const i = tx * 4;
      const a = acc[i + 3];
      if (a > 0) {
        out[o + i] = acc[i] / a;
        out[o + i + 1] = acc[i + 1] / a;
        out[o + i + 2] = acc[i + 2] / a;
      }
      out[o + i + 3] = cnt[tx] ? a / cnt[tx] : 0;
    }
    acc.fill(0);
    cnt.fill(0);
  };

  await forEachPNGRow(png, H - 1, (y, row) => {
    const t = Math.floor((y * ph) / H);
    if (t !== ty) {
      flush();
      ty = t;
    }
    for (let x = 0, i = 0; x < W; x++, i += 4) {
      const a = row[i + 3];
      const j = txOf[x] * 4;
      acc[j] += row[i] * a;
      acc[j + 1] += row[i + 1] * a;
      acc[j + 2] += row[i + 2] * a;
      acc[j + 3] += a;
      cnt[txOf[x]]++;
    }
  });
  flush();

  const bitmap = await createImageBitmap(new ImageData(out, pw, ph));
  return { bitmap, width: W, height: H };
}

/**
 * Stream full-resolution RGBA8 rows 0..lastRow, top to bottom, into `onRow(y, rgba)`. The row
 * buffer is reused: copy what you keep.
 *
 * @param {Blob} blob
 * @param {"srgb"|"display-p3"} colorSpace  canvas space for the bitmap path (pixels unaltered)
 * @param {number} lastRow
 * @param {(y:number, rgba:Uint8Array|Uint8ClampedArray) => void} onRow
 */
export async function forEachRow(blob, colorSpace, lastRow, onRow) {
  const png = await openPNG(blob);
  if (png) return forEachPNGRow(png, lastRow, onRow);

  const bitmap = await decodeBitmap(blob);
  try {
    const W = bitmap.width;
    lastRow = Math.min(lastRow, bitmap.height - 1);
    const tileW = Math.min(W, TILE_W);
    const stripH = Math.max(1, Math.floor(STRIP_PIXELS / tileW));
    const ctx = new OffscreenCanvas(tileW, stripH).getContext("2d", {
      colorSpace,
      willReadFrequently: true,
    });
    ctx.globalCompositeOperation = "copy"; // replace, don't blend over the previous tile
    const strip = new Uint8ClampedArray(W * stripH * 4);
    for (let y0 = 0; y0 <= lastRow; y0 += stripH) {
      const h = Math.min(stripH, lastRow + 1 - y0);
      for (let x0 = 0; x0 < W; x0 += tileW) {
        const w = Math.min(tileW, W - x0);
        ctx.clearRect(0, 0, tileW, stripH);
        ctx.drawImage(bitmap, x0, y0, w, h, 0, 0, w, h);
        const { data } = ctx.getImageData(0, 0, w, h, { colorSpace });
        for (let r = 0; r < h; r++)
          strip.set(
            data.subarray(r * w * 4, (r + 1) * w * 4),
            (r * W + x0) * 4,
          );
      }
      for (let r = 0; r < h; r++)
        onRow(y0 + r, strip.subarray(r * W * 4, (r + 1) * W * 4));
    }
  } finally {
    bitmap.close?.();
  }
}
