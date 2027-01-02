import { describe, expect, it } from 'vitest';
import {
  DATA_ZONES,
  PILOT_ZONE_LIST,
  RING_SPECS,
  sampleModField,
  sampleZoneIndex,
  TOTAL_ZONES,
  ZONES,
} from '../src/core/zones.ts';

describe('cell layout', () => {
  it('has 58 data cells and 8 balanced pilots', () => {
    expect(DATA_ZONES).toBe(58);
    expect(TOTAL_ZONES).toBe(66);
    expect(PILOT_ZONE_LIST.length).toBe(8);
    expect(PILOT_ZONE_LIST.reduce((sum, z) => sum + z.pilotSign, 0)).toBe(0);
  });

  it('gives every cell a similar area', () => {
    const areas = RING_SPECS.map((r) => (r.rMax ** 2 - r.rMin ** 2) / r.sectors);
    expect(Math.max(...areas) / Math.min(...areas)).toBeLessThan(1.1);
  });

  it('finds every cell at its centre, also when the orb is turned', () => {
    for (const turn of [0, 0.7, 4]) {
      for (const z of ZONES) {
        const u = z.rCenter * Math.cos(z.thetaCenter + turn);
        const v = z.rCenter * Math.sin(z.thetaCenter + turn);
        expect(sampleZoneIndex(u, v, turn)).toBe(z.id);
      }
    }
  });

  it('draws each cell in its own colour at the centre', () => {
    const mod = Float32Array.from(ZONES, (z) => (z.id % 2 === 0 ? 1 : -1));
    for (const z of ZONES) {
      const u = z.rCenter * Math.cos(z.thetaCenter);
      const v = z.rCenter * Math.sin(z.thetaCenter);
      expect(sampleModField(mod, u, v)).toBeCloseTo(mod[z.id], 5);
    }
  });
});
