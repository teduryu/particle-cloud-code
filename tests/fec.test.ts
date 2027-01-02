import { describe, expect, it } from 'vitest';
import { convEncode, streamOrder, trellisSteps, viterbiDecode } from '../src/core/fec.ts';
import { gaussian, seeded } from './random.ts';

const bytes = (n: number, rng: () => number) => Uint8Array.from({ length: n }, () => rng() * 256);

describe('convolutional code', () => {
  it('visits every coded symbol exactly once per round', () => {
    for (const size of [6, 30, 128]) {
      const steps = trellisSteps(size);
      const seen = new Set(Array.from({ length: 3 * steps }, (_, i) => streamOrder(i, steps)));
      expect(seen.size).toBe(3 * steps);
    }
  });

  it('decodes from any stretch of the stream barely longer than the data itself', () => {
    const rng = seeded(1);
    for (const size of [6, 16, 30, 78, 128]) {
      const steps = trellisSteps(size);
      for (let trial = 0; trial < 6; trial++) {
        const data = bytes(size, rng);
        const coded = convEncode(data);
        const soft = new Float32Array(3 * steps);
        const start = Math.floor(rng() * 3 * steps);
        for (let i = 0; i < Math.ceil(1.15 * steps); i++) {
          const at = streamOrder(start + i, steps);
          soft[at] += 4 * coded[at];
        }
        expect(Array.from(viterbiDecode(soft, size))).toEqual(Array.from(data));
      }
    }
  });

  it('corrects noise when all three symbols per bit are heard', () => {
    const rng = seeded(2);
    for (let trial = 0; trial < 20; trial++) {
      const data = bytes(41, rng);
      const soft = Float32Array.from(convEncode(data), (s) => s + 0.9 * gaussian(rng));
      expect(Array.from(viterbiDecode(soft, 41))).toEqual(Array.from(data));
    }
  });
});
