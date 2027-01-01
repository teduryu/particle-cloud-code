/**
 * 28-Zone Polar Layout for the v2 Audited Particle Cloud Architecture.
 *
 * - Ring 0 (Inner): r in [0.14, 0.42], 4 sectors (90 deg)  -> 4 data zones
 * - Ring 1 (Mid):   r in [0.44, 0.70], 12 sectors (30 deg) -> 4 asymmetric pilots + 8 data zones
 * - Ring 2 (Outer): r in [0.72, 0.94], 12 sectors (30 deg) -> 12 data zones
 *
 * Total: 28 zones = 4 invisible pilot beacons + 24 data zones (3 bytes / slot).
 * Pilot sectors on Ring 1: indices [0, 2, 5, 9] -> angles [0°, 60°, 150°, 270°].
 * Cyclic angular gaps: 60°, 90°, 120°, 90° -> strictly unique across 0..360°.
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
  dataBitIndex: number; // 0..23 for data zones, -1 for pilots
  pilotIndex: number;   // 0..3 for pilots, -1 for data
}

export const TOTAL_ZONES = 28;
export const DATA_ZONES = 24;
export const PILOT_ZONES = 4;
export const BYTES_PER_SLOT = DATA_ZONES / 8; // 3 bytes

export const PILOT_RING_INDEX = 1;
export const PILOT_SECTORS_ON_MID = [0, 1, 3, 7] as const; // [0°, 30°, 90°, 210°] (strictly chiral)
export const PILOT_ANGLES_DEG = [0, 30, 90, 210] as const;

export const RING_SPECS = [
  { ring: 0 as const, rMin: 0.14, rMax: 0.42, sectors: 4 },
  { ring: 1 as const, rMin: 0.44, rMax: 0.70, sectors: 12 },
  { ring: 2 as const, rMin: 0.72, rMax: 0.94, sectors: 12 },
] as const;

function buildZones(): PolarZone[] {
  const zones: PolarZone[] = [];
  let id = 0;
  let dataBitIndex = 0;

  for (const spec of RING_SPECS) {
    const thetaWidth = (2 * Math.PI) / spec.sectors;
    const rCenter = 0.5 * (spec.rMin + spec.rMax);

    for (let s = 0; s < spec.sectors; s++) {
      const pilotIndex =
        spec.ring === PILOT_RING_INDEX
          ? (PILOT_SECTORS_ON_MID as readonly number[]).indexOf(s)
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
 * Map a normalized canonical disk coordinate (u, v) with r = hypot(u, v)
 * to the zone index (0..27), or -1 if outside the active guard band.
 */
export function sampleZoneIndex(
  u: number,
  v: number,
  rotationOffsetRad = 0,
  guardMargin = 0.14
): number {
  const r = Math.hypot(u, v);
  const theta = wrapAngle(Math.atan2(v, u) - rotationOffsetRad);

  let ringIdx = -1;
  for (let i = 0; i < RING_SPECS.length; i++) {
    const spec = RING_SPECS[i];
    const radialPad = (spec.rMax - spec.rMin) * guardMargin;
    if (r >= spec.rMin + radialPad && r <= spec.rMax - radialPad) {
      ringIdx = i;
      break;
    }
  }
  if (ringIdx === -1) return -1;

  const spec = RING_SPECS[ringIdx];
  const step = (2 * Math.PI) / spec.sectors;
  // Center of sector s is s * step -> shift by step/2 to bin cleanly
  const shifted = wrapAngle(theta + step * 0.5);
  const sector = Math.floor(shifted / step) % spec.sectors;
  const localFrac = (shifted / step) - Math.floor(shifted / step); // 0..1, center at 0.5
  if (localFrac < guardMargin || localFrac > 1 - guardMargin) {
    return -1;
  }

  let offset = 0;
  for (let i = 0; i < ringIdx; i++) offset += RING_SPECS[i].sectors;
  return offset + sector;
}
