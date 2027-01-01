import { DATA_ZONE_LIST, PILOT_ZONE_LIST, TOTAL_ZONES } from './zones.ts';

/**
 * Iso-Luminant Monochrome Apple Sky-Blue Sinusoidal Modem (v3 Fluid Architecture)
 *
 * Exact iso-luminant luminous Apple Sky-Blue pair (matches Apple Quick Start orb):
 * - State +1 (Apple Periwinkle Sky-Blue): #8AAEFF -> RGB(138, 174, 255), Y_sRGB = 0.4290
 * - State -1 (Apple Ice Sky-Blue):        #4AB9FA -> RGB( 74, 185, 250), Y_sRGB = 0.4306 (ΔY = -0.0016)
 *
 * Pure Continuous Sinusoidal Orthogonal Carriers (zero square-wave snaps/harmonics):
 * - Data zones (24 zones): 5.0 Hz pure sine wave: ±sin(2π * phase) (period = 200 ms)
 * - Pilot zones (4 chiral non-adjacent beacons at [0°, 60°, 120°, 210°]):
 *   2.5 Hz pure sine wave: sin(2π * pilotPhase) (period = 400 ms)
 * - Exact orthogonality <sin(πt/T), sin(2πt/T)> = 0 over every 2T window!
 */

export const DEFAULT_SLOT_DURATION_MS = 200; // 5.0 slots/sec
export const DEFAULT_RAMP_MS = 16.7;         // Kept for API compatibility

export const COLOR_BLUE_RGB = [138 / 255, 174 / 255, 255 / 255] as const; // #8AAEFF (Y=0.4290)
export const COLOR_CYAN_RGB = [74 / 255, 185 / 255, 250 / 255] as const;  // #4AB9FA (Y=0.4306)

/**
 * Pure continuous sinusoidal Manchester wave (period = 1.0 in normalized phase) in [-1, +1].
 * Zero sharp edges, zero higher harmonics, silky smooth to the human eye.
 * Polarity = +1 -> positive half-cycle in [0, 0.5), negative in [0.5, 1).
 * Polarity = -1 -> negative half-cycle in [0, 0.5), positive in [0.5, 1).
 */
export function manchesterWave(bit: 0 | 1, phase: number, _rampFraction = 0.0835): number {
  const polarity = bit === 1 ? 1 : -1;
  const p = ((phase % 1) + 1) % 1;
  return polarity * Math.sin(2 * Math.PI * p);
}

/**
 * Compute the 28-element zone modulation array m[0..27] in [-1, +1]
 * for a given 3-byte slot and timestamp (ms).
 */
export function computeZoneModulation(
  slotBytes: Uint8Array,
  timeMs: number,
  slotDurationMs = DEFAULT_SLOT_DURATION_MS,
  _rampMs = DEFAULT_RAMP_MS,
  out = new Float32Array(TOTAL_ZONES)
): Float32Array {
  const slotPhase = (((timeMs % slotDurationMs) + slotDurationMs) % slotDurationMs) / slotDurationMs;

  // Pilot zones: orthogonal 2.5 Hz pure sine wave (period = 2 * slotDurationMs)
  const pilotPeriod = slotDurationMs * 2;
  const pilotPhase = (((timeMs % pilotPeriod) + pilotPeriod) % pilotPeriod) / pilotPeriod;
  const pilotVal = Math.sin(2 * Math.PI * pilotPhase);

  for (const pZone of PILOT_ZONE_LIST) {
    out[pZone.id] = pilotVal;
  }

  // 24 data zones: 5.0 Hz pure sine wave carrying 3 bytes MSB-first
  const baseSine = Math.sin(2 * Math.PI * slotPhase);
  for (const dZone of DATA_ZONE_LIST) {
    const bitIdx = dZone.dataBitIndex;
    const byteIdx = bitIdx >> 3;
    const bitPos = 7 - (bitIdx & 7);
    const bit = (slotBytes[byteIdx] >> bitPos) & 1;
    out[dZone.id] = bit === 1 ? baseSine : -baseSine;
  }

  return out;
}

/**
 * Pack 24 hard-decision data bits (MSB-first) into a 3-byte slot.
 */
export function packDataBitsToSlot(bits24: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(3);
  for (let i = 0; i < 24; i++) {
    if (bits24[i] > 0) {
      out[i >> 3] |= 1 << (7 - (i & 7));
    }
  }
  return out;
}

/**
 * Compute the iso-luminant Apple Sky-Blue RGB color (0..1) for modulation m in [-1, +1].
 */
export function modulatedColorRgb(
  m: number,
  chromaDepth = 1.0,
  lumAssist = 0.0
): [number, number, number] {
  const t = Math.max(0, Math.min(1, 0.5 + 0.5 * m * chromaDepth));
  const lumScale = 1.0 + m * lumAssist;
  const r = Math.min(1, (COLOR_CYAN_RGB[0] + (COLOR_BLUE_RGB[0] - COLOR_CYAN_RGB[0]) * t) * lumScale);
  const g = Math.min(1, (COLOR_CYAN_RGB[1] + (COLOR_BLUE_RGB[1] - COLOR_CYAN_RGB[1]) * t) * lumScale);
  const b = Math.min(1, (COLOR_CYAN_RGB[2] + (COLOR_BLUE_RGB[2] - COLOR_CYAN_RGB[2]) * t) * lumScale);
  return [r, g, b];
}
