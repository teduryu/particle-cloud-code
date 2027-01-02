import { describe, expect, it } from 'vitest';
import {
  RS_PROFILE_SHORT,
  RS_PROFILE_STANDARD,
  rsDecode,
  rsDecodeWithErasures,
  rsEncode,
} from '../src/core/rs.ts';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('Reed-Solomon v5 RS(32, 22) & RS(48, 34) over GF(2^8)', () => {
  for (const prof of [RS_PROFILE_SHORT, RS_PROFILE_STANDARD]) {
    it(`encodes and decodes error-free RS(${prof.n}, ${prof.k}) payloads cleanly`, () => {
      const rand = mulberry32(101 + prof.n);
      for (let trial = 0; trial < 50; trial++) {
        const msg = new Uint8Array(prof.k);
        for (let i = 0; i < prof.k; i++) msg[i] = Math.floor(rand() * 256);

        const cw = rsEncode(msg, prof.nsym);
        expect(cw.length).toBe(prof.n);
        const res = rsDecode(cw, prof.nsym);
        expect(res).not.toBeNull();
        expect(res!.errorsCorrected).toBe(0);
        expect(Array.from(res!.data)).toEqual(Array.from(msg));
      }
    });

    it(`corrects 1..${prof.maxErrors} random byte errors in RS(${prof.n}, ${prof.k}) with 100% accuracy`, () => {
      const rand = mulberry32(2027 + prof.n);
      for (let numErr = 1; numErr <= prof.maxErrors; numErr++) {
        for (let trial = 0; trial < 40; trial++) {
          const msg = new Uint8Array(prof.k);
          for (let i = 0; i < prof.k; i++) msg[i] = Math.floor(rand() * 256);

          const cw = rsEncode(msg, prof.nsym);
          const corrupted = cw.slice();

          const positions = new Set<number>();
          while (positions.size < numErr) {
            positions.add(Math.floor(rand() * prof.n));
          }
          for (const pos of positions) {
            corrupted[pos] ^= 1 + Math.floor(rand() * 255);
          }

          const res = rsDecode(corrupted, prof.nsym);
          expect(res).not.toBeNull();
          expect(res!.errorsCorrected).toBe(numErr);
          expect(Array.from(res!.data)).toEqual(Array.from(msg));
        }
      }
    });

    it(`rejects uncorrectable ${prof.maxErrors + 2}+ byte errors in RS(${prof.n}, ${prof.k})`, () => {
      const rand = mulberry32(999 + prof.n);
      let rejected = 0;
      const trials = 40;
      for (let t = 0; t < trials; t++) {
        const msg = new Uint8Array(prof.k);
        for (let i = 0; i < prof.k; i++) msg[i] = Math.floor(rand() * 256);
        const corrupted = rsEncode(msg, prof.nsym);
        const positions = new Set<number>();
        while (positions.size < prof.maxErrors + 2) positions.add(Math.floor(rand() * prof.n));
        for (const pos of positions) corrupted[pos] ^= 1 + Math.floor(rand() * 255);

        const res = rsDecode(corrupted, prof.nsym);
        if (res === null) rejected++;
      }
      expect(rejected).toBeGreaterThanOrEqual(trials - 1);
    });

    it(`corrects up to ${prof.nsym} known erasures and mixed 2v+e<=${prof.nsym} errors+erasures in RS(${prof.n}, ${prof.k})`, () => {
      const rand = mulberry32(4242 + prof.n);
      // Pure erasures up to nsym
      for (let trial = 0; trial < 20; trial++) {
        const msg = new Uint8Array(prof.k);
        for (let i = 0; i < prof.k; i++) msg[i] = Math.floor(rand() * 256);
        const corrupted = rsEncode(msg, prof.nsym);
        const posSet = new Set<number>();
        while (posSet.size < prof.nsym) posSet.add(Math.floor(rand() * prof.n));
        const erasures = Int32Array.from(posSet);
        for (const p of erasures) corrupted[p] ^= 1 + Math.floor(rand() * 255);

        const res = rsDecodeWithErasures(corrupted, prof.nsym, erasures, erasures.length);
        expect(res).not.toBeNull();
        expect(Array.from(res!.data)).toEqual(Array.from(msg));
      }
      // Mixed: v=2 unknown errors + e=(nsym-4) known erasures (2*2 + nsym-4 = nsym)
      const eCount = prof.nsym - 4;
      for (let trial = 0; trial < 20; trial++) {
        const msg = new Uint8Array(prof.k);
        for (let i = 0; i < prof.k; i++) msg[i] = Math.floor(rand() * 256);
        const corrupted = rsEncode(msg, prof.nsym);
        const posSet = new Set<number>();
        while (posSet.size < eCount + 2) posSet.add(Math.floor(rand() * prof.n));
        const allPos = Array.from(posSet);
        const erasures = Int32Array.from(allPos.slice(0, eCount));
        for (const p of allPos) corrupted[p] ^= 1 + Math.floor(rand() * 255);

        const res = rsDecodeWithErasures(corrupted, prof.nsym, erasures, erasures.length);
        expect(res).not.toBeNull();
        expect(Array.from(res!.data)).toEqual(Array.from(msg));
      }
    });
  }
});
