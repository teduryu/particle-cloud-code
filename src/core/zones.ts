/**
 * 36-Zone Contiguous Polar Layout for v5.0 Apple-Faithful Monochrome Particle Cloud.
 *
 * Contiguous from center to rim (zero hollow center, zero concentric gaps):
 * - Ring 0 (Inner): r in [0.00, 0.36],  4 sectors (90 deg) ->  4 data zones
 * - Ring 1 (Mid):   r in [0.36, 0.66], 12 sectors (30 deg) -> 12 data zones
 * - Ring 2 (Outer): r in [0.66, 0.96], 20 sectors (18 deg) -> 16 data zones + 4 outer chiral pilots
 *
 * Total: 36 zones = 4 invisible outer-ring chiral pilot beacons + 32 data zones (4 bytes / slot).
 * Pilot sectors on Ring 2: indices [0, 3, 7, 12] -> angles [0°, 54°, 126°, 216°].
 * Cyclic angular gaps: 54°, 72°, 90°, 144° (3, 4, 5, 8 sectors) -> strictly chiral, non-adjacent,
 * and placed at maximum lever arm (r = 0.81) for precision rotation & projective tilt lock.
 */

export interface PolarZone {
  id: number;
  ring: 0 | 1 | 2;
  sector: number;
  rMin: number;
  rMax: number;
  rCenter: number;
  thetaCenter: number; // radians in [0, 2*PI)
  thetaWidth: number;  // radians
  isPilot: boolean;
  dataBitIndex: number; // 0..31 for data zones, -1 for pilots
  pilotIndex: number;   // 0..3 for pilots, -1 for data
}

export const TOTAL_ZONES = 36;
export const DATA_ZONES = 32;
export const PILOT_ZONES = 4;
export const BYTES_PER_SLOT = DATA_ZONES / 8; // 4 bytes

export const PILOT_RING_INDEX = 2;
export const PILOT_SECTORS_ON_OUTER = [0, 3, 7, 12] as const; // [0°, 54°, 126°, 216°]
export const PILOT_ANGLES_DEG = [0, 54, 126, 216] as const;

export const RING_SPECS = [
  { ring: 0 as const, rMin: 0.0, rMax: 0.36, sectors: 4 },
  { ring: 1 as const, rMin: 0.36, rMax: 0.66, sectors: 12 },
  { ring: 2 as const, rMin: 0.66, rMax: 0.96, sectors: 20 },
] as const;

function buildZones(): PolarZone[] {
  const zones: PolarZone[] = [];
  let id = 0;
  let dataBitIndex = 0;

  for (const spec of RING_SPECS) {
    const thetaWidth = (2 * Math.PI) / spec.sectors;
    const rCenter = spec.ring === 0 ? 0.21 : 0.5 * (spec.rMin + spec.rMax);

    for (let s = 0; s < spec.sectors; s++) {
      const pilotIndex =
        spec.ring === PILOT_RING_INDEX
          ? (PILOT_SECTORS_ON_OUTER as readonly number[]).indexOf(s)
          : -1;
      const isPilot = pilotIndex !== -1;

      zones.push({
        id: id++,
        ring: spec.ring,
        sector: s,
        rMin: spec.rMin,
        rMax: spec.rMax,
        rCenter,
        thetaCenter: s * thetaWidth,
        thetaWidth,
        isPilot,
        dataBitIndex: isPilot ? -1 : dataBitIndex++,
        pilotIndex,
      });
    }
  }

  return zones;
}

export const ZONES: readonly PolarZone[] = buildZones();
export const DATA_ZONE_LIST: readonly PolarZone[] = ZONES.filter((z) => !z.isPilot);
export const PILOT_ZONE_LIST: readonly PolarZone[] = ZONES.filter((z) => z.isPilot);

/**
 * Normalize angle to [0, 2*PI).
 */
export function wrapAngle(rad: number): number {
  const twoPi = 2 * Math.PI;
  const r = rad % twoPi;
  return r < 0 ? r + twoPi : r;
}

/**
 * Signed minimal angular distance in [-PI, PI].
 */
export function angleDiff(a: number, b: number): number {
  let d = (a - b) % (2 * Math.PI);
  if (d > Math.PI) d -= 2 * Math.PI;
  if (d < -Math.PI) d += 2 * Math.PI;
  return d;
}

/**
 * Find the zone index containing normalized canonical polar point (u, v),
 * where theta0Rad is the orb's rotation offset in radians.
 * guardMargin shrinks the acceptance core to avoid inter-zone bleed on the decoder side.
 * Returns -1 if the point falls outside or inside a guard border.
 */
export function sampleZoneIndex(
  u: number,
  v: number,
  theta0Rad = 0,
  guardMargin = 0
): number {
  const r = Math.hypot(u, v);
  if (r > 0.96) return -1;

  const theta = wrapAngle(Math.atan2(v, u) - theta0Rad);

  let ringIdx = -1;
  let offset = 0;
  for (let i = 0; i < RING_SPECS.length; i++) {
    const spec = RING_SPECS[i];
    if (r >= spec.rMin && r < spec.rMax) {
      const radialWidth = spec.rMax - spec.rMin;
      const padR = radialWidth * guardMargin;
      if (guardMargin > 0) {
        if (i > 0 && r < spec.rMin + padR) return -1;
        if (r > spec.rMax - padR) return -1;
      }
      ringIdx = i;
      break;
    }
    offset += spec.sectors;
  }

  if (ringIdx === -1) return -1;

  const sectors = RING_SPECS[ringIdx].sectors;
  const thetaWidth = (2 * Math.PI) / sectors;
  const shifted = wrapAngle(theta + thetaWidth * 0.5);
  const sFloat = shifted / thetaWidth;
  const sector = Math.floor(sFloat) % sectors;

  if (guardMargin > 0) {
    const frac = sFloat - Math.floor(sFloat);
    if (frac < guardMargin || frac > 1 - guardMargin) {
      return -1;
    }
  }

  return offset + sector;
}
