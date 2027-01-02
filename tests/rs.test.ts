import { describe, expect, it } from 'vitest';
import { crc24 } from '../src/core/crc24.ts';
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

  it('handles rsDecodeWithErasures edge cases (duplicates, L=0, short array, >nsym, exact errorsCorrected)', () => {
    const prof = RS_PROFILE_SHORT;
    const msg = new Uint8Array(prof.k);
    for (let i = 0; i < prof.k; i++) msg[i] = (i * 19 + 7) & 0xff;
    const cw = rsEncode(msg, prof.nsym);

    // 1) Duplicate erasure indices do not over-count validE and still decode cleanly
    const dupCorrupted = cw.slice();
    dupCorrupted[2] ^= 0x55;
    dupCorrupted[9] ^= 0xaa;
    const dupErasures = new Int32Array([2, 2, 9, 9, 2, 9, 2, 9, 2, 9, 2]);
    const dupRes = rsDecodeWithErasures(dupCorrupted, prof.nsym, dupErasures, dupErasures.length);
    expect(dupRes).not.toBeNull();
    expect(Array.from(dupRes!.data)).toEqual(Array.from(msg));
    expect(dupRes!.errorsCorrected).toBe(2);

    // 2) erasureByteIndices.length < erasureCount is safely bounded
    const shortRes = rsDecodeWithErasures(dupCorrupted, prof.nsym, new Int32Array([2, 9]), 20);
    expect(shortRes).not.toBeNull();
    expect(Array.from(shortRes!.data)).toEqual(Array.from(msg));
    expect(shortRes!.errorsCorrected).toBe(2);

    // 3) Erased positions that actually hold zero error are NOT counted in errorsCorrected
    const zeroErrErasures = new Int32Array([0, 2, 5, 9]);
    const exactRes = rsDecodeWithErasures(dupCorrupted, prof.nsym, zeroErrErasures, zeroErrErasures.length);
    expect(exactRes).not.toBeNull();
    expect(exactRes!.errorsCorrected).toBe(2);

    // 4) Pure zero-erasure (L=0) clean codeword returns 0 errors
    const cleanRes = rsDecodeWithErasures(cw, prof.nsym, new Int32Array(0), 0);
    expect(cleanRes).not.toBeNull();
    expect(cleanRes!.errorsCorrected).toBe(0);

    // 5) > nsym distinct erasures returns null
    const tooMany = new Int32Array(prof.nsym + 1);
    for (let i = 0; i < tooMany.length; i++) tooMany[i] = i;
    expect(rsDecodeWithErasures(dupCorrupted, prof.nsym, tooMany, tooMany.length)).toBeNull();
  });
});

describe('RFC 4880 CRC-24 (poly 0x864CFB, init 0xB704CE)', () => {
  it('matches official RFC 4880 check vector "123456789" -> 0x21CF02 and empty -> 0xB704CE', () => {
    const checkBytes = new TextEncoder().encode('123456789');
    expect(crc24(checkBytes)).toBe(0x21cf02);
    expect(crc24(new Uint8Array(0))).toBe(0xb704ce);

    // Slice offset/length equivalence
    const padded = new Uint8Array([0xaa, 0xbb, ...checkBytes, 0xcc]);
    expect(crc24(padded, 2, checkBytes.length)).toBe(0x21cf02);
  });

  it('throws RangeError on out-of-bounds offset or length', () => {
    const buf = new Uint8Array([1, 2, 3, 4]);
    expect(() => crc24(buf, -1, 2)).toThrow(RangeError);
    expect(() => crc24(buf, 0, -1)).toThrow(RangeError);
    expect(() => crc24(buf, 2, 3)).toThrow(RangeError);
    expect(() => crc24(buf, 5, 0)).toThrow(RangeError);
  });
});
