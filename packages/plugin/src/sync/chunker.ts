/**
 * Content-defined chunking.
 *
 * Cuts data into pieces at positions chosen by the bytes around them, not by
 * their offset. Inserting or removing something in the middle of a file then
 * only changes the piece it falls in; all others keep their content, and with
 * it their hash, so they do not have to be transferred or stored again.
 *
 * In encrypted vaults the pieces are encrypted one by one and the result is
 * what the file's hash is computed from. The constants and the table below
 * are therefore part of that format: changing them makes every device see
 * every file as modified.
 */

export const CHUNK_MIN_BYTES = 4 * 1024;
export const CHUNK_MAX_BYTES = 64 * 1024;
/** A cut is made where these bits of the rolling hash are zero: on average every 16 KiB past the minimum. */
const CUT_MASK = 0xfffc0000;
/** The rolling hash at a position depends on this many preceding bytes. */
const WINDOW = 32;

/** 256 fixed pseudo-random numbers (mulberry32), one per byte value. */
const GEAR = (() => {
  const table = new Uint32Array(256);
  let state = 0x9e3779b9;
  for (let i = 0; i < 256; i++) {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    table[i] = (t ^ (t >>> 14)) >>> 0;
  }
  return table;
})();

/**
 * Returns the end offset of every chunk, in order; the last one is
 * `data.length`. Empty data has no chunks.
 */
export function cutPoints(data: Uint8Array): number[] {
  const cuts: number[] = [];
  const length = data.length;
  let start = 0;
  while (start < length) {
    if (length - start <= CHUNK_MIN_BYTES) {
      cuts.push(length);
      break;
    }
    const limit = Math.min(length, start + CHUNK_MAX_BYTES);
    const first = start + CHUNK_MIN_BYTES;
    let hash = 0;
    // Warm up, so that a decision depends on the bytes before the position only, not on where the chunk began.
    for (let i = first - WINDOW; i < first; i++) hash = ((hash << 1) + GEAR[data[i]!]!) | 0;
    let cut = limit;
    for (let i = first; i < limit; i++) {
      hash = ((hash << 1) + GEAR[data[i]!]!) | 0;
      if ((hash & CUT_MASK) === 0) {
        cut = i + 1;
        break;
      }
    }
    cuts.push(cut);
    start = cut;
  }
  return cuts;
}
