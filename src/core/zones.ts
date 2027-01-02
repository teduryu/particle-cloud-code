/**
 * v6 spatial layout: 66 near-equal-area polar cells.
 *
 * Every cell covers roughly the same patch of the cloud (about 0.19 R x 0.24 R), so each one
 * collects a similar amount of light and a reflection hides a similar share of data wherever it
 * lands. Small cells also read as natural colour speckle instead of large purple / cyan sectors.
 * Rings are rotated against each other so that cell borders never line up into visible spokes.
 *
 * 8 pilot cells flip on every slot with fixed signs (4 positive, 4 negative, so the cloud as a
 * whole never pulses). They give slot clock, rotation and perspective. The other 58 cells carry data.
 */

export interface RingSpec {
  readonly rMin: number;
  readonly rMax: number;
  readonly sectors: number;
  /** Rotation of this ring in units of its own sector width. */
  readonly phase: number;
}

export const RING_SPECS: readonly RingSpec[] = [
  { rMin: 0.0, rMax: 0.24, sectors: 4, phase: 0.0 },
  { rMin: 0.24, rMax: 0.48, sectors: 12, phase: 0.31 },
  { rMin: 0.48, rMax: 0.72, sectors: 20, phase: 0.62 },
  { rMin: 0.72, rMax: 0.96, sectors: 30, phase: 0.17 },
];

export const ORB_EDGE = 0.96;

export interface PolarZone {
  readonly id: number;
  readonly ring: number;
  readonly sector: number;
  readonly rCenter: number;
  readonly thetaCenter: number;
  /** +1 / -1 for pilots, 0 for data cells. */
  readonly pilotSign: number;
  /** 0..DATA_ZONES-1 for data cells, -1 for pilots. */
  readonly dataIndex: number;
}

/** [ring, sector, sign]; chosen by search for the sharpest rotation peak, also with two pilots hidden. */
export const PILOT_CELLS: readonly (readonly [number, number, number])[] = [
  [1, 11, 1], [1, 2, 1], [2, 7, -1], [2, 9, -1], [3, 16, 1], [3, 29, 1], [3, 21, -1], [3, 5, -1],
];

const TWO_PI = 2 * Math.PI;

function buildZones(): PolarZone[] {
  const zones: PolarZone[] = [];
  let dataIndex = 0;
  RING_SPECS.forEach((spec, ring) => {
    const width = TWO_PI / spec.sectors;
    for (let sector = 0; sector < spec.sectors; sector++) {
      const pilot = PILOT_CELLS.find((p) => p[0] === ring && p[1] === sector);
      zones.push({
        id: zones.length,
        ring,
        sector,
        rCenter: ring === 0 ? 0.15 : 0.5 * (spec.rMin + spec.rMax),
        thetaCenter: wrapAngle((sector + spec.phase) * width),
        pilotSign: pilot ? pilot[2] : 0,
        dataIndex: pilot ? -1 : dataIndex++,
      });
    }
  });
  return zones;
}

/** Normalize an angle to [0, 2*PI). */
export function wrapAngle(rad: number): number {
  const r = rad % TWO_PI;
  return r < 0 ? r + TWO_PI : r;
}

/** Signed minimal difference a - b in [-PI, PI]. */
export function angleDiff(a: number, b: number): number {
  const d = wrapAngle(a - b);
  return d > Math.PI ? d - TWO_PI : d;
}

export const ZONES: readonly PolarZone[] = buildZones();
export const DATA_ZONE_LIST: readonly PolarZone[] = ZONES.filter((z) => z.pilotSign === 0);
export const PILOT_ZONE_LIST: readonly PolarZone[] = ZONES.filter((z) => z.pilotSign !== 0);
export const TOTAL_ZONES = ZONES.length;
export const DATA_ZONES = DATA_ZONE_LIST.length;

const RING_OFFSETS = RING_SPECS.map((_, i) =>
  RING_SPECS.slice(0, i).reduce((sum, s) => sum + s.sectors, 0)
);

/** Cell id containing the canonical point (u, v) for an orb rotated by theta0Rad, or -1 outside. */
export function sampleZoneIndex(u: number, v: number, theta0Rad = 0): number {
  const r = Math.hypot(u, v);
  const ring = RING_SPECS.findIndex((s) => r >= s.rMin && r < s.rMax);
  if (ring < 0) return -1;
  const { sectors, phase } = RING_SPECS[ring];
  const pos = (wrapAngle(Math.atan2(v, u) - theta0Rad) / TWO_PI) * sectors - phase + 0.5;
  const sector = ((Math.floor(pos) % sectors) + sectors) % sectors;
  return RING_OFFSETS[ring] + sector;
}

/**
 * How purely a canonical point shows its own cell, in [0, 1]: 1 on the plateau, falling to 0 at the
 * border where the renderer blends neighbouring cells. Used as matched-filter weight.
 */
export function zonePurity(u: number, v: number, theta0Rad = 0): number {
  const r = Math.hypot(u, v);
  const ring = RING_SPECS.findIndex((s) => r >= s.rMin && r < s.rMax);
  if (ring < 0 || r < 0.05) return 0;
  const { rMin, rMax, sectors, phase } = RING_SPECS[ring];
  const pos = (wrapAngle(Math.atan2(v, u) - theta0Rad) / TWO_PI) * sectors - phase + 0.5;
  const frac = pos - Math.floor(pos);
  const ang = Math.min(1, Math.min(frac, 1 - frac) / 0.16);
  const edgeLo = ring === 0 ? 1 : Math.min(1, (r - rMin) / 0.035);
  const edgeHi = Math.min(1, (rMax - r) / 0.035);
  return ang * edgeLo * edgeHi;
}

const smooth = (lo: number, hi: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
};

function ringField(mod: ArrayLike<number>, ring: number, theta: number): number {
  const { sectors, phase } = RING_SPECS[ring];
  const pos = (wrapAngle(theta) / TWO_PI) * sectors - phase + sectors;
  const s0 = Math.floor(pos);
  const m0 = mod[RING_OFFSETS[ring] + (s0 % sectors)];
  const m1 = mod[RING_OFFSETS[ring] + ((s0 + 1) % sectors)];
  return m0 + (m1 - m0) * smooth(SECTOR_BLEND_LO, 1 - SECTOR_BLEND_LO, pos - s0);
}

/** Half-width of the blend between rings, and start of the blend between sectors (as a fraction). */
export const RING_BLEND = 0.03;
export const SECTOR_BLEND_LO = 0.36;

/** Colour modulation at a canonical point, with the same soft cell borders as the renderer shader. */
export function sampleModField(mod: ArrayLike<number>, u: number, v: number, theta0Rad = 0): number {
  const r = Math.hypot(u, v);
  if (r > 1.04) return 0;
  const theta = Math.atan2(v, u) - theta0Rad;
  let m = ringField(mod, 0, theta);
  for (let i = 1; i < RING_SPECS.length; i++) {
    const w = smooth(RING_SPECS[i].rMin - RING_BLEND, RING_SPECS[i].rMin + RING_BLEND, r);
    if (w > 0) m += (ringField(mod, i, theta) - m) * w;
  }
  return m * smooth(0.0, 0.04, r) * (1 - smooth(0.95, 1.03, r));
}
