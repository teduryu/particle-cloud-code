import { DATA_ZONE_LIST, PILOT_ZONE_LIST, TOTAL_ZONES } from './zones.ts';

/**
 * Iso-Luminant Chrominance Modem (v2 Audited Specification — Orthogonal Pilot/Data)
 *
 * Verified sRGB color pair:
 * - State +1 (Apple Blue):       #007AFF -> RGB(0, 122, 255), Y_sRGB = 0.2114
 * - State -1 (Iso-Luminant Cyan):#0089B4 -> RGB(0, 137, 180), Y_sRGB = 0.2119 (ΔY = +0.0005)
 *
 * Orthogonal Walsh-Hadamard Carrier Separation:
 * - Data zones (24 zones): 5.0 Hz Manchester (W_2, period = 200 ms, half-slot = 100 ms)
 *   -> Zero integral over every 200 ms slot!
 * - Pilot zones (4 asymmetric beacons at [0°, 60°, 150°, 270°]): 2.5 Hz Clock (W_1, period = 400 ms)
 *   -> +1 for even 200 ms slots, -1 for odd 200 ms slots!
 *   -> Strictly orthogonal to all 24 data zones (<W_1, W_2> = 0), yielding zero data interference
 *      on the 72-bin 1D circular pilot correlation and crisp slot-boundary peaks every 200 ms!
 */

export const DEFAULT_SLOT_DURATION_MS = 200; // 5.0 slots/sec
export const DEFAULT_RAMP_MS = 16.7;         // 1 frame @ 60 Hz

export const COLOR_BLUE_RGB = [0 / 255, 122 / 255, 255 / 255] as const; // #007AFF
export const COLOR_CYAN_RGB = [0 / 255, 137 / 255, 180 / 255] as const; // #0089B4

/**
 * Smooth cosine-ramped square wave (period = 1.0 in normalized phase) in [-1, +1].
 * Polarity = +1 -> +1 in [0, 0.5), -1 in [0.5, 1).
 * Polarity = -1 -> -1 in [0, 0.5), +1 in [0.5, 1).
 */
export function manchesterWave(bit: 0 | 1, phase: number, rampFraction = 0.0835): number {
  const polarity = bit === 1 ? 1 : -1;
  const p = ((phase % 1) + 1) % 1;
  const halfRamp = rampFraction * 0.5;

  if (p < halfRamp) {
    const t = (p + halfRamp) / rampFraction;
    return polarity * Math.sin((t - 0.5) * Math.PI);
  }
  if (p < 0.5 - halfRamp) {
    return polarity;
  }
  if (p < 0.5 + halfRamp) {
    const t = (p - (0.5 - halfRamp)) / rampFraction;
    return polarity * Math.cos(t * Math.PI);
  }
  if (p < 1.0 - halfRamp) {
    return -polarity;
  }
  const t = (p - (1.0 - halfRamp)) / rampFraction;
  return -polarity * Math.cos(t * Math.PI);
}

/**
 * Compute the 28-element zone modulation array m[0..27] in [-1, +1]
 * for a given 3-byte slot and timestamp (ms).
 */
export function computeZoneModulation(
  slotBytes: Uint8Array,
  timeMs: number,
  slotDurationMs = DEFAULT_SLOT_DURATION_MS,
  rampMs = DEFAULT_RAMP_MS,
  out = new Float32Array(TOTAL_ZONES)
): Float32Array {
  const slotPhase = ((timeMs % slotDurationMs) + slotDurationMs) % slotDurationMs / slotDurationMs;
  const dataRampFrac = Math.min(0.25, rampMs / slotDurationMs);

  // Pilot zones: orthogonal 2.5 Hz W_1 wave (period = 2 * slotDurationMs)
  const pilotPeriod = slotDurationMs * 2;
  const pilotPhase = (((timeMs % pilotPeriod) + pilotPeriod) % pilotPeriod) / pilotPeriod;
  const pilotRampFrac = Math.min(0.15, rampMs / pilotPeriod);
  const pilotVal = manchesterWave(1, pilotPhase, pilotRampFrac);

  for (const pZone of PILOT_ZONE_LIST) {
    out[pZone.id] = pilotVal;
  }

  // 24 data zones: 5.0 Hz W_2 Manchester wave carrying 3 bytes MSB-first
  for (const dZone of DATA_ZONE_LIST) {
    const bitIdx = dZone.dataBitIndex;
    const byteIdx = bitIdx >> 3;
    const bitPos = 7 - (bitIdx & 7);
    const bit = ((slotBytes[byteIdx] >> bitPos) & 1) as 0 | 1;
    out[dZone.id] = manchesterWave(bit, slotPhase, dataRampFrac);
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
 * Compute the iso-luminant RGB color (0..1) for modulation m in [-1, +1],
 * with depth delta in [0, 1] and optional luminance assist in [0, 0.04].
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
