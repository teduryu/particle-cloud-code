import { describe, expect, it } from 'vitest';
import { RS_DATA_BYTES, RS_TOTAL_BYTES, rsDecode, rsEncode } from '../src/core/rs.ts';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('Reed-Solomon RS(24, 16) over GF(2^8)', () => {
  it('encodes and decodes error-free payloads cleanly', () => {
    const rand = mulberry32(101);
    for (let trial = 0; trial < 50; trial++) {
      const msg = new Uint8Array(RS_DATA_BYTES);
      for (let i = 0; i < RS_DATA_BYTES; i++) msg[i] = Math.floor(rand() * 256);

      const cw = rsEncode(msg);
      expect(cw.length).toBe(RS_TOTAL_BYTES);
      const res = rsDecode(cw);
      expect(res).not.toBeNull();
      expect(res!.errorsCorrected).toBe(0);
      expect(Array.from(res!.data)).toEqual(Array.from(msg));
    }
  });

  it('corrects 1, 2, 3, and 4 random byte errors with 100% accuracy across 200 trials', () => {
    const rand = mulberry32(2027);
    for (let numErr = 1; numErr <= 4; numErr++) {
      for (let trial = 0; trial < 50; trial++) {
        const msg = new Uint8Array(RS_DATA_BYTES);
        for (let i = 0; i < RS_DATA_BYTES; i++) msg[i] = Math.floor(rand() * 256);

        const cw = rsEncode(msg);
        const corrupted = cw.slice();

        // Pick distinct error byte positions
        const positions = new Set<number>();
        while (positions.size < numErr) {
          positions.add(Math.floor(rand() * RS_TOTAL_BYTES));
        }
        for (const pos of positions) {
          const delta = 1 + Math.floor(rand() * 255);
          corrupted[pos] ^= delta;
        }

        const res = rsDecode(corrupted);
        expect(res).not.toBeNull();
        expect(res!.errorsCorrected).toBe(numErr);
        expect(Array.from(res!.data)).toEqual(Array.from(msg));
      }
    }
  });

  it('rejects uncorrectable 5+ byte errors cleanly', () => {
    const rand = mulberry32(999);
    let rejected = 0;
    const trials = 40;
    for (let t = 0; t < trials; t++) {
      const msg = new Uint8Array(RS_DATA_BYTES);
      for (let i = 0; i < RS_DATA_BYTES; i++) msg[i] = Math.floor(rand() * 256);
      const corrupted = rsEncode(msg);
      const positions = new Set<number>();
      while (positions.size < 6) positions.add(Math.floor(rand() * RS_TOTAL_BYTES));
      for (const pos of positions) corrupted[pos] ^= 1 + Math.floor(rand() * 255);

      const res = rsDecode(corrupted);
      if (res === null) rejected++;
    }
    expect(rejected).toBeGreaterThanOrEqual(trials - 1);
  });
});
