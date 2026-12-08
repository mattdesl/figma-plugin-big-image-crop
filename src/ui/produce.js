// produce.js — turn a solved layout into the final RGBA8 pixel block.
//
// The important special case: when the output resolution equals the source region's (scale ≈ 1),
// there is nothing to resample. We snap the region to integer source pixels and copy them verbatim,
// so a 1:1 crop — and the "small image, pass-through" case — keeps every original bit.

import { createResampler } from "./resample.js";

const EPS = 1e-3;

/**
 * True when the solve can be satisfied by copying source pixels verbatim — the output matches the
 * crop's footprint exactly *and* that footprint lands on whole source pixels. Both halves matter:
 * with a fractional `src.x/y` the sample grid sits between pixels, so even at an identical pixel
 * count every output pixel would be interpolated.
 *
 * Exported because the UI promises "1:1" on the strength of it. A looser test there (say, scale
 * within a fraction of a percent) would claim an untouched crop while this function sends the
 * pixels down the resample path — so both sides must ask the same question.
 *
 * @param {object} sol   result of crop.solve()
 */
export function isPassThrough(sol) {
  if (!sol.place) return false;
  const { src, out } = sol;
  return (
    Math.abs(out.w - src.w) < EPS &&
    Math.abs(out.h - src.h) < EPS &&
    Math.abs(src.x - Math.round(src.x)) < EPS &&
    Math.abs(src.y - Math.round(src.y)) < EPS
  );
}

/**
 * Streaming form of `produce`: returns a sink to push source rows into, top to bottom. Rows
 * outside `firstRow..lastRow` aren't needed (the caller can stop decoding after `lastRow`); `done`
 * turns true once the output is complete, and `result` holds it.
 *
 * @param {number} srcW,srcH
 * @param {object} sol            result of crop.solve()
 * @param {string} kernel         KERNEL.* (used only when actual resampling is needed)
 * @returns {{firstRow:number, lastRow:number, done:boolean, push:(y:number,row:ArrayLike<number>)=>void,
 *            result:{data:Uint8ClampedArray, w:number, h:number}}|null}
 */
export function createProducer(srcW, srcH, sol, kernel) {
  if (!sol.place) return null;
  const { src, out } = sol;
  const data = new Uint8ClampedArray(out.w * out.h * 4);
  const result = { data, w: out.w, h: out.h };

  // Pure-crop fast path: output already matches the source footprint 1:1 — copy rows verbatim.
  if (isPassThrough(sol)) {
    const x = Math.max(0, Math.min(Math.round(src.x), srcW - out.w));
    const y0 = Math.max(0, Math.min(Math.round(src.y), srcH - out.h));
    const self = {
      firstRow: y0,
      lastRow: y0 + out.h - 1,
      done: out.h === 0,
      result,
      push(y, row) {
        if (y < self.firstRow || y > self.lastRow) return;
        data.set(row.subarray(x * 4, (x + out.w) * 4), (y - y0) * out.w * 4);
        if (y === self.lastRow) self.done = true;
      },
    };
    return self;
  }

  const r = createResampler(srcW, srcH, data, out.w, out.h, src, kernel);
  return {
    firstRow: r.firstRow,
    lastRow: r.lastRow,
    get done() {
      return r.done;
    },
    result,
    push: r.push,
  };
}

/**
 * In-memory form: the whole source as one RGBA8 array.
 *
 * @param {Uint8Array|Uint8ClampedArray} srcRGBA
 * @param {number} srcW,srcH
 * @param {object} sol            result of crop.solve()
 * @param {string} kernel         KERNEL.* (used only when actual resampling is needed)
 * @returns {{data:Uint8ClampedArray, w:number, h:number}|null}
 */
export function produce(srcRGBA, srcW, srcH, sol, kernel) {
  const p = createProducer(srcW, srcH, sol, kernel);
  if (!p) return null;
  const stride = srcW * 4;
  for (let y = p.firstRow; y <= p.lastRow && !p.done; y++)
    p.push(y, srcRGBA.subarray(y * stride, (y + 1) * stride));
  return p.result;
}
