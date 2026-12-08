// resample.js — RGBA8 resampling. Three kernels (nearest, bilinear, bicubic) over a generic
// separable engine, plus a zero-cost pure-crop path for the 1:1 case.
//
// Why separable + streamed: a single-tap bilinear/bicubic read point-samples, which aliases badly
// when downscaling a 10k image into a 2k frame — the headline use case here. Instead we run a
// horizontal pass then a vertical pass, each with a kernel whose footprint *widens* with the
// downscale factor so it area-averages. Source rows are pushed in one at a time (see
// createResampler), so a huge source never needs to be held in memory.

export const KERNEL = {
  NEAREST: "nearest",
  BILINEAR: "bilinear",
  BICUBIC: "bicubic",
};

// Mitchell–Netravali (B=C=1/3): a well-rounded photographic cubic — sharper than a pure B-spline,
// without the ringing of Catmull-Rom. Support radius 2.
function cubicMitchell(x) {
  x = Math.abs(x);
  const B = 1 / 3;
  const C = 1 / 3;
  if (x < 1) {
    return (
      ((12 - 9 * B - 6 * C) * x * x * x +
        (-18 + 12 * B + 6 * C) * x * x +
        (6 - 2 * B)) /
      6
    );
  } else if (x < 2) {
    return (
      ((-B - 6 * C) * x * x * x +
        (6 * B + 30 * C) * x * x +
        (-12 * B - 48 * C) * x +
        (8 * B + 24 * C)) /
      6
    );
  }
  return 0;
}

const triangle = (x) => {
  x = Math.abs(x);
  return x < 1 ? 1 - x : 0;
};

const KERNELS = {
  [KERNEL.BILINEAR]: { fn: triangle, radius: 1 },
  [KERNEL.BICUBIC]: { fn: cubicMitchell, radius: 2 },
};

// Per-output-pixel contributions along one axis.
// Output pixel i samples the source at  srcStart + (i+0.5)*scale ; converting to a fractional
// pixel-center index c = that − 0.5, the taps are the integer source indices within `radius` of c.
// When downscaling (scale>1) the kernel is stretched by `filterScale` so its support covers the
// whole input footprint (anti-aliasing); when upscaling it stays at unit width (interpolation).
function buildContrib(dstLen, srcLen, srcStart, srcSize, kernel) {
  const scale = srcSize / dstLen;
  const filterScale = Math.max(1, scale);
  const radius = kernel.radius * filterScale;
  const starts = new Int32Array(dstLen);
  const counts = new Int32Array(dstLen);
  const offsets = new Int32Array(dstLen + 1);
  // First pass: measure.
  let total = 0;
  for (let i = 0; i < dstLen; i++) {
    const c = srcStart + (i + 0.5) * scale - 0.5;
    const left = Math.ceil(c - radius);
    const right = Math.floor(c + radius);
    starts[i] = left;
    counts[i] = right - left + 1;
    offsets[i] = total;
    total += counts[i];
  }
  offsets[dstLen] = total;
  // Second pass: fill normalised weights and edge-clamped source indices.
  const weights = new Float32Array(total);
  const indices = new Int32Array(total);
  for (let i = 0; i < dstLen; i++) {
    const c = srcStart + (i + 0.5) * scale - 0.5;
    const left = starts[i];
    const n = counts[i];
    let sum = 0;
    const o = offsets[i];
    for (let k = 0; k < n; k++) {
      const w = kernel.fn((c - (left + k)) / filterScale);
      weights[o + k] = w;
      sum += w;
    }
    const inv = sum !== 0 ? 1 / sum : 0;
    for (let k = 0; k < n; k++) {
      weights[o + k] *= inv;
      indices[o + k] = clampIndex(left + k, srcLen);
    }
  }
  return { weights, indices, offsets, dstLen };
}

const clampIndex = (i, len) => (i < 0 ? 0 : i >= len ? len - 1 : i);

/**
 * A push-based resampler: feed it source rows top to bottom with `push(y, rgbaRow)` and it writes
 * output rows into `dst` as soon as every source row they depend on has arrived. Only rows
 * `firstRow..lastRow` matter (others are ignored), and only a small ring of horizontally-resampled
 * rows is kept — at most one output row's vertical footprint — so the source never has to be in
 * memory as a whole. `done` turns true once the last output row is written.
 *
 * Two separable passes (horizontal on arrival, then vertical), each with a kernel whose footprint
 * *widens* with the downscale factor so it area-averages instead of aliasing — the headline use
 * case is a 10k+ image squeezed into a 2k frame.
 *
 * @param {number} srcW,srcH
 * @param {Uint8ClampedArray} dst   length dstW*dstH*4
 * @param {number} dstW,dstH
 * @param {{x:number,y:number,w:number,h:number}} region  source region, px (floats allowed)
 * @param {string} kernelName
 */
