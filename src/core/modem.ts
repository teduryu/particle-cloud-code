import { DATA_ZONE_LIST, DATA_ZONES, PILOT_ZONE_LIST, TOTAL_ZONES } from './zones.ts';

/**
 * Iso-Luminant Apple Sky-Blue Smooth Raised-Cosine DBPSK Modem (v5.0 Phase 4)
 *
 * Audited linear-light iso-luminant Apple Quick Start color pairs (strictly in sRGB gamut,
 * maximizing RGGB Bayer R+2G photodiode energy while maintaining zero luminance flicker):
 * - MID (sparse/base mist):
 *   State +1: #83AEFC -> RGB(131, 174, 252), Y_lin = 0.4213
 *   State -1: #2BB9FB -> RGB( 43, 185, 251), Y_lin = 0.4218 (ΔY = +0.0005, ΔL* = +0.035, 99.8% Bayer R+2G)
 * - DEEP (caustic stacked cobalt ridges):
 *   State +1: #6081F3 -> RGB( 96, 129, 243), Y_lin = 0.2466
 *   State -1: #008AF3 -> RGB(  0, 138, 243), Y_lin = 0.2465 (ΔY = -0.0001, ΔL* = -0.010, +98.0% linear Δ(R-G) vs v4.2, 100.0% Bayer R+2G)
 *
 * v5.0 DBPSK Physical Layer:
 * - Standard 30 fps Safe Profile: 100.0 ms slot (10.0 slots/sec, 5.0 Hz pilot, 3.0 frames/slot @ 30 fps)
 * - High-Speed 60 fps Profile:     66.7 ms slot (15.0 slots/sec, 7.5 Hz pilot, 4.0 frames/slot @ 60 fps)
 * - Conservative Fallback Profile: 125.0 ms slot ( 8.0 slots/sec, 4.0 Hz pilot)
 * - Data zones (32 zones): 1 bit/zone DBPSK (bit=1 -> polarity flip, bit=0 -> hold) with 16.7 ms raised-cosine ramp
 * - Outer chiral pilots (4 zones at Ring 2 [0°, 54°, 126°, 216°]): alternating +1/-1 per slot with raised-cosine ramp
 */

export const DEFAULT_SLOT_DURATION_MS = 100; // 10.0 slots/sec (5.0 Hz pilot -> 0.80 s / 8-slot block)
export const FAST_60FPS_SLOT_DURATION_MS = 66.7; // 15.0 slots/sec (7.5 Hz pilot -> 0.53 s / 8-slot block)
export const CONSERVATIVE_SLOT_DURATION_MS = 125; // 8.0 slots/sec fallback
export const DEFAULT_RAMP_MS = 16.7; // Smooth C^1 raised-cosine transition across slot boundaries

// Audited v5.0 iso-luminant Apple Sky-Blue MID pair (#83AEFC <-> #2BB9FB, ΔY = +0.0005, ΔL* = +0.035, zero visible flicker)
export const COLOR_BLUE_RGB = [0x83 / 255, 0xae / 255, 0xfc / 255] as const;
export const COLOR_CYAN_RGB = [0x2b / 255, 0xb9 / 255, 0xfb / 255] as const;

// Audited v5.0 iso-luminant Apple Cobalt DEEP pair (#6081F3 <-> #008AF3, ΔY = -0.0001, ΔL* = -0.010, seamless crests)
export const COLOR_DEEP_BLUE_RGB = [0x60 / 255, 0x81 / 255, 0xf3 / 255] as const;
export const COLOR_DEEP_CYAN_RGB = [0x00 / 255, 0x8a / 255, 0xf3 / 255] as const;

/**
 * Smooth C^1 raised-cosine transition between prevVal, currVal, nextVal over slotPhase in [0, 1).
 * Half of the ramp sits before the slot boundary and half after, giving continuous derivatives
 * and a full flat-top plateau across (1 - rampFrac) of every slot.
 */
export function raisedCosineSlotValue(
  prevVal: number,
  currVal: number,
  nextVal: number,
  slotPhase: number,
  rampFrac: number
): number {
  const halfRamp = 0.5 * Math.min(0.4, Math.max(0, rampFrac));
  if (halfRamp <= 1e-6) return currVal;

  if (slotPhase < halfRamp) {
    if (prevVal === currVal) return currVal;
    const u = 0.5 + 0.5 * (slotPhase / halfRamp); // [0.5, 1.0]
    const w = 0.5 - 0.5 * Math.cos(Math.PI * u);
    return prevVal + (currVal - prevVal) * w;
  }
  if (slotPhase > 1 - halfRamp) {
    if (currVal === nextVal) return currVal;
    const u = 0.5 * ((slotPhase - (1 - halfRamp)) / halfRamp); // [0.0, 0.5]
    const w = 0.5 - 0.5 * Math.cos(Math.PI * u);
    return currVal + (nextVal - currVal) * w;
  }
  return currVal;
}

/**
 * Compute the 36-element v5 DBPSK zone modulation array m[0..35] in [-1, +1]
 * from precomputed periodic DBPSK states at timestamp `timeMs`.
 */
export function computeDbpskZoneModulation(
  dbpskStates: readonly Int8Array[],
  timeMs: number,
  slotDurationMs = DEFAULT_SLOT_DURATION_MS,
  rampMs = DEFAULT_RAMP_MS,
  out = new Float32Array(TOTAL_ZONES)
): Float32Array {
  const totalStates = dbpskStates.length;
  if (totalStates === 0) {
    out.fill(0);
    return out;
  }

  const rawSlot = Math.floor(timeMs / slotDurationMs);
  const slotPhase = ((timeMs - rawSlot * slotDurationMs) / slotDurationMs + 1) % 1;
  const rampFrac = Math.min(0.35, rampMs / Math.max(10, slotDurationMs));

  const currIdx = ((rawSlot % totalStates) + totalStates) % totalStates;
  const prevIdx = (currIdx - 1 + totalStates) % totalStates;
  const nextIdx = (currIdx + 1) % totalStates;

  // Outer chiral pilots alternate +1 / -1 on every slot boundary with identical raised-cosine ramp
  const pilotCurr = (rawSlot & 1) === 0 ? 1 : -1;
  const pilotVal = raisedCosineSlotValue(-pilotCurr, pilotCurr, -pilotCurr, slotPhase, rampFrac);

  for (let i = 0; i < PILOT_ZONE_LIST.length; i++) {
    out[PILOT_ZONE_LIST[i].id] = pilotVal;
  }

  // 32 DBPSK data zones: smooth raised-cosine transitions only when polarity flips (bit === 1)
  const prevState = dbpskStates[prevIdx];
  const currState = dbpskStates[currIdx];
  const nextState = dbpskStates[nextIdx];

  for (let i = 0; i < DATA_ZONES; i++) {
    const zId = DATA_ZONE_LIST[i].id;
    out[zId] = raisedCosineSlotValue(
      prevState[i],
      currState[i],
      nextState[i],
      slotPhase,
      rampFrac
    );
  }

  return out;
}

/**
 * Pack 32 hard-decision data bits (MSB-first) into a 4-byte slot.
 */
export function packDataBitsToSlot(bits32: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(4);
  for (let i = 0; i < DATA_ZONES; i++) {
    if (bits32[i] > 0) {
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