export function createResampler(
  srcW,
  srcH,
  dst,
  dstW,
  dstH,
  region,
  kernelName,
) {
  if (kernelName === KERNEL.NEAREST)
    return createNearest(srcW, srcH, dst, dstW, dstH, region);
  const kernel = KERNELS[kernelName] || KERNELS[KERNEL.BICUBIC];
  const cx = buildContrib(dstW, srcW, region.x, region.w, kernel);
  const cy = buildContrib(dstH, srcH, region.y, region.h, kernel);

  // Clamped tap indices are non-decreasing within an output row and across rows, so each row's
  // taps span [first..last] and both ends only ever move down.
  const firstTap = (oy) => cy.indices[cy.offsets[oy]];
  const lastTap = (oy) => cy.indices[cy.offsets[oy + 1] - 1];
  let span = 1;
  for (let oy = 0; oy < dstH; oy++)
    span = Math.max(span, lastTap(oy) - firstTap(oy) + 1);
  const rowLen = dstW * 4;
  const ring = new Float32Array(span * rowLen);
  let next = 0; // next output row to emit

  const self = {
    firstRow: firstTap(0),
    lastRow: lastTap(dstH - 1),
    done: dstH === 0,
    push(y, row) {
      if (self.done || y < self.firstRow || y > self.lastRow) return;
      // Horizontal pass: this source row → ring slot (dstW wide).
      const base = (y % span) * rowLen;
      for (let ox = 0; ox < dstW; ox++) {
        const o = cx.offsets[ox];
        const n = cx.offsets[ox + 1] - o;
        let a0 = 0,
          a1 = 0,
          a2 = 0,
          a3 = 0;
        for (let k = 0; k < n; k++) {
          const w = cx.weights[o + k];
          const si = cx.indices[o + k] * 4;
          a0 += w * row[si];
          a1 += w * row[si + 1];
          a2 += w * row[si + 2];
          a3 += w * row[si + 3];
        }
        const di = base + ox * 4;
        ring[di] = a0;
        ring[di + 1] = a1;
        ring[di + 2] = a2;
        ring[di + 3] = a3;
      }
      // Vertical pass: every output row whose taps are now all in the ring.
      while (next < dstH && lastTap(next) <= y) {
        const oy = next++;
        const o = cy.offsets[oy];
        const n = cy.offsets[oy + 1] - o;
        const dstRow = oy * rowLen;
        for (let ox = 0; ox < dstW; ox++) {
          let a0 = 0,
            a1 = 0,
            a2 = 0,
            a3 = 0;
          const col = ox * 4;
          for (let k = 0; k < n; k++) {
            const w = cy.weights[o + k];
            const bi = (cy.indices[o + k] % span) * rowLen + col;
            a0 += w * ring[bi];
            a1 += w * ring[bi + 1];
            a2 += w * ring[bi + 2];
            a3 += w * ring[bi + 3];
          }
          const di = dstRow + col;
          dst[di] = a0;
          dst[di + 1] = a1;
          dst[di + 2] = a2;
          dst[di + 3] = a3;
        }
      }
      if (next >= dstH) self.done = true;
    },
  };
  return self;
}

// Point-sampling nearest: each output row copies one source row's pixels as it arrives.
function createNearest(srcW, srcH, dst, dstW, dstH, region) {
  const sx = region.w / dstW;
  const sy = region.h / dstH;
  const rowOf = (oy) =>
    clampIndex(Math.floor(region.y + (oy + 0.5) * sy), srcH);
  const cols = new Int32Array(dstW);
  for (let ox = 0; ox < dstW; ox++)
    cols[ox] = clampIndex(Math.floor(region.x + (ox + 0.5) * sx), srcW) * 4;
  let next = 0;
  const self = {
    firstRow: rowOf(0),
    lastRow: rowOf(dstH - 1),
    done: dstH === 0,
    push(y, row) {
      while (next < dstH && rowOf(next) === y) {
        const d = next++ * dstW * 4;
        for (let ox = 0; ox < dstW; ox++) {
          const s = cols[ox];
          const o = d + ox * 4;
          dst[o] = row[s];
          dst[o + 1] = row[s + 1];
          dst[o + 2] = row[s + 2];
          dst[o + 3] = row[s + 3];
        }
      }
      if (next >= dstH) self.done = true;
    },
  };
  return self;
}

/**
 * Resample a (possibly sub-pixel) region of an in-memory RGBA8 source into an RGBA8 destination.
 * Same maths as `createResampler`, fed from an array.
 *
 * @param {Uint8Array|Uint8ClampedArray} src
 * @param {number} srcW,srcH
 * @param {Uint8ClampedArray} dst   length dstW*dstH*4
 * @param {number} dstW,dstH
 * @param {{x:number,y:number,w:number,h:number}} region  source region, px (floats allowed)
 * @param {string} kernelName
 */
export function resample(src, srcW, srcH, dst, dstW, dstH, region, kernelName) {
  const r = createResampler(srcW, srcH, dst, dstW, dstH, region, kernelName);
  const stride = srcW * 4;
  for (let y = r.firstRow; y <= r.lastRow && !r.done; y++)
    r.push(y, src.subarray(y * stride, (y + 1) * stride));
  return dst;
}

/**
 * Pure crop — copy an integer-aligned, same-resolution rectangle. No resampling, no precision loss;
 * a small image dropped into a large frame round-trips its bytes exactly. Uses 32-bit row copies.
 */
export function cropCopy(src, srcW, srcH, x, y, w, h) {
  x = Math.max(0, Math.min(x, srcW - w));
  y = Math.max(0, Math.min(y, srcH - h));
  const out = new Uint8ClampedArray(w * h * 4);
  const s32 = new Uint32Array(
    src.buffer,
    src.byteOffset,
    (src.byteLength / 4) | 0,
  );
  const d32 = new Uint32Array(out.buffer);
  for (let row = 0; row < h; row++) {
    const sStart = (y + row) * srcW + x;
    d32.set(s32.subarray(sStart, sStart + w), row * w);
  }
  return out;
}
